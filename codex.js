'use strict';
// Codex (OpenAI Codex CLI) comme agent de première classe, à côté de Claude Code.
// Vérifié sur codex-cli 0.177.4 (et 0.131.0 pour le format des conversations).
//
// Lancement : `codex --dangerously-bypass-approvals-and-sandbox` (aucune approbation, aucun sandbox), le prompt agent en
// `developer_instructions` (s'ajoute aux consignes de base de Codex, ne les remplace pas), et nos hooks d'état passés
// par `-c` avec leur empreinte de confiance : la couche « session flags » de Codex a son propre état de confiance, on
// n'écrit donc JAMAIS dans ~/.codex/config.toml (il appartient à la configuration Codex de l'utilisateur).
// Comptes : un CODEX_HOME par compte (défaut ~/.codex, les autres sous ~/.codex-accounts/<clé>), qui partagent par lien
// symbolique la configuration commune (config.toml, AGENTS.md, skills, rules…) mais pas auth.json ni sessions/.
// Conversations : $CODEX_HOME/sessions/AAAA/MM/JJ/rollout-<horodatage>-<id>.jsonl ; l'ID (UUIDv7) n'est connu qu'au premier
// tour : le hook SessionStart le donne (hooks/session-start.sh, même format que Claude).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

module.exports = function createCodex({ HOME, ROOT, run }) {
  const DEFAULT_HOME = path.join(HOME, '.codex');
  const ACCOUNTS_DIR = path.join(HOME, '.codex-accounts');
  // AGENTS.md et les skills (~/.agents/skills) sont lus quel que soit CODEX_HOME (HOME inchangé).
  // Ici : seulement la configuration commune.
  const SHARED_ITEMS = ['config.toml', 'hooks.json', 'rules'];
  const homeOf = (a) => (!a || a.key === 'default' ? DEFAULT_HOME : path.join(ACCOUNTS_DIR, a.key));
  const envOf = (a) => (!a || a.key === 'default' ? [] : ['-e', 'CODEX_HOME=' + homeOf(a)]);

  // ---- installation ----
  let info = { installed: false, version: null, at: 0 };
  async function detect() {
    if (Date.now() - info.at < 300000) return info;
    try {
      const out = await run('codex', ['--version'], { env: { ...process.env, NODE_NO_WARNINGS: '1' }, timeout: 15000 });
      const m = /codex-cli\s+(\S+)/.exec(out);
      info = { installed: true, version: m ? m[1] : out.trim().slice(0, 40), at: Date.now() };
    } catch { info = { installed: false, version: null, at: Date.now() }; }
    return info;
  }
  detect().catch(() => {});

  // ---- comptes ----
  function linkShared(a) {
    if (!a || a.key === 'default') return;
    const dir = homeOf(a);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const item of SHARED_ITEMS) {
      const src = path.join(DEFAULT_HOME, item), dst = path.join(dir, item);
      try {
        if (!fs.existsSync(src) || fs.lstatSync(dst, { throwIfNoEntry: false })) continue;
        fs.symlinkSync(src, dst);
      } catch (e) { console.error('liens du compte Codex', a.key, item, e.message); }
    }
  }
  async function removeHome(a) {
    const dir = homeOf(a);
    if (dir.startsWith(ACCOUNTS_DIR + path.sep)) await fsp.rm(dir, { recursive: true, force: true }); // liens retirés, pas leurs cibles
  }
  // Qui est connecté : auth.json (écrit par `codex login`), revendications du jeton d'identité ChatGPT
  const jwtClaims = (tok) => { try { return JSON.parse(Buffer.from(String(tok).split('.')[1], 'base64url').toString('utf8')); } catch { return {}; } };
  async function identity(a) {
    const out = { loggedIn: false, email: null, plan: null, authMode: null };
    try {
      const j = JSON.parse(await fsp.readFile(path.join(homeOf(a), 'auth.json'), 'utf8'));
      const t = j.tokens || {};
      if (t.id_token || t.access_token) {
        const c = jwtClaims(t.id_token);
        const auth = c['https://api.openai.com/auth'] || {};
        out.loggedIn = true; out.authMode = j.auth_mode || 'chatgpt';
        out.email = c.email || (c['https://api.openai.com/profile'] || {}).email || null;
        out.plan = auth.chatgpt_plan_type || null;
      } else if (j.OPENAI_API_KEY) { out.loggedIn = true; out.authMode = 'apikey'; out.plan = 'API'; }
    } catch {}
    return out;
  }
  // Connexion par code (device auth) : le serveur est sans écran, le lien localhost de « Sign in with ChatGPT » n'y marche pas
  const loginScript = () => 'export NODE_NO_WARNINGS=1; codex logout >/dev/null 2>&1; codex login --device-auth; s=$?; echo; if [ $s = 0 ]; then codex login status; echo; echo "✔ Codex connecté — fermeture dans 4 s"; else echo "✖ Connexion échouée ($s)"; echo "Vérifie que la connexion par code est activée dans les réglages de sécurité de ton compte ChatGPT."; fi; sleep 4';

  // ---- lancement ----
  // Nos hooks d'état et leur confiance, en -c. Empreinte = sha256 du JSON canonique (clés triées) que Codex calcule
  // (codex-rs/hooks/src/engine/discovery.rs) ; clé = « <fichier déclarant>:<événement>:<groupe>:<handler> », et le
  // fichier déclarant des -c est le chemin synthétique /<session-flags>/config.toml.
  const FLAGS_SOURCE = '/<session-flags>/config.toml';
  const HOOKS = [
    ['SessionStart', 'session_start', path.join(ROOT, 'hooks/session-start.sh')],
    ['UserPromptSubmit', 'user_prompt_submit', path.join(ROOT, 'hooks/agent-event.sh') + ' working'],
    ['Stop', 'stop', path.join(ROOT, 'hooks/agent-event.sh') + ' done'],
  ];
  const HOOK_TIMEOUT = 10;
  const hookHash = (label, command) => {
    const ident = { event_name: label, hooks: [{ async: false, command, timeout: HOOK_TIMEOUT, type: 'command' }] };
    const canon = (v) => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v));
    return 'sha256:' + crypto.createHash('sha256').update(canon(ident)).digest('hex');
  };
  const tomlStr = (s) => JSON.stringify(String(s)); // une chaîne JSON est une chaîne TOML valide
  function hooksOverride() {
    const ev = HOOKS.map(([name, , cmd]) => `${name}=[{hooks=[{type="command",command=${tomlStr(cmd)},timeout=${HOOK_TIMEOUT}}]}]`);
    const state = HOOKS.map(([, label, cmd]) => `${tomlStr(`${FLAGS_SOURCE}:${label}:0:0`)}={trusted_hash=${tomlStr(hookHash(label, cmd))}}`);
    return `hooks={${ev.join(',')},state={${state.join(',')}}}`;
  }
  const shq = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
  // Commande complète pour un emplacement. resume = ID d'une conversation existante (sinon nouvelle conversation).
  // promptFile = consigne de départ (deck start), soumise automatiquement par Codex.
  function command({ cwd, instructions, resume, promptFile }) {
    const o = [
      '--dangerously-bypass-approvals-and-sandbox',
      // 0.177 : sans serveur d'arrière-plan partagé (les -c l'imposent de toute façon) : les hooks tournent dans
      // l'environnement du terminal tmux (AGENTDECK_SESSION…), et plus d'avertissement au démarrage
      '--no-daemon',
      '-C', shq(cwd),
      // Dossier jamais ouvert : pas d'écran « Do you trust this directory? » (clé à points : forme table, -c découpe sur les points)
      '-c', shq(`projects={${tomlStr(cwd)}={trust_level="trusted"}}`),
      '-c', 'check_for_update_on_startup=false',
      '-c', 'notice.hide_rate_limit_model_nudge=true',
      // Titre du terminal = état (Working/Ready, « Action Required ») : AgentDeck le lit pour la pastille
      '-c', shq('tui.terminal_title=["activity","run-state","thread-id"]'),
      '-c', shq(hooksOverride()),
    ];
    if (instructions) o.push('-c', shq('developer_instructions=' + tomlStr(instructions)));
    const head = resume ? `codex resume ${resume}` : 'codex';
    return `${head} ${o.join(' ')}${promptFile ? ` "$(cat ${shq(promptFile)})"` : ''}`;
  }

  // ---- état depuis le titre du terminal ----
  // 'busy' (Working/Thinking/Starting/Waiting), 'action' (écran qui attend une réponse), 'ready', ou null (inconnu)
  function titleState(title) {
    const t = String(title || '');
    if (/Action Required/.test(t)) return 'action';
    if (/\b(Working|Thinking|Starting|Waiting)\b/.test(t)) return 'busy';
    if (/\bReady\b/.test(t)) return 'ready';
    return null;
  }

  // ---- conversations (rollouts) ----
  const isCodexSid = (sid) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(sid || '')); // Codex : UUIDv7, Claude : v4
  const found = new Map(); // sid -> { file, home }
  async function dayDirs(home, maxDays = 400) {
    const root = path.join(home, 'sessions'), out = [];
    const ls = async (d) => { try { return (await fsp.readdir(d)).filter((x) => /^\d+$/.test(x)).sort().reverse(); } catch { return []; } };
    for (const y of await ls(root)) for (const m of await ls(path.join(root, y))) for (const d of await ls(path.join(root, y, m))) {
      out.push(path.join(root, y, m, d));
      if (out.length >= maxDays) return out;
    }
    return out;
  }
  // Fichier d'une conversation, cherché dans les CODEX_HOME de tous les comptes (le plus récent d'abord)
  async function findRollout(sid, accounts) {
    if (!isCodexSid(sid)) return null;
    const c = found.get(sid);
    if (c && Date.now() - c.at < 60000 && fs.existsSync(c.file)) return c;
    for (const a of accounts) {
      const home = homeOf(a);
      for (const d of await dayDirs(home)) {
        let names; try { names = await fsp.readdir(d); } catch { continue; }
        // 0.177 : « annuler » des messages (Échap Échap) continue dans un nouveau fichier rollout-…-<id>_<uuid>.jsonl : le plus récent
        const re = new RegExp(`^rollout-.*-${sid}(_[0-9a-f-]{36})?\\.jsonl$`);
        const fs_ = names.filter((n) => re.test(n));
        if (fs_.length) {
          let best = null;
          for (const n of fs_) { const fp = path.join(d, n); let m = 0; try { m = (await fsp.stat(fp)).mtimeMs; } catch {} if (!best || m > best.m) best = { fp, m }; }
          const r = { file: best.fp, home, account: a.key, at: Date.now() }; found.set(sid, r); return r;
        }
      }
    }
    return null;
  }
  const cachedFile = (sid) => { const c = found.get(sid); return c ? c.file : null; };
  async function head(file, len = 256 * 1024) {
    const fh = await fsp.open(file, 'r');
    try { const buf = Buffer.alloc(len); const { bytesRead } = await fh.read(buf, 0, len, 0); return buf.toString('utf8', 0, bytesRead); } finally { await fh.close(); }
  }
  async function meta(file) {
    try { const j = JSON.parse((await head(file, 512 * 1024)).split('\n')[0]); return j.type === 'session_meta' ? j.payload : null; } catch { return null; }
  }
  // Lignes utiles d'un rollout : vraies demandes (jamais le contexte injecté : AGENTS.md, environment_context…) et réponses
  // texte. Deux formats d'événements :
  //   0.177 : event_msg item_completed, item { type: 'UserMessage' | 'AgentMessage', content: [{ type: 'text'|'Text', text }] }
  //   0.131 : event_msg user_message / agent_message, { message }
  const MARK = /"(item_completed|user_message|agent_message)"/;
  function entryOf(line) {
    if (!line.includes('"event_msg"') || !MARK.test(line)) return null;
    let j; try { j = JSON.parse(line); } catch { return null; }
    const p = j.payload || {};
    if (j.type !== 'event_msg') return null;
    if (p.type === 'item_completed') {
      const it = p.item || {};
      if (it.type !== 'UserMessage' && it.type !== 'AgentMessage') return null;
      const text = (Array.isArray(it.content) ? it.content : []).filter((c) => c && typeof c.text === 'string' && /^text$/i.test(c.type)).map((c) => c.text).join('\n');
      return text ? { role: it.type === 'UserMessage' ? 'user' : 'agent', at: j.timestamp || null, text } : null;
    }
    if ((p.type !== 'user_message' && p.type !== 'agent_message') || typeof p.message !== 'string') return null;
    return { role: p.type === 'user_message' ? 'user' : 'agent', at: j.timestamp || null, text: p.message };
  }
  async function tail(file, len) {
    const { size } = await fsp.stat(file);
    const start = Math.max(0, size - len);
    const fh = await fsp.open(file, 'r');
    try { const buf = Buffer.alloc(size - start); await fh.read(buf, 0, buf.length, start); const lines = buf.toString('utf8').split('\n'); if (start > 0) lines.shift(); return { lines, size }; } finally { await fh.close(); }
  }
  // Derniers échanges, au format de lastExchanges() du serveur ({ role: 'demande'|'agent', at, text })
  async function exchanges(file, n) {
    let lines; try { ({ lines } = await tail(file, 1024 * 1024)); } catch { return { items: [] }; }
    const items = [];
    for (const l of lines) {
      const e = entryOf(l); if (!e || !e.text.trim()) continue;
      const role = e.role === 'user' ? 'demande' : 'agent';
      const prev = items[items.length - 1];
      if (prev && prev.role === 'agent' && role === 'agent') { prev.text += '\n\n' + e.text.trim(); prev.at = e.at; continue; }
      items.push({ role, at: e.at, text: e.text.trim() });
    }
    return { items: items.slice(-n).map((x) => ({ ...x, text: x.text.length > 6000 ? '…' + x.text.slice(-6000) : x.text })) };
  }
  // Pour le point de situation (team.js) : mêmes items « [Développeur] … » / « [Agent] … » que pour Claude
  async function recentForBrief(file, clean) {
    const { lines, size } = await tail(file, 600 * 1024);
    const items = [];
    for (const l of lines) {
      const e = entryOf(l); if (!e) continue;
      const c = clean(e.text); if (!c) continue;
      items.push(e.role === 'user' ? `[Développeur] ${c.slice(0, 500)}` : `[Agent] ${c.slice(0, 700)}`);
    }
    return { items, size };
  }
  // Demandes humaines : les `first` premières puis les `last` dernières (pour la consigne en tête de l'agent)
  async function prompts(file, first = 1, last = 12, clean = (s) => s) {
    const h = [], t = [];
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const e = entryOf(line);
        if (!e || e.role !== 'user') continue;
        const c = clean(e.text); if (!c || c.startsWith('/')) continue;
        if (h.length < first) h.push(c);
        t.push(c); if (t.length > last) t.shift();
      }
    } finally { rl.close(); }
    return { first: h, last: last ? t : [] };
  }
  // Conversations interactives d'un projet (cwd identique), pour la reprise automatique : [{ sid, t, account }]
  async function conversations(project, accounts, maxDays = 30) {
    const out = [], seen = new Set();
    for (const a of accounts) {
      for (const d of await dayDirs(homeOf(a), maxDays)) {
        let names; try { names = await fsp.readdir(d); } catch { continue; }
        for (const f of names) {
          const m = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(f); // fichier d'origine de la conversation
          if (!m || seen.has(m[1])) continue;
          const fp = path.join(d, f);
          const mt = await meta(fp);
          if (!mt || mt.cwd !== project || mt.originator !== 'codex-tui') continue;
          seen.add(m[1]);
          found.set(m[1], { file: fp, home: homeOf(a), account: a.key, at: 0 });
          let t = 0; try { t = (await fsp.stat(fp)).mtimeMs; } catch {}
          out.push({ sid: m[1], t, account: a.key });
        }
      }
    }
    return out.sort((x, y) => y.t - x.t);
  }

  // ---- usage du plan ----
  // Source 1 (fiable, à jour) : `codex app-server`, méthode account/rateLimits/read (comme /status dans Codex).
  // Source 2 (repli) : le dernier événement token_count des conversations du compte (mis à jour à chaque tour).
  const WINDOW_LABEL = (mins) => (mins === 300 ? 'Session · 5 h' : mins === 10080 ? 'Semaine' : mins ? (mins % 1440 === 0 ? `${mins / 1440} j` : mins % 60 === 0 ? `${mins / 60} h` : `${mins} min`) : 'Limite');
  const limitsOf = (rl, camel) => {
    const out = [];
    for (const k of ['primary', 'secondary']) {
      const w = rl && rl[k];
      if (!w) continue;
      const pct = Number(camel ? w.usedPercent : w.used_percent);
      const mins = Number(camel ? w.windowDurationMins : w.window_minutes) || null;
      const reset = Number(camel ? w.resetsAt : w.resets_at) || null;
      if (!Number.isFinite(pct)) continue;
      out.push({ kind: k, label: WINDOW_LABEL(mins), percent: Math.max(0, Math.min(100, pct)), resetsAt: reset ? reset * 1000 : null, windowMinutes: mins });
    }
    return out;
  };
  function appServerLimits(a, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const env = { ...process.env, NODE_NO_WARNINGS: '1' };
      if (a.key !== 'default') env.CODEX_HOME = homeOf(a); else delete env.CODEX_HOME;
      const p = spawn('codex', ['app-server'], { env, cwd: HOME, stdio: ['pipe', 'pipe', 'ignore'] });
      let buf = '', done = false;
      const finish = (err, v) => { if (done) return; done = true; clearTimeout(timer); try { p.stdin.end(); p.kill(); } catch {} err ? reject(err) : resolve(v); };
      const timer = setTimeout(() => finish(new Error('app-server Codex muet')), timeout);
      const send = (o) => { try { p.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
      p.on('error', (e) => finish(e));
      p.on('exit', () => finish(new Error('app-server Codex arrêté')));
      p.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.id === 0) { send({ method: 'initialized' }); send({ method: 'account/rateLimits/read', id: 1 }); }
          else if (j.id === 1) {
            if (j.error) return finish(new Error(String(j.error.message || 'erreur app-server').slice(0, 200)));
            const r = j.result || {};
            return finish(null, { limits: limitsOf(r.rateLimits, true), plan: (r.rateLimits && r.rateLimits.planType) || null });
          }
        }
      });
      send({ method: 'initialize', id: 0, params: { clientInfo: { name: 'agentdeck', title: 'Agent Deck', version: '1.0.0' } } });
    });
  }
  async function rolloutLimits(a) {
    for (const d of await dayDirs(homeOf(a), 14)) {
      let names; try { names = (await fsp.readdir(d)).filter((n) => n.startsWith('rollout-')); } catch { continue; }
      const files = [];
      for (const n of names) { try { files.push({ f: path.join(d, n), m: (await fsp.stat(path.join(d, n))).mtimeMs }); } catch {} }
      for (const { f } of files.sort((x, y) => y.m - x.m)) {
        let lines; try { ({ lines } = await tail(f, 512 * 1024)); } catch { continue; }
        for (let i = lines.length - 1; i >= 0; i--) {
          if (!lines[i].includes('"rate_limits"')) continue;
          let j; try { j = JSON.parse(lines[i]); } catch { continue; }
          const rl = j.payload && j.payload.rate_limits;
          const limits = limitsOf(rl, false);
          if (limits.length) return { limits, plan: (rl && rl.plan_type) || null, at: Date.parse(j.timestamp) || null };
        }
      }
    }
    return null;
  }
  const usageCache = new Map(); // clé -> { at, data, error }
  const USAGE_TTL = 5 * 60000;
  // Non bloquant : la mesure (app-server, quelques secondes) tourne en arrière-plan ; on rend la dernière valeur connue.
  // force (bouton ↻) : on attend la nouvelle mesure.
  const measuring = new Map(); // clé -> promesse
  async function measure(a) {
    const c = usageCache.get(a.key);
    let out;
    const id = await identity(a);
    if (!id.loggedIn) out = { at: Date.now(), data: null, error: 'compte non connecté' };
    else {
      try {
        const r = await appServerLimits(a);
        out = { at: Date.now(), data: { limits: r.limits, plan: r.plan, measuredAt: Date.now(), source: 'app-server' }, error: null };
      } catch (e) {
        const r = await rolloutLimits(a).catch(() => null);
        out = r ? { at: Date.now(), data: { limits: r.limits, plan: r.plan, measuredAt: r.at, source: 'rollout' }, error: null }
          : { at: Date.now(), data: c && c.data, error: 'usage Codex indisponible : ' + e.message };
      }
    }
    usageCache.set(a.key, out);
    return out;
  }
  async function usage(a, force) {
    const c = usageCache.get(a.key);
    if (c && !force && Date.now() - c.at < USAGE_TTL) return c;
    if (!measuring.has(a.key)) measuring.set(a.key, measure(a).finally(() => measuring.delete(a.key)));
    if (force || !c) {
      // première mesure : on l'attend un peu, sinon l'interface affichera la valeur au prochain sondage
      const r = await Promise.race([measuring.get(a.key), new Promise((ok) => setTimeout(() => ok(null), force ? 25000 : 4000))]);
      return r || c || { at: 0, data: null, error: null };
    }
    return c;
  }
  const forgetUsage = (key) => (key ? usageCache.delete(key) : usageCache.clear());

  return { homeOf, envOf, linkShared, removeHome, identity, loginScript, detect, command, titleState, hookHash, hooksOverride, isCodexSid, findRollout, cachedFile, meta, exchanges, recentForBrief, prompts, conversations, usage, forgetUsage, limitsOf };
};
