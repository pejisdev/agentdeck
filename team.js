'use strict';
// Vue « Équipe » : qui est qui, et ce que chacun fait vraiment.
//
// 1. Identité : chaque Claude Code vivant écrit <config>/sessions/<pid>.json avec son nom de session (celui que les autres
//    Claude utilisent pour lui écrire, ex. « worker-a1 », change à chaque redémarrage), son état (busy/idle/shell) et la
//    session tmux où il tourne — c'est-à-dire l'emplacement Agent Deck. On en déduit « agent 14 ↔ worker-a1 » sans rien
//    demander aux agents. Un dossier de config par compte Claude.
// 2. Point de situation : 2-3 phrases en français, écrites par Haiku à partir des derniers échanges du transcript
//    (demandes du développeur, messages reçus d'autres agents, réponses de l'agent), régénérées quand la conversation
//    avance, et seulement tant que la vue Équipe est ouverte. Mémorisées dans data/briefs.json.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

module.exports = function createTeam({ DATA, configDirs, transcriptPath, run, HOME, model, codexExchanges }) {
  // ---- identités ----
  let live = {};  // session tmux (ad_…) -> { name, status, pid, sessionId, cwd }
  let sessAt = 0;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

  async function scanSessions() {
    if (Date.now() - sessAt < 2000) return live;
    sessAt = Date.now();
    const out = {};
    for (const cfg of configDirs()) {
      const dir = path.join(cfg, 'sessions');
      let files = [];
      try { files = await fsp.readdir(dir); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        let j;
        try { j = JSON.parse(await fsp.readFile(path.join(dir, f), 'utf8')); } catch { continue; }
        if (!j.pid || !j.name || !alive(j.pid)) continue;
        const tmux = typeof j.tmux === 'string' ? j.tmux.split(':')[0] : null;
        if (tmux && /^ad_[0-9a-f]{10}_\d+$/.test(tmux)) out[tmux] = { name: j.name, status: j.status || null, pid: j.pid, sessionId: j.sessionId, cwd: j.cwd };
      }
    }
    live = out;
    return live;
  }
  const nameOf = (tmux) => (live[tmux] && live[tmux].name) || null;
  const claudeStatusOf = (tmux) => (live[tmux] && live[tmux].status) || null;

  // ---- point de situation ----
  const BRIEFS_FILE = path.join(DATA, 'briefs.json');
  let briefs = {}; // sid -> { text, at, size }
  try { briefs = JSON.parse(fs.readFileSync(BRIEFS_FILE, 'utf8')); } catch {}
  const saveBriefs = () => fsp.writeFile(BRIEFS_FILE, JSON.stringify(briefs, null, 2)).catch(() => {});
  const briefing = new Set();
  const MIN_AGE = 150000;      // pas plus d'une régénération par 2 min 30 et par agent
  const MIN_GROWTH = 2000;     // …et seulement si la conversation a avancé (octets ajoutés au transcript)
  const TAIL = 600 * 1024;     // on relit la fin du transcript
  const BRIEF_SYSTEM = "Tu rédiges, pour le tableau de bord d'un développeur, le point de situation d'un agent de code (Claude Code ou Codex) qui travaille pour lui. On te donne le sujet de fond de l'agent puis ses derniers échanges, du plus ancien au plus récent : demandes du développeur, messages reçus d'autres agents, réponses de l'agent. Écris en français, 2 à 3 phrases courtes et 70 mots au maximum, au présent, à la troisième personne (« Il … »). Dis concrètement ce que l'agent fait ou vient de faire et pourquoi, avec le contexte nécessaire pour comprendre sans avoir suivi la conversation ; termine en disant s'il est bloqué ou attend quelque chose (une décision du développeur, un autre agent, un déploiement) ou s'il avance seul. Pas de préambule, pas de liste, pas de guillemets, pas de nom de fichier ni de hash sauf indispensable.";

  const clean = (s) => String(s || '').replace(/\S*\.agentdeck\/pastes\/\S+/g, '').replace(/\s+/g, ' ').trim();
  const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '');
  // Derniers échanges lisibles : demandes humaines, messages d'autres agents, réponses texte de l'agent
  async function recentExchanges(file) {
    // Conversation Codex (rollout) : lue par codex.js, mêmes items « [Développeur] … » / « [Agent] … »
    if (codexExchanges && /\/rollout-[^/]+\.jsonl$/.test(file)) {
      const { items, size } = await codexExchanges(file, clean);
      const out = []; let total = 0;
      for (const it of items.reverse()) { if (out.length >= 12 || total + it.length > 7000) break; out.unshift(it); total += it.length; }
      return { items: out, size };
    }
    const { size } = await fsp.stat(file);
    const start = Math.max(0, size - TAIL);
    const fh = await fsp.open(file, 'r');
    let text;
    try { const buf = Buffer.alloc(size - start); await fh.read(buf, 0, buf.length, start); text = buf.toString('utf8'); } finally { await fh.close(); }
    const lines = text.split('\n'); if (start > 0) lines.shift();
    const items = [];
    for (const l of lines) {
      if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
      let j; try { j = JSON.parse(l); } catch { continue; }
      if (j.isSidechain || !j.message) continue;
      const t = textOf(j.message.content);
      if (!t.trim()) continue;
      if (j.type === 'user') {
        if (j.isMeta) continue;
        const m = /<cross-session-message\b([^>]*)>\s*([\s\S]*?)\s*<\/cross-session-message>/.exec(t);
        if (m) { const n = /from-name="([^"]*)"/.exec(m[1]); items.push(`[Message de l'agent ${n ? n[1] : 'inconnu'}] ${clean(m[2]).slice(0, 500)}`); continue; }
        const c = clean(t);
        if (!c || c.startsWith('<') || c.startsWith('/') || /^This session is being continued/.test(c)) continue;
        items.push(`[Développeur] ${c.slice(0, 500)}`);
      } else {
        items.push(`[Agent] ${clean(t).slice(0, 700)}`);
      }
    }
    // Les 12 derniers, dans la limite de ~7000 caractères
    const out = []; let total = 0;
    for (const it of items.reverse()) { if (out.length >= 12 || total + it.length > 7000) break; out.unshift(it); total += it.length; }
    return { items: out, size };
  }

  async function generate(sid, file, task, project) {
    briefing.add(sid);
    const b = (briefs[sid] ||= {});
    try {
      const { items, size } = await recentExchanges(file);
      if (!items.length) { b.at = Date.now(); b.size = size; return; }
      const prompt = `Projet : ${path.basename(project)}\nSujet de fond de l'agent : ${task || '(inconnu)'}\n\n## Derniers échanges\n${items.join('\n\n')}`;
      const env = { ...process.env };
      delete env.AGENTDECK_SESSION; delete env.CLAUDE_CONFIG_DIR;
      const args = ['-p', '--no-session-persistence', '--output-format', 'text', '--model', model(), '--tools', '', '--max-turns', '1', '--system-prompt', BRIEF_SYSTEM, prompt];
      const raw = await run('claude', args, { cwd: HOME, env, timeout: 90000 });
      const text = clean(raw).replace(/^["«»\s]+|["«»\s]+$/g, '').slice(0, 700);
      if (text) { b.text = text; b.size = size; }
      b.at = Date.now();
    } catch (e) { b.at = Date.now(); console.error('point de situation :', sid, String(e.stderr || e.message || e).slice(0, 300)); }
    finally { briefing.delete(sid); saveBriefs(); }
  }

  // Point de situation d'un agent : la version mémorisée, et une régénération en arrière-plan si la conversation a avancé
  async function briefOf(project, sid, task) {
    if (!sid) return null;
    const b = briefs[sid];
    const file = transcriptPath(project, sid);
    let size = 0;
    try { size = (await fsp.stat(file)).size; } catch { return b && b.text ? { text: b.text, at: b.at, stale: true } : null; }
    const due = !b || !b.text ? !b || Date.now() - b.at > MIN_AGE : Date.now() - b.at > MIN_AGE && size - (b.size || 0) > MIN_GROWTH;
    if (due && !briefing.has(sid) && briefing.size < 2) generate(sid, file, task, project);
    return b && b.text ? { text: b.text, at: b.at, stale: size - (b.size || 0) > MIN_GROWTH, pending: briefing.has(sid) } : briefing.has(sid) ? { text: null, pending: true } : null;
  }

  return { scanSessions, nameOf, claudeStatusOf, briefOf };
};
