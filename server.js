'use strict';
// Agent Deck — cockpit web : projets à gauche, 4 Claude Code par projet au centre, fichiers à droite.
// Les agents tournent dans des sessions tmux (socket dédié) : ils survivent aux rechargements et aux redémarrages du serveur.

const express = require('express');
const cookieParser = require('cookie-parser');
const http = require('http');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const fs = require('fs');
const fsp = fs.promises;
const readline = require('readline');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const HOME = os.homedir();
const PORT = Number(process.env.PORT) || 7700;
const HOST = process.env.HOST || '127.0.0.1';
const DATA = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA, 'config.json');
const TOKEN_FILE = path.join(DATA, 'token');
const TMUX_SOCK = 'agentdeck';
const TMUX_CONF = path.join(__dirname, 'tmux.conf');
const DEFAULT_SLOTS = 4; // emplacements par projet, ajustables projet par projet (config.projectSlots)
const MAX_SLOTS = 24;
// Le Main : la session Claude orchestratrice en haut de chaque projet. Emplacement hors grille (jamais compté dans les
// agents, ni renuméroté, ni repris comme agent). Ses conversations sont mémorisées pour que la reprise automatique ne
// les rouvre jamais dans un emplacement d'agent.
const MAIN_SLOT = 99;
const ORCH_FILE = path.join(__dirname, 'data', 'orchestrators.json');
let orchSids = new Set();
try { orchSids = new Set(JSON.parse(fs.readFileSync(ORCH_FILE, 'utf8'))); } catch {}
function noteOrch(sid) {
  if (!sid || orchSids.has(sid)) return;
  orchSids.add(sid);
  fs.writeFile(ORCH_FILE, JSON.stringify([...orchSids].slice(-2000)), () => {});
}
// Consignes du Main : orchestrator-prompt.md, avec le chemin réel de la commande deck
const ORCH_PROMPT = path.join(__dirname, 'data', 'orchestrator-prompt.md');
fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
fs.writeFileSync(ORCH_PROMPT, fs.readFileSync(path.join(__dirname, 'orchestrator-prompt.md'), 'utf8').replace(/\{\{DECK\}\}/g, path.join(__dirname, 'bin', 'deck')));
const IGNORE = new Set(['.git', '.agentdeck', 'node_modules', '.next', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', '.cache', '.turbo', 'coverage', '.pnpm-store']);
const PROJECT_MARKERS = ['.git', 'CLAUDE.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'requirements.txt', 'foundry.toml'];
const MAX_FILE = 5 * 1024 * 1024;

fs.mkdirSync(DATA, { recursive: true });

// ---------- config & auth ----------
const DEFAULT_CONFIG = {
  roots: [HOME, path.join(HOME, 'projects')],
  extra: [],
  hidden: [],
  staleDays: 30, // au-delà, le projet passe dans « Anciens » (replié)
  // À l'ouverture d'un projet sans agent : reprend les conversations des N derniers jours (sinon la dernière)
  autoResume: { enabled: true, days: 3, max: 4 },
  // Contrôle vocal : modèle du dispatcher (claude -p, sur ton abonnement) et langue de reconnaissance/synthèse
  // stt : transcription côté serveur (OpenAI gpt-4o-transcribe, clé dans data/secrets.env ou l'environnement)
  // tts : voix de synthèse côté serveur (OpenAI gpt-4o-mini-tts, même clé) ; voix : ash, onyx, echo, verse, sage, alloy…
  voice: {
    model: 'sonnet', lang: 'fr-FR', speak: true,
    stt: { model: 'gpt-4o-transcribe' },
    tts: { model: 'gpt-4o-mini-tts', voice: 'ash', instructions: "Tu es l'assistant vocal d'un cockpit d'agents, façon Jarvis : voix grave, calme et posée, parfaitement articulée, débit mesuré, ton sobre avec une pointe d'ironie britannique. Jamais enjoué ni commercial." },
  },
  parked: [],    // projets envoyés « Au repos », tout en bas
  // Comptes Claude : « default » = ~/.claude ; les autres ont leur propre dossier (CLAUDE_CONFIG_DIR) sous ~/.claude-accounts
  accounts: [{ key: 'default', label: 'Principal' }],
  projectAccounts: {}, // chemin du projet -> clé du compte à utiliser
  projectSlots: {},    // chemin du projet -> nombre d'emplacements (défaut 4, max 24) ; au-delà de 4 la grille défile
  // Consigne en gros dans l'en-tête de chaque agent : Haiku résume le sujet au 1er prompt puis tous les `every` prompts
  task: { every: 5, model: 'haiku' },
  // Poste Windows : les liens des terminaux passent par le protocole agentdeck-open: (public/windows/agentdeck-links.cmd)
  windowsLinkHandler: false,
  // Bouton « Inviter » d'un projet : pseudo GitHub à inviter sur le dépôt. Vide = ton collaborateur le plus fréquent.
  invitee: '',
  // Tous les agents démarrent SANS demande de permission (--dangerously-skip-permissions), c'est le défaut voulu.
  // commandOf() ajoute le drapeau même si une vieille config.json ne l'a pas.
  commands: [
    { key: 'claude', label: 'Claude', cmd: `claude --dangerously-skip-permissions --append-system-prompt-file ${path.join(__dirname, 'agent-prompt.md')}` },
    { key: 'continue', label: 'Reprendre', cmd: `claude --dangerously-skip-permissions --continue --append-system-prompt-file ${path.join(__dirname, 'agent-prompt.md')}` },
    { key: 'shell', label: 'Shell', cmd: '' },
  ],
};

function loadConfig() {
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; }
  catch { fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_CONFIG, null, 2)); return { ...DEFAULT_CONFIG }; }
}
let config = loadConfig();
const saveConfig = () => fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

// ---------- comptes Claude ----------
// Chaque compte supplémentaire = un CLAUDE_CONFIG_DIR à lui (identifiants, .claude.json), où l'on partage par lien
// symbolique ce qui doit rester commun : réglages (hooks), skills, plugins, et les transcripts (projects/) pour
// que la reprise de conversation marche quel que soit le compte.
const ACCOUNTS_DIR = path.join(HOME, '.claude-accounts');
const SHARED_ITEMS = ['settings.json', 'skills', 'plugins', 'commands', 'agents', 'projects', 'plans', 'CLAUDE.md'];
if (!Array.isArray(config.accounts) || !config.accounts.some((a) => a.key === 'default')) config.accounts = [{ key: 'default', label: 'Principal' }, ...(config.accounts || []).filter((a) => a.key !== 'default')];
config.projectAccounts ||= {};
config.parked = []; // 2026-10-08 : « au repos » abandonné, la croix ne fait qu'arrêter les agents
const accountDir = (a) => (a.key === 'default' ? path.join(HOME, '.claude') : path.join(ACCOUNTS_DIR, a.key));
const getAccount = (key) => config.accounts.find((a) => a.key === key) || config.accounts[0];
const projectAccount = (projectPath) => getAccount(config.projectAccounts[projectPath] || 'default');
config.projectSlots ||= {};
delete config.accountSwitch; // bascule automatique de compte retirée (elle a coupé des agents) : un agent garde toujours le compte prévu
const slotsOf = (projectPath) => Math.max(1, Math.min(MAX_SLOTS, Number(config.projectSlots[projectPath]) || DEFAULT_SLOTS));
const validSlot = (p, slot) => (Number.isInteger(slot) && slot >= 0 && slot < slotsOf(p.path)) || slot === MAIN_SLOT;
const slotNames = (p) => Array.from({ length: slotsOf(p.path) }, (_, i) => sessionName(p.id, i));
// Variables d'environnement à injecter dans la session tmux d'un compte
const accountEnv = (a) => (a.key === 'default' ? [] : ['-e', 'CLAUDE_CONFIG_DIR=' + accountDir(a)]);
// Au démarrage : chaque compte doit pointer vers le commun. Le CLAUDE.md d'un compte peut devenir une copie figée au
// lieu d'un lien → on recrée les liens manquants et on remplace
// une copie de CLAUDE.md par le lien (l'ancienne est gardée à côté en .bak-<date>).
for (const a of config.accounts) {
  if (a.key === 'default') continue;
  const dir = accountDir(a);
  if (!fs.existsSync(dir)) continue;
  for (const item of SHARED_ITEMS) {
    const src = path.join(HOME, '.claude', item), dst = path.join(dir, item);
    try {
      if (!fs.existsSync(src)) continue;
      const st = fs.lstatSync(dst, { throwIfNoEntry: false });
      if (st && item === 'CLAUDE.md' && !st.isSymbolicLink()) fs.renameSync(dst, dst + '.bak-' + new Date().toISOString().slice(0, 10));
      else if (st) continue;
      fs.symlinkSync(src, dst);
    } catch (e) { console.error('liens du compte', a.key, item, e.message); }
  }
}

async function createAccount(label) {
  const base = String(label || '').trim();
  if (!base) throw Object.assign(new Error('nom du compte manquant'), { status: 400 });
  let key = base.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'compte';
  if (key === 'default' || config.accounts.some((a) => a.key === key)) key += '-' + crypto.randomBytes(2).toString('hex');
  const a = { key, label: base };
  const dir = accountDir(a);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  for (const item of SHARED_ITEMS) {
    const src = path.join(HOME, '.claude', item), dst = path.join(dir, item);
    if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
    await fsp.symlink(src, dst);
  }
  // .claude.json sans le compte connecté : garde l'onboarding fait, les projets approuvés et les serveurs MCP
  try {
    const j = JSON.parse(await fsp.readFile(path.join(HOME, '.claude.json'), 'utf8'));
    for (const k of ['oauthAccount', 'userID', 'passesEligibilityCache', 'overageCreditGrantCache', 'modelAccessCache', 'orgModelDefaultCache', 'cachedExtraUsageDisabledReason']) delete j[k];
    if (!fs.existsSync(path.join(dir, '.claude.json'))) await fsp.writeFile(path.join(dir, '.claude.json'), JSON.stringify(j, null, 2), { mode: 0o600 });
  } catch {}
  config.accounts.push(a);
  saveConfig();
  return a;
}

async function removeAccount(key) {
  const a = config.accounts.find((x) => x.key === key);
  if (!a || key === 'default') throw Object.assign(new Error('compte introuvable ou non supprimable'), { status: 400 });
  const live = await listSessions();
  if (Object.entries(slotsState).some(([n, r]) => r.account === key && !isCodexRec(r) && live[n])) throw Object.assign(new Error('des agents tournent encore avec ce compte'), { status: 409 });
  try { await tmux('kill-session', '-t', '=' + loginSession(key)); } catch {}
  const dir = accountDir(a);
  if (dir.startsWith(ACCOUNTS_DIR + path.sep)) await fsp.rm(dir, { recursive: true, force: true }); // les liens symboliques sont retirés, pas leurs cibles
  config.accounts = config.accounts.filter((x) => x.key !== key);
  for (const [p, k] of Object.entries(config.projectAccounts)) if (k === key) delete config.projectAccounts[p];
  saveConfig();
}

// Qui est connecté sur ce compte (lu dans son .claude.json, écrit par Claude Code au login)
async function accountIdentity(a) {
  const dir = accountDir(a);
  const out = { loggedIn: false, email: null, org: null, plan: null, tier: null };
  try {
    const j = JSON.parse(await fsp.readFile(a.key === 'default' ? path.join(HOME, '.claude.json') : path.join(dir, '.claude.json'), 'utf8'));
    if (j.oauthAccount) { out.email = j.oauthAccount.emailAddress || null; out.org = j.oauthAccount.organizationName || null; out.plan = j.oauthAccount.organizationType || null; out.tier = j.oauthAccount.organizationRateLimitTier || null; }
  } catch {}
  try {
    const c = JSON.parse(await fsp.readFile(path.join(dir, '.credentials.json'), 'utf8')).claudeAiOauth;
    if (c && c.accessToken) { out.loggedIn = true; out.plan = c.subscriptionType || out.plan; out.tier = c.rateLimitTier || out.tier; }
  } catch {}
  return out;
}
const loginSession = (key) => `adlogin_${key}`;

// ---------- attention (agent qui attend) ----------
// Les hooks Claude (hooks/agent-event.sh, installés dans ~/.claude/settings.json au démarrage) écrivent
// data/events/<emplacement> : « permission » (autorisation), « question » (AskUserQuestion), « done » (tour terminé, à toi),
// « working » (tu as répondu / un outil tourne). Ça remplace l'heuristique « plus d'activité = a fini ».
const EVENTS_DIR = path.join(DATA, 'events');
fs.mkdirSync(EVENTS_DIR, { recursive: true });
async function readAttention(name) {
  try {
    const j = JSON.parse(await fsp.readFile(path.join(EVENTS_DIR, name), 'utf8'));
    if (!j.kind || j.kind === 'working') return null;
    const out = { kind: j.kind, at: Number(j.at) || 0 };
    if (typeof j.message === 'string' && j.message) out.message = j.message.slice(0, 1200);
    if (voiceTargets.has(name)) out.voice = true;
    return out;
  } catch { return null; }
}
// Emplacements sollicités par la voix : leur fin de tour est lue à voix haute dans le navigateur
const voiceTargets = new Map(); // nom de session -> horodatage
const clearAttention = (name) => fsp.unlink(path.join(EVENTS_DIR, name)).catch(() => {});

const HOOK_SCRIPT = path.join(__dirname, 'hooks/agent-event.sh');
const WANTED_HOOKS = {
  SessionStart: [{ hooks: [{ type: 'command', command: path.join(__dirname, 'hooks/session-start.sh') }] }],
  // async : n'ajoute aucune latence à Claude ; permission_prompt n'est émis qu'après ~6 s d'attente, c'est voulu
  Notification: [
    { matcher: 'permission_prompt|elicitation_dialog|agent_needs_input', hooks: [{ type: 'command', command: `${HOOK_SCRIPT} permission`, async: true, timeout: 10 }] },
    { matcher: 'idle_prompt', hooks: [{ type: 'command', command: `${HOOK_SCRIPT} done`, async: true, timeout: 10 }] },
  ],
  Stop: [{ hooks: [{ type: 'command', command: `${HOOK_SCRIPT} done`, async: true, timeout: 10 }] }],
  // L'agent pose une question (AskUserQuestion) : aucune Notification n'est émise en mode sans permissions, d'où PreToolUse
  PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: `${HOOK_SCRIPT} question`, async: true, timeout: 10 }] }],
  UserPromptSubmit: [{ hooks: [{ type: 'command', command: `${HOOK_SCRIPT} working`, async: true, timeout: 10 }] }],
  PostToolUse: [{ hooks: [{ type: 'command', command: `${HOOK_SCRIPT} working`, async: true, timeout: 10 }] }],
};
// Ajoute nos hooks aux réglages Claude de l'utilisateur s'ils manquent (idempotent, ne touche pas aux autres hooks)
function ensureHooks() {
  const file = path.join(HOME, '.claude/settings.json');
  let st = {};
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  st.hooks ||= {};
  let added = 0;
  for (const [ev, groups] of Object.entries(WANTED_HOOKS)) {
    st.hooks[ev] ||= [];
    for (const g of groups) {
      const want = g.hooks[0].command;
      const present = st.hooks[ev].some((x) => (x.hooks || []).some((hk) => hk.command === want) && (x.matcher || '') === (g.matcher || ''));
      if (!present) { st.hooks[ev].push(g); added++; }
    }
  }
  if (!added) return;
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak-agentdeck-hooks');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(st, null, 2) + '\n'); // écriture en place : garde un éventuel lien symbolique
    console.log(`hooks Claude installés (${added}) dans ${file}`);
  } catch (e) { console.error('hooks Claude :', e.message); }
}
ensureHooks();

let TOKEN;
try { TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); }
catch { TOKEN = crypto.randomBytes(24).toString('base64url'); fs.writeFileSync(TOKEN_FILE, TOKEN, { mode: 0o600 }); }

const safeEq = (a, b) => typeof a === 'string' && a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const isAuthed = (cookies) => safeEq(cookies && cookies.ad_token, TOKEN);

// ---------- projets ----------
const projId = (p) => crypto.createHash('sha1').update(p).digest('hex').slice(0, 10);
const sessionName = (id, slot) => `ad_${id}_${slot}`;

// « Agent libre » : un espace hors projet pour les demandes générales. Toujours en tête de liste, jamais au
// repos, pas de reprise automatique (temporaire par nature : on lance, on demande, on arrête).
const SCRATCH = path.join(HOME, '.agentdeck', 'libre');
try {
  fs.mkdirSync(SCRATCH, { recursive: true });
  if (!fs.existsSync(path.join(SCRATCH, 'CLAUDE.md'))) fs.writeFileSync(path.join(SCRATCH, 'CLAUDE.md'), "# Agent libre\n\nEspace temporaire d'AgentDeck pour les demandes générales, hors de tout projet. Ne crée des fichiers ici que si on te le demande ; si la demande concerne un projet précis, demande son chemin (les projets sont en général sous ~/projects).\n");
} catch (e) { console.error('agent libre', e.message); }
const isScratch = (p) => p === SCRATCH;

let projectCache = { at: 0, list: [] };
async function discoverProjects(force) {
  if (!force && Date.now() - projectCache.at < 10000) return projectCache.list;
  const found = new Map();
  const add = (p) => { const abs = path.resolve(p); if (!config.hidden.includes(abs)) found.set(projId(abs), abs); };
  for (const root of config.roots) {
    let entries = [];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const dir = path.join(root, e.name);
      if (config.roots.includes(dir)) continue;
      for (const m of PROJECT_MARKERS) {
        if (fs.existsSync(path.join(dir, m))) { add(dir); break; }
      }
    }
  }
  for (const p of config.extra) if (fs.existsSync(p)) add(p);
  const list = await Promise.all([...found].map(async ([id, p]) => ({ id, path: p, name: path.basename(p), parked: config.parked.includes(p), account: projectAccount(p).key, slots: slotsOf(p), lastActivity: await lastActivity(p) })));
  list.sort((a, b) => b.lastActivity - a.lastActivity);
  // Dossier supprimé mais agents encore en vie (ex. : Claude a effacé son propre projet) : on garde une entrée
  // fantôme pour pouvoir fermer ces agents depuis l'interface
  try {
    const live = await listSessions();
    for (const name of Object.keys(live)) {
      const m = /^ad_([0-9a-f]{10})_\d$/.exec(name);
      if (!m || found.has(m[1]) || list.some((x) => x.id === m[1])) continue;
      const rec = slotsState[name];
      if (!rec || !rec.project) continue;
      list.push({ id: m[1], path: rec.project, name: path.basename(rec.project), missing: true, parked: false, account: projectAccount(rec.project).key, lastActivity: rec.startedAt || 0 });
    }
  } catch {}
  list.unshift({ id: projId(SCRATCH), path: SCRATCH, name: 'Agent libre', scratch: true, parked: false, account: projectAccount(SCRATCH).key, slots: slotsOf(SCRATCH), lastActivity: await lastActivity(SCRATCH) });
  projectCache = { at: Date.now(), list };
  return list;
}

// Dernière activité de dev d'un projet : dernier commit, fichiers modifiés/nouveaux non ignorés par git, dernière session Claude.
// Les fichiers gitignorés (data, logs, db écrits par les bots en prod) ne comptent pas.
const activityCache = new Map();
const NOISE = /(^|\/)(logs?|data|tmp)(\/|$)|\.(log|db|sqlite|db-wal|db-shm|jsonl|pid)$/;
async function lastActivity(root) {
  const c = activityCache.get(root);
  if (c && Date.now() - c.at < 120000) return c.ts;
  let ts = 0;
  const bump = async (abs) => { try { ts = Math.max(ts, (await fsp.stat(abs)).mtimeMs); } catch {} };
  let changed = null;
  try {
    ts = Number((await run('git', ['log', '-1', '--format=%ct'], { cwd: root })).trim()) * 1000 || 0;
    changed = (await run('git', ['ls-files', '-m', '-o', '--exclude-standard', '-z'], { cwd: root })).split('\0').filter(Boolean);
  } catch {}
  if (changed) {
    for (const f of changed.filter((f) => !NOISE.test(f)).slice(0, 3000)) await bump(path.join(root, f));
  } else {
    let budget = 4000; // pas de git : on parcourt l'arbre
    const walk = async (dir, rel, depth) => {
      let entries = [];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (budget-- <= 0) return;
        const r = rel ? rel + '/' + e.name : e.name;
        if (IGNORE.has(e.name) || NOISE.test(r)) continue;
        if (e.isDirectory()) { if (depth < 6) await walk(path.join(dir, e.name), r, depth + 1); }
        else if (e.isFile()) await bump(path.join(dir, e.name));
      }
    };
    await walk(root, '', 0);
  }
  for (const a of config.accounts) await bump(path.join(accountDir(a), 'projects', root.replace(/[^A-Za-z0-9]/g, '-')));
  activityCache.set(root, { at: Date.now(), ts });
  return ts;
}
async function getProject(id) {
  let p = (await discoverProjects()).find((x) => x.id === id);
  if (!p) p = (await discoverProjects(true)).find((x) => x.id === id);
  return p;
}

// Résout un chemin relatif dans le projet en refusant toute sortie de la racine
function resolveIn(root, rel = '') {
  const abs = path.resolve(root, '.' + path.sep + rel);
  const r = path.relative(root, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) throw Object.assign(new Error('chemin hors projet'), { status: 400 });
  return abs;
}

// ---------- tmux ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 32 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}
const tmux = (...args) => run('tmux', ['-L', TMUX_SOCK, '-f', TMUX_CONF, ...args]);

async function listSessions() {
  try {
    const out = await tmux('list-sessions', '-F', '#{session_name}\t#{session_activity}\t#{session_attached}\t#{pane_current_command}\t#{pane_title}');
    const map = {};
    for (const line of out.trim().split('\n')) {
      const [name, activity, attached, command, ...title] = line.split('\t');
      if (!name) continue;
      map[name] = { activity: Number(activity) * 1000, attached: Number(attached), command };
      // Codex : l'état vient du titre du terminal (Working / Ready / Action Required), plus sûr que l'activité de l'écran
      const rec = slotsState[name];
      if (rec && rec.agent === 'codex' && !SHELLS.has(command)) {
        let st = codex.titleState(title.join('\t'));
        // Titre jamais posé depuis plus d'une minute : Codex est bloqué sur un écran de démarrage (connexion, confiance,
        // migration de modèle…), qui ne pose pas de titre. On le signale comme une question en attente.
        if (st) codexNoTitle.delete(name);
        else { if (!codexNoTitle.has(name)) codexNoTitle.set(name, Date.now()); if (Date.now() - codexNoTitle.get(name) > 60000) st = 'action'; }
        if (st === 'busy') map[name].activity = Date.now();
        else if (st === 'ready' || st === 'action') map[name].activity = Math.min(map[name].activity, Date.now() - 10000);
        if (st === 'action') { if (!codexActionAt.has(name)) codexActionAt.set(name, Date.now()); map[name].codexAction = codexActionAt.get(name); }
        else codexActionAt.delete(name);
      }
    }
    return map;
  } catch { return {}; } // pas de serveur tmux = aucune session
}

// Codex affiche « Action Required » dans son titre quand un écran attend une réponse (menu, confirmation) : même pastille
// « attend ton autorisation » que Claude. Horodatage = première fois vue (deck wait compare les signaux par leur date).
const codexActionAt = new Map();
const codexNoTitle = new Map(); // session -> première fois vue sans titre d'état Codex
const codexAttention = (s, att) => (s && s.codexAction && !(att && (att.kind === 'permission' || att.kind === 'question')) ? { kind: 'permission', at: s.codexAction, message: 'Codex attend une réponse dans son terminal' } : att);

async function hasSession(name) {
  try { await tmux('has-session', '-t', '=' + name); return true; } catch { return false; }
}

// ---------- git & fichiers ----------
async function gitStatus(root) {
  try {
    const top = (await run('git', ['rev-parse', '--show-toplevel'], { cwd: root })).trim();
    const out = await run('git', ['status', '--porcelain=v1', '-z', '.'], { cwd: root });
    const res = {};
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (!entry) continue;
      const code = entry.slice(0, 2);
      const file = entry.slice(3);
      if (code[0] === 'R' || code[0] === 'C') i++; // ignore l'ancien nom
      const rel = path.relative(root, path.join(top, file));
      if (!rel.startsWith('..')) res[rel.replace(/\/$/, '')] = code.trim() || code;
    }
    return { repo: true, files: res };
  } catch { return { repo: false, files: {} }; }
}

const fileListCache = new Map();
async function listAllFiles(root) {
  const c = fileListCache.get(root);
  if (c && Date.now() - c.at < 20000) return c.files;
  const files = [];
  async function walk(dir, rel) {
    if (files.length > 30000) return;
    let entries = [];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (IGNORE.has(e.name)) continue;
      const r = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile() || e.isSymbolicLink()) files.push(r);
    }
  }
  await walk(root, '');
  fileListCache.set(root, { at: Date.now(), files });
  return files;
}

const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', avif: 'image/avif', pdf: 'application/pdf' };

// ---------- emplacements persistants ----------
// data/slots.json garde, pour chaque emplacement, le projet, le type de lancement et l'ID de conversation Claude.
// Le hook SessionStart de Claude (hooks/session-start.sh) écrit data/sessions/<emplacement> à chaque nouvelle
// conversation (/clear, /resume…), pour qu'on reprenne toujours la bonne.
const SLOTS_FILE = path.join(DATA, 'slots.json');
const SESS_DIR = path.join(DATA, 'sessions');
fs.mkdirSync(SESS_DIR, { recursive: true });
let slotsState = {};
try { slotsState = JSON.parse(fs.readFileSync(SLOTS_FILE, 'utf8')); } catch {}
const saveSlots = () => fs.writeFileSync(SLOTS_FILE, JSON.stringify(slotsState, null, 2));
const writeSessionFile = (name, sid) => fs.writeFileSync(path.join(SESS_DIR, name), sid);
function currentSessionId(name, rec) {
  try { const v = fs.readFileSync(path.join(SESS_DIR, name), 'utf8').trim(); if (/^[0-9a-f-]{36}$/.test(v)) return v; } catch {}
  return rec && rec.sessionId;
}
const SKIP_PERMS = '--dangerously-skip-permissions';
// Toute commande `claude` lancée par le cockpit tourne en bypass permissions, quoi que dise config.json
const withSkipPerms = (cmd) => (/^claude\b/.test(cmd) && !cmd.includes(SKIP_PERMS) ? cmd.replace(/^claude\b/, 'claude ' + SKIP_PERMS) : cmd);
// Le Main orchestre et ne fait pas le travail : pas de sous-agents ni d'édition de fichiers (2026-12-13, hiérarchie
// voulue : Main → agents des terminaux → leurs sous-agents). Il garde Bash (commande deck) et la lecture pour vérifier.
const ORCH_DENY = 'Agent,Task,Edit,MultiEdit,Write,NotebookEdit';
const commandOf = (key) => (key === 'orchestrator' ? `claude ${SKIP_PERMS} --disallowedTools ${ORCH_DENY} --append-system-prompt-file ${ORCH_PROMPT}` : withSkipPerms((config.commands.find((x) => x.key === key) || config.commands[0]).cmd));
const baseCmd = (key) => commandOf(key).replace(/\s--continue\b/, '');
// --resume échoue si la conversation n'a jamais reçu de message (pas de transcript) : on la recrée avec le même ID
// Chaque compte Claude a son dossier de config, donc ses propres transcripts (<config>/projects/<projet>/<id>.jsonl).
// Les IDs de conversation sont uniques : on cherche dans tous les comptes, le compte principal par défaut.
const transcriptRel = (project, sid) => path.join('projects', project.replace(/[^A-Za-z0-9]/g, '-'), sid + '.jsonl');
const transcriptAccount = (project, sid) => config.accounts.find((a) => fs.existsSync(path.join(accountDir(a), transcriptRel(project, sid)))) || null;
const transcriptPath = (project, sid) => path.join(accountDir(transcriptAccount(project, sid) || getAccount('default')), transcriptRel(project, sid));
const hasTranscript = (project, sid) => !!transcriptAccount(project, sid);
// Vue « Équipe » : noms de session Claude ↔ emplacements, et messages échangés entre agents (team.js)
const team = require('./team')({ DATA, HOME, run, transcriptPath: (project, sid) => convPath(project, sid), codexExchanges: (file, clean) => codex.recentForBrief(file, clean), configDirs: () => config.accounts.map(accountDir), model: () => (config.task && config.task.model) || 'haiku' });
// ---------- Codex (OpenAI Codex CLI), agent de première classe à côté de Claude : codex.js ----------
// Un emplacement Codex a dans slotsState { agent: 'codex', cmdKey: 'codex', account: <clé de compte Codex> }.
// Ses conversations sont les rollouts de $CODEX_HOME/sessions ; leur ID (UUIDv7) arrive par le hook SessionStart.
const SHELLS = new Set(['bash', 'zsh', 'sh', 'dash', 'fish']);
const codex = require('./codex')({ HOME, ROOT: __dirname, run });
if (!Array.isArray(config.codexAccounts) || !config.codexAccounts.some((a) => a.key === 'default')) config.codexAccounts = [{ key: 'default', label: 'Principal' }, ...(config.codexAccounts || []).filter((a) => a.key !== 'default')];
config.projectCodexAccounts ||= {};
for (const a of config.codexAccounts) if (a.key !== 'default' && fs.existsSync(codex.homeOf(a))) codex.linkShared(a);
const getCodexAccount = (key) => config.codexAccounts.find((a) => a.key === key) || config.codexAccounts[0];
const projectCodexAccount = (projectPath) => getCodexAccount(config.projectCodexAccounts[projectPath] || 'default');
// Prompt agent de Claude (agent-prompt.md, règle [Main] comprise), passé à Codex en developer_instructions
const codexInstructions = () => { try { return fs.readFileSync(path.join(__dirname, 'agent-prompt.md'), 'utf8').trim(); } catch { return ''; } };
const codexCmd = (project, opts = {}) => codex.command({ cwd: project, instructions: codexInstructions(), ...opts });
// Conversation d'un emplacement, Claude ou Codex : chemin du fichier (synchrone, rollouts Codex en cache) et existence
const convPath = (project, sid) => (codex.isCodexSid(sid) ? codex.cachedFile(sid) || path.join(DATA, 'missing-rollout') : transcriptPath(project, sid));
const hasConv = async (project, sid) => (codex.isCodexSid(sid) ? !!(await codex.findRollout(sid, config.codexAccounts)) : hasTranscript(project, sid));
// Genre d'agent affiché (badge) : codex, claude, ou shell quand l'agent est sorti
const agentKind = (rec, s) => (!s || SHELLS.has(s.command) ? 'shell' : rec && rec.agent === 'codex' ? 'codex' : s.command === 'claude' || (rec && rec.cmdKey !== 'shell') ? 'claude' : 'shell');
const isCodexRec = (rec) => !!(rec && rec.agent === 'codex');
// Commande de (re)lancement d'un emplacement d'après son enregistrement : Codex reprend sa conversation si elle existe
async function relaunchCmd(rec, sid) {
  if (isCodexRec(rec)) return codexCmd(rec.project, sid && (await codex.findRollout(sid, config.codexAccounts)) ? { resume: sid } : {});
  const cmd = commandOf(rec.cmdKey);
  return /^claude\b/.test(cmd) && sid ? resumeCmd(rec.cmdKey, sid, rec.project) : cmd;
}

// État de la reprise auto : conversations fermées à la main, projets où tout a été arrêté volontairement
const AUTO_FILE = path.join(DATA, 'autoresume.json');
let autoState = { dismissed: [], suppressed: [] };
try { autoState = { ...autoState, ...JSON.parse(fs.readFileSync(AUTO_FILE, 'utf8')) }; } catch {}
const saveAuto = () => fs.writeFileSync(AUTO_FILE, JSON.stringify(autoState, null, 2));

async function readSlice(file, fromEnd, len) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const n = Math.min(size, len);
    const buf = Buffer.alloc(n);
    await fh.read(buf, 0, n, fromEnd ? size - n : 0);
    return { text: buf.toString('utf8'), size };
  } finally { await fh.close(); }
}

// Conversations interactives (pas les `claude -p` des scripts) d'un projet, de la plus récente à la plus ancienne.
// La date vient du dernier message (les fichiers migrés ont tous la date de la migration).
// Chaque conversation porte le compte Claude qui la détient : on la reprend avec ce compte-là (sinon --resume ne la trouve pas).
async function resumableConversations(project) {
  const live = new Set(Object.entries(slotsState).filter(([, r]) => !r.stopped).map(([n, r]) => currentSessionId(n, r)));
  const out = [], seen = new Set();
  for (const a of config.accounts) {
    const dir = path.join(accountDir(a), 'projects', project.replace(/[^A-Za-z0-9]/g, '-'));
    let files = [];
    try { files = (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const sid = f.slice(0, -6);
      if (seen.has(sid) || autoState.dismissed.includes(sid) || live.has(sid) || orchSids.has(sid)) continue;
      seen.add(sid);
      const fp = path.join(dir, f);
      try {
        const head = (await readSlice(fp, false, 256 * 1024)).text;
        if (!/"entrypoint":"cli"/.test(head) || !/"type":"user"/.test(head)) continue;
        const tail = (await readSlice(fp, true, 256 * 1024)).text;
        const stamps = [...tail.matchAll(/"timestamp":"([^"]+)"/g)];
        const t = stamps.length ? Date.parse(stamps[stamps.length - 1][1]) : 0;
        out.push({ sid, t, account: a.key });
      } catch {}
    }
  }
  // Conversations Codex du même dossier (rollouts de chaque compte Codex)
  try {
    for (const c of await codex.conversations(project, config.codexAccounts, Math.max(3, (config.autoResume && config.autoResume.days) || 3) + 27)) {
      if (seen.has(c.sid) || autoState.dismissed.includes(c.sid) || live.has(c.sid) || orchSids.has(c.sid)) continue;
      seen.add(c.sid);
      out.push({ ...c, agent: 'codex' });
    }
  } catch (e) { console.error('conversations Codex', e.message); }
  return out.sort((a, b) => b.t - a.t);
}

// ---------- consigne de l'agent (en gros dans l'en-tête) ----------
// Le hook UserPromptSubmit (hooks/agent-event.sh) journalise chaque demande dans data/prompts/<conversation>.
// Au premier prompt puis tous les config.task.every, Haiku résume le sujet de fond en une dizaine de mots
// (data/tasks.json, par ID de conversation). Un texte saisi à la main prend le dessus ; vide = retour au résumé.
// Conversations lancées avant le journal : les demandes sont relues dans le transcript Claude.
const TASKS_FILE = path.join(DATA, 'tasks.json');
const PROMPTS_DIR = path.join(DATA, 'prompts');
fs.mkdirSync(PROMPTS_DIR, { recursive: true });
let tasksState = {}; // sid -> { manual?, auto?, n (nb de demandes au dernier résumé), at }
try { tasksState = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8')); } catch {}
const saveTasks = () => fs.writeFileSync(TASKS_FILE, JSON.stringify(tasksState, null, 2));
const TASK_MAX = 300;
const taskText = (s) => String(s || '').replace(/\S*\.agentdeck\/pastes\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, TASK_MAX);
const TASK_SYSTEM = "Tu nommes la fenêtre d'un agent de code dans un cockpit. On te donne la première demande d'un développeur à cet agent, puis ses demandes les plus récentes. Réponds par un seul titre en français, 10 mots maximum, qui dit sur quoi l'agent travaille en ce moment : le sujet de fond, pas le dernier détail. Pas de guillemets, pas de point final, pas de préambule.";

// Texte d'une entrée « user » du transcript si c'est une vraie demande humaine (ni commande slash, ni message système, ni résumé de compaction)
function humanPrompt(line) {
  if (!line.includes('"type":"user"')) return '';
  let j; try { j = JSON.parse(line); } catch { return ''; }
  if (j.type !== 'user' || j.isMeta || j.isSidechain) return '';
  const c = j.message && j.message.content;
  const t = taskText(typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ') : '');
  return !t || t.startsWith('<') || t.startsWith('/') || /^This session is being continued/.test(t) ? '' : t;
}
// Demandes humaines d'un transcript : les `first` premières, puis les `last` dernières (lecture ligne à ligne ; une image collée fait des lignes de plusieurs Mo)
async function transcriptPrompts(file, first = 1, last = 12, maxBytes = 16 * 1024 * 1024) {
  const { size } = await fsp.stat(file);
  const head = [], tail = [];
  const scan = async (opts, onLine) => {
    const rl = readline.createInterface({ input: fs.createReadStream(file, opts), crlfDelay: Infinity });
    try { for await (const line of rl) if (onLine(humanPrompt(line))) break; } finally { rl.close(); }
  };
  await scan({ end: Math.min(size, maxBytes) }, (t) => { if (t) head.push(t); return head.length >= first; });
  if (size > maxBytes) await scan({ start: size - maxBytes }, (t) => { if (t) tail.push(t); return false; }); // on ignore la ligne coupée au début : pas une demande
  else await scan({}, (t) => { if (t) tail.push(t); return false; });
  return { first: head, last: tail.slice(-last) };
}
async function promptLog(sid) {
  try { return (await fsp.readFile(path.join(PROMPTS_DIR, sid), 'utf8')).split('\n').filter(Boolean).map((l) => { try { return taskText(JSON.parse(l).prompt); } catch { return ''; } }).filter(Boolean); }
  catch { return []; }
}
const summarizing = new Set();
async function summarize(project, sid, n) {
  if (summarizing.has(sid) || summarizing.size >= 3) return; // au plus 3 Haiku à la fois ; le reste repassera au prochain sondage
  summarizing.add(sid);
  const t = (tasksState[sid] ||= {});
  try {
    const cx = codex.isCodexSid(sid) && (await codex.findRollout(sid, config.codexAccounts));
    const file = cx ? cx.file : transcriptPath(project, sid);
    let first = [], last = await promptLog(sid);
    try {
      const tp = cx ? await codex.prompts(file, 1, last.length ? 0 : 12, taskText) : await transcriptPrompts(file, 1, last.length ? 0 : 12);
      first = tp.first;
      if (!last.length) last = tp.last; // conversation lancée avant le journal des demandes
    } catch {}
    if (!last.length && !first.length) return;
    const prompt = `Projet : ${path.basename(project)}\n\n## Première demande\n${first[0] || '(inconnue)'}\n\n## Demandes récentes (de la plus ancienne à la plus récente)\n${last.slice(-12).map((p) => '- ' + p.slice(0, 300)).join('\n')}`;
    const env = { ...process.env };
    delete env.AGENTDECK_SESSION; delete env.CLAUDE_CONFIG_DIR;
    const args = ['-p', '--no-session-persistence', '--output-format', 'text', '--model', (config.task && config.task.model) || 'haiku', '--tools', '', '--max-turns', '1', '--system-prompt', TASK_SYSTEM, prompt];
    const raw = await run('claude', args, { cwd: HOME, env, timeout: 60000 });
    const text = taskText(raw.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '').replace(/^["«»\s]+|["«»\s.]+$/g, '').slice(0, 120);
    if (text) t.auto = text;
  } catch (e) { console.error('résumé de consigne :', sid, String(e.stderr || e.message || e).slice(0, 300)); }
  finally { t.n = n; t.at = Date.now(); saveTasks(); summarizing.delete(sid); }
}
const promptCounts = new Map(); // sid -> { size, n }
async function promptCount(sid) {
  let size = 0;
  try { size = (await fsp.stat(path.join(PROMPTS_DIR, sid))).size; } catch { return 0; }
  const c = promptCounts.get(sid);
  if (c && c.size === size) return c.n;
  const n = (await promptLog(sid)).length;
  promptCounts.set(sid, { size, n });
  return n;
}
async function taskOf(project, sid) {
  if (!sid) return null;
  const t = tasksState[sid] || {};
  if (t.manual) return { text: t.manual, manual: true };
  const n = await promptCount(sid);
  const every = Math.max(1, Number(config.task && config.task.every) || 5);
  // Premier résumé dès qu'on connaît la conversation (même sans journal : relecture du transcript), puis tous les `every` prompts
  const due = t.n === undefined ? await hasConv(project, sid) : n > t.n && n % every === 0;
  if (due && !summarizing.has(sid) && !(t.n === undefined && t.at > Date.now() - 600000)) summarize(project, sid, n);
  return t.auto ? { text: t.auto } : null;
}

const resumeCmd = (key, sid, project) => `${baseCmd(key === 'continue' ? 'claude' : key)} ${hasTranscript(project, sid) ? '--resume' : '--session-id'} ${sid}`;

// Agents laissés seuls des heures : même en --dangerously-skip-permissions, Claude Code s'arrête sur « can't be sure it
// read this command the way the shell will… » dès qu'il ne sait pas analyser une commande (gros heredoc), et attend
// une réponse indéfiniment. Cette variable (doc : code.claude.com/docs/en/permission-modes) lève ces arrêts ; la
// protection contre les rm catastrophiques est reprise par ~/.claude/hooks/rm-guard.py (refus sans question).
// Ne fonctionne que s'il n'y a aucun hook PermissionRequest dans les réglages (2026-11-30).
const UNATTENDED_ENV = ['-e', 'CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1'];
// kind 'codex' : `account` est un compte Codex (CODEX_HOME), sinon un compte Claude (CLAUDE_CONFIG_DIR)
async function spawnSlot(name, cwd, cmd, size = {}, account = getAccount('default'), kind = 'claude') {
  await clearAttention(name);
  const cols = Math.max(20, Math.min(500, Number(size.cols) || 160));
  const rows = Math.max(5, Math.min(200, Number(size.rows) || 40));
  await tmux('new-session', '-d', '-s', name, '-c', cwd, '-x', String(cols), '-y', String(rows), '-e', 'AGENTDECK_SESSION=' + name, '-e', 'AGENTDECK_ACCOUNT=' + account.key, '-e', 'AGENTDECK_PROJECT=' + name.split('_')[1], '-e', `AGENTDECK_URL=http://127.0.0.1:${PORT}`, ...UNATTENDED_ENV, ...(kind === 'codex' ? [...codex.envOf(account), '-e', 'NODE_NO_WARNINGS=1'] : accountEnv(account)), 'bash', '-l');
  if (cmd) await tmux('send-keys', '-t', '=' + name + ':', cmd, 'Enter');
}

// Au démarrage (ex. après un reboot du VPS) : relance chaque emplacement qui tournait et reprend sa conversation
async function restoreSlots() {
  const live = await listSessions();
  for (const [name, rec] of Object.entries(live)) {
    // sessions lancées avant cette fonctionnalité : on les adopte
    const m = /^ad_([0-9a-f]{10})_(\d+)$/.exec(name);
    if (!m || slotsState[name]) continue;
    const p = (await discoverProjects(true)).find((x) => x.id === m[1]);
    if (p) slotsState[name] = { project: p.path, slot: Number(m[2]), cmdKey: rec.command === 'claude' ? 'continue' : 'shell', sessionId: null, stopped: false };
  }
  for (const [name, rec] of Object.entries(slotsState)) {
    if (rec.stopped || live[name] || !fs.existsSync(rec.project)) continue;
    const sid = currentSessionId(name, rec);
    const cx = isCodexRec(rec);
    try {
      const cmd = await relaunchCmd(rec, sid);
      await spawnSlot(name, rec.project, cmd, {}, cx ? getCodexAccount(rec.account) : getAccount(rec.account || projectAccount(rec.project).key), cx ? 'codex' : 'claude');
      console.log('restauré', name, cx ? 'codex' : '', sid || '');
    } catch (e) { console.error('restauration', name, e.message); }
  }
  saveSlots();
}

// Une session qui disparaît pendant que le serveur tourne a été quittée volontairement (exit) : pas de reprise auto
async function watchSlots() {
  const live = await listSessions();
  let changed = false;
  for (const [name, rec] of Object.entries(slotsState)) {
    if (!rec.stopped && !live[name]) { rec.stopped = true; changed = true; }
  }
  if (changed) saveSlots();
}

// ---------- HTTP ----------
const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '20mb' }));
app.use(cookieParser());

app.post('/api/login', (req, res) => {
  if (!safeEq(req.body && req.body.token, TOKEN)) return res.status(401).json({ error: 'token invalide' });
  res.cookie('ad_token', TOKEN, { httpOnly: true, sameSite: 'strict', maxAge: 1000 * 3600 * 24 * 90 });
  res.json({ ok: true });
});

// ?token=... dans l'URL connecte directement
app.get('/', (req, res, next) => {
  if (req.query.token && safeEq(req.query.token, TOKEN)) {
    res.cookie('ad_token', TOKEN, { httpOnly: true, sameSite: 'strict', maxAge: 1000 * 3600 * 24 * 90 });
    return res.redirect('/');
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') })); // toujours revalider après un déploiement
app.use('/vendor/xterm', express.static(path.join(__dirname, 'node_modules/@xterm/xterm')));
app.use('/vendor/xterm-fit', express.static(path.join(__dirname, 'node_modules/@xterm/addon-fit')));
app.use('/vendor/xterm-links', express.static(path.join(__dirname, 'node_modules/@xterm/addon-web-links')));
app.use('/vendor/xterm-webgl', express.static(path.join(__dirname, 'node_modules/@xterm/addon-webgl')));
app.use('/vendor/xterm-clipboard', express.static(path.join(__dirname, 'node_modules/@xterm/addon-clipboard')));
app.use('/vendor/monaco', express.static(path.join(__dirname, 'node_modules/monaco-editor')));

app.use('/api', (req, res, next) => (isAuthed(req.cookies) ? next() : res.status(401).json({ error: 'non authentifié' })));

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => res.status(e.status || 500).json({ error: e.message }));
const withProject = (fn) => wrap(async (req, res) => {
  const p = await getProject(req.params.id);
  if (!p) return res.status(404).json({ error: 'projet inconnu' });
  return fn(req, res, p);
});

app.get('/api/config', wrap(async (req, res) => res.json({ host: os.hostname(), slots: DEFAULT_SLOTS, maxSlots: MAX_SLOTS, staleDays: config.staleDays, commands: commandList(), codex: await codex.detect(), codexAccounts: config.codexAccounts.map(({ key, label }) => ({ key, label })), accounts: config.accounts, projectAccounts: config.projectAccounts, windowsLinkHandler: !!config.windowsLinkHandler, cloneRoot: cloneRoot(), voice: { ...config.voice, stt: !!secret('OPENAI_API_KEY'), tts: !!secret('OPENAI_API_KEY') } })));

app.get('/api/projects', wrap(async (req, res) => res.json(await discoverProjects(req.query.refresh === '1'))));

app.post('/api/projects', wrap(async (req, res) => {
  let p = String((req.body && req.body.path) || '').trim();
  if (p.startsWith('~')) p = path.join(HOME, p.slice(1));
  p = path.resolve(p);
  const st = await fsp.stat(p).catch(() => null);
  if (!st || !st.isDirectory()) return res.status(400).json({ error: 'dossier introuvable' });
  config.hidden = config.hidden.filter((h) => h !== p);
  if (!config.extra.includes(p)) config.extra.push(p);
  saveConfig();
  await discoverProjects(true);
  res.json({ id: projId(p), path: p, name: path.basename(p) });
}));

// La croix de la liste : arrête tous les agents du projet (sans reprise auto). Le projet reste dans la liste,
// il retombe simplement dans « Récents » comme n'importe quel projet sans agent.
app.post('/api/projects/:id/stop', withProject(async (req, res, p) => {
  await stopProject(p);
  res.json({ ok: true });
}));

// « Au repos » (plus utilisé par l'interface) : arrête les agents et sort le projet de la liste
app.post('/api/projects/:id/park', withProject(async (req, res, p) => {
  if (p.scratch) return res.status(400).json({ error: "l'agent libre reste toujours dans la liste" });
  const parked = !!(req.body && req.body.parked);
  config.parked = config.parked.filter((x) => x !== p.path);
  if (parked) { config.parked.push(p.path); await stopProject(p); }
  saveConfig();
  await discoverProjects(true);
  res.json({ ok: true });
}));

app.delete('/api/projects/:id', withProject(async (req, res, p) => {
  config.extra = config.extra.filter((e) => e !== p.path);
  if (!config.hidden.includes(p.path)) config.hidden.push(p.path);
  saveConfig();
  await discoverProjects(true);
  res.json({ ok: true });
}));

// État de toutes les sessions, pour les pastilles d'activité
app.get('/api/status', wrap(async (req, res) => {
  const sessions = await listSessions();
  await team.scanSessions();
  const out = {};
  for (const [name, s] of Object.entries(sessions)) {
    const m = /^ad_([0-9a-f]{10})_(\d+)$/.exec(name);
    if (!m) continue;
    const rec = slotsState[name];
    if (Number(m[2]) === MAIN_SLOT && rec) noteOrch(currentSessionId(name, rec));
    (out[m[1]] ||= {})[m[2]] = { ...s, agent: agentKind(rec, s), account: (rec && rec.account) || 'default', attention: codexAttention(s, await readAttention(name)), task: rec ? await taskOf(rec.project, currentSessionId(name, rec)) : null, name: team.nameOf(name), claudeStatus: team.claudeStatusOf(name) };
  }
  const resumable = {};
  for (const [name, rec] of Object.entries(slotsState)) {
    const m = /^ad_([0-9a-f]{10})_(\d+)$/.exec(name);
    if (m && !sessions[name] && currentSessionId(name, rec)) (resumable[m[1]] ||= {})[m[2]] = true;
  }
  res.json({ now: Date.now(), sessions: out, resumable });
}));

// Vue « Équipe » : tous les agents (d'un projet ou de tous) avec leur nom de session, leur état, leur consigne et un point
// de situation en 2-3 phrases (Haiku, régénéré quand la conversation avance). ?scope=<id projet> ou all.
app.get('/api/team', wrap(async (req, res) => {
  const scope = req.query.scope && req.query.scope !== 'all' ? String(req.query.scope) : null;
  const [sessions, projects] = await Promise.all([listSessions(), discoverProjects()]);
  await team.scanSessions();
  const byId = Object.fromEntries(projects.map((p) => [p.id, p]));
  const agents = [];
  for (const [name, s] of Object.entries(sessions)) {
    const m = /^ad_([0-9a-f]{10})_(\d+)$/.exec(name);
    if (!m || (scope && m[1] !== scope)) continue;
    const rec = slotsState[name];
    const sid = rec ? currentSessionId(name, rec) : null;
    const task = rec ? await taskOf(rec.project, sid) : null;
    agents.push({ project: m[1], projectName: (byId[m[1]] || {}).name || '?', slot: Number(m[2]), activity: s.activity, command: s.command,
      name: team.nameOf(name), claudeStatus: team.claudeStatusOf(name), account: (rec && rec.account) || 'default', agent: agentKind(rec, s),
      attention: codexAttention(s, await readAttention(name)), task, brief: rec && (s.command === 'claude' || agentKind(rec, s) === 'codex') ? await team.briefOf(rec.project, sid, task && task.text) : null });
  }
  agents.sort((x, y) => x.projectName.localeCompare(y.projectName) || x.slot - y.slot);
  res.json({ now: Date.now(), agents });
}));

// ---------- usage Claude (limites du plan) ----------
// Même source que /usage dans Claude Code : l'API OAuth de claude.ai, interrogée avec le token que Claude Code
// garde dans ~/.claude/.credentials.json (il le rafraîchit lui-même tant qu'une session tourne). Endpoint non
// documenté : on reste défensif et on garde la dernière réponse valide si l'appel échoue.
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const USAGE_TTL = 60000;
const usageCaches = new Map(); // clé du compte -> { at, data, error }
const USAGE_LABELS = { session: 'Session · 5 h', weekly_all: 'Semaine', weekly_scoped: 'Semaine' };
async function fetchUsage(account = getAccount('default')) {
  let usageCache = usageCaches.get(account.key) || { at: 0, data: null, error: null };
  if (Date.now() - usageCache.at < USAGE_TTL) return usageCache;
  let creds;
  try { creds = JSON.parse(await fsp.readFile(path.join(accountDir(account), '.credentials.json'), 'utf8')).claudeAiOauth; } catch {}
  if (!creds || !creds.accessToken) {
    usageCache = { at: Date.now(), data: null, error: 'compte non connecté' };
    usageCaches.set(account.key, usageCache);
    return usageCache;
  }
  try {
    const r = await fetch(USAGE_URL, {
      headers: { authorization: 'Bearer ' + creds.accessToken, 'anthropic-beta': 'oauth-2025-04-20', accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(r.status === 401 ? 'token Claude expiré : ouvre un agent pour le rafraîchir' : 'API usage : HTTP ' + r.status);
    const j = await r.json();
    const limits = (Array.isArray(j.limits) ? j.limits : []).map((l) => ({
      kind: l.kind,
      label: l.kind === 'weekly_scoped' && l.scope && l.scope.model ? `${l.scope.model.display_name || 'Modèle'} · semaine` : USAGE_LABELS[l.kind] || l.kind,
      percent: Math.max(0, Math.min(100, Number(l.percent) || 0)),
      resetsAt: l.resets_at ? Date.parse(l.resets_at) : null,
      severity: l.severity || 'normal',
      active: !!l.is_active,
    }));
    // Anciens champs si `limits` est absent
    if (!limits.length) {
      for (const [k, kind] of [['five_hour', 'session'], ['seven_day', 'weekly_all']]) {
        if (j[k]) limits.push({ kind, label: USAGE_LABELS[kind], percent: Math.round(Number(j[k].utilization) || 0), resetsAt: j[k].resets_at ? Date.parse(j[k].resets_at) : null, severity: 'normal', active: false });
      }
    }
    const extra = j.extra_usage && j.extra_usage.is_enabled ? { percent: Number(j.extra_usage.utilization) || 0, used: j.extra_usage.used_credits, limit: j.extra_usage.monthly_limit, currency: j.extra_usage.currency } : null;
    usageCache = { at: Date.now(), error: null, data: { plan: creds.subscriptionType || null, tier: creds.rateLimitTier || null, limits, extra } };
  } catch (e) {
    // 429 : l'API limite les appels ; on garde la dernière valeur et on n'insiste pas avant 5 min
    const limited = /HTTP 429/.test(e.message);
    usageCache = { at: Date.now() + (limited ? 4 * USAGE_TTL : 0), data: usageCache.data, error: limited ? 'API usage saturée (429), nouvel essai dans 5 min' : e.name === 'TimeoutError' ? 'API usage injoignable' : e.message };
  }
  usageCaches.set(account.key, usageCache);
  return usageCache;
}

app.get('/api/usage', wrap(async (req, res) => {
  const u = await fetchUsage(getAccount(req.query.account || 'default'));
  res.json({ now: Date.now(), at: u.at, stale: !!(u.error && u.data), error: u.error, ...(u.data || { plan: null, limits: [], extra: null }) });
}));

// ---------- comptes : API ----------
// Tous les comptes avec identité, usage et nombre de projets/agents qui s'en servent
app.get('/api/accounts', wrap(async (req, res) => {
  if (req.query.refresh === '1') usageCaches.clear();
  const [live, projects] = await Promise.all([listSessions(), discoverProjects()]);
  const out = await Promise.all(config.accounts.map(async (a) => {
    const [id, u] = await Promise.all([accountIdentity(a), fetchUsage(a)]);
    const usage = u.data || { plan: null, limits: [], extra: null };
    return {
      key: a.key, label: a.label, isDefault: a.key === 'default', ...id,
      plan: usage.plan || id.plan, tier: usage.tier || id.tier,
      usage: { limits: usage.limits, extra: usage.extra, error: u.error, stale: !!(u.error && u.data), at: u.at },
      projects: a.key === 'default' ? projects.filter((p) => !config.projectAccounts[p.path]).length : projects.filter((p) => config.projectAccounts[p.path] === a.key).length,
      agents: Object.entries(slotsState).filter(([n, r]) => live[n] && !isCodexRec(r) && ((r.account || 'default') === a.key)).length,
      loginOpen: !!live[loginSession(a.key)],
    };
  }));
  const codexAccounts = await Promise.all(config.codexAccounts.map((a) => codexAccountInfo(a, live, req.query.refresh === '1')));
  res.json({ now: Date.now(), accounts: out, projectAccounts: config.projectAccounts, codexAccounts, projectCodexAccounts: config.projectCodexAccounts });
}));

app.post('/api/accounts', wrap(async (req, res) => {
  const a = await createAccount(req.body && req.body.label);
  res.json(a);
}));

app.patch('/api/accounts/:key', wrap(async (req, res) => {
  const a = config.accounts.find((x) => x.key === req.params.key);
  if (!a) return res.status(404).json({ error: 'compte inconnu' });
  const label = String((req.body && req.body.label) || '').trim();
  if (label) a.label = label;
  saveConfig();
  res.json(a);
}));

app.delete('/api/accounts/:key', wrap(async (req, res) => {
  await removeAccount(req.params.key);
  usageCaches.delete(req.params.key);
  res.json({ ok: true });
}));

// Connexion : une session tmux dédiée lance `claude auth login` dans l'environnement du compte ; le navigateur s'y
// attache (ws/term?login=<clé>) pour afficher l'URL OAuth et saisir le code. Elle se ferme toute seule à la fin.
app.post('/api/accounts/:key/login', wrap(async (req, res) => {
  const a = config.accounts.find((x) => x.key === req.params.key);
  if (!a) return res.status(404).json({ error: 'compte inconnu' });
  const name = loginSession(a.key);
  if (!(await hasSession(name))) {
    const cols = Math.max(40, Math.min(300, Number(req.body && req.body.cols) || 100));
    const rows = Math.max(10, Math.min(100, Number(req.body && req.body.rows) || 30));
    const script = 'claude auth logout >/dev/null 2>&1; claude auth login; s=$?; echo; if [ $s = 0 ]; then claude auth status --text; echo; echo "✔ Connecté — fermeture dans 4 s"; else echo "✖ Connexion échouée ($s)"; fi; sleep 4';
    await tmux('new-session', '-d', '-s', name, '-c', HOME, '-x', String(cols), '-y', String(rows), ...accountEnv(a), 'bash', '-lc', script);
  }
  usageCaches.delete(a.key);
  res.json({ ok: true, session: name });
}));

// Annule une connexion en cours (fenêtre fermée, code jamais saisi…) : tue la session tmux de login
app.delete('/api/accounts/:key/login', wrap(async (req, res) => {
  const key = req.params.key;
  if (key !== 'gh' && !config.accounts.some((a) => a.key === key)) return res.status(404).json({ error: 'compte inconnu' });
  try { await tmux('kill-session', '-t', '=' + loginSession(key)); } catch {}
  usageCaches.delete(key);
  res.json({ ok: true });
}));

// ---------- comptes Codex ----------
// Même principe que les comptes Claude : « default » = ~/.codex, les autres = un CODEX_HOME sous ~/.codex-accounts.
// Connexion : `codex login --device-auth` dans une session tmux dédiée (lien + code à usage unique à saisir sur
// auth.openai.com). Usage : codex.usage() (app-server, sinon dernier relevé d'une conversation). Jamais de bascule auto.
const codexLoginSession = (key) => `adlogin_cx_${key}`;
// Boutons de lancement : la commande « codex » est ajoutée après Claude/Reprendre (les config.json existantes ne l'ont pas)
function commandList() {
  const list = config.commands.filter((c) => c.key !== 'codex').map(({ key, label }) => ({ key, label }));
  const at = list.findIndex((c) => c.key === 'shell');
  list.splice(at < 0 ? list.length : at, 0, { key: 'codex', label: 'Codex' });
  return list;
}
async function codexAccountInfo(a, live, refresh) {
  const [id, u] = await Promise.all([codex.identity(a), codex.usage(a, refresh)]);
  const d = u.data || {};
  return {
    key: a.key, label: a.label, isDefault: a.key === 'default', ...id, plan: id.plan || d.plan || null,
    usage: { limits: d.limits || [], error: u.error, stale: !!(u.error && u.data), at: d.measuredAt || null, source: d.source || null },
    projects: (await discoverProjects()).filter((p) => (config.projectCodexAccounts[p.path] || 'default') === a.key).length,
    agents: Object.entries(slotsState).filter(([n, r]) => live[n] && isCodexRec(r) && (r.account || 'default') === a.key).length,
    loginOpen: !!live[codexLoginSession(a.key)],
  };
}
app.post('/api/codex-accounts', wrap(async (req, res) => {
  const base = String((req.body && req.body.label) || '').trim();
  if (!base) return res.status(400).json({ error: 'nom du compte manquant' });
  let key = base.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'compte';
  if (key === 'default' || config.codexAccounts.some((a) => a.key === key)) key += '-' + crypto.randomBytes(2).toString('hex');
  const a = { key, label: base };
  codex.linkShared(a);
  config.codexAccounts.push(a);
  saveConfig();
  res.json(a);
}));
app.patch('/api/codex-accounts/:key', wrap(async (req, res) => {
  const a = config.codexAccounts.find((x) => x.key === req.params.key);
  if (!a) return res.status(404).json({ error: 'compte inconnu' });
  const label = String((req.body && req.body.label) || '').trim();
  if (label) { a.label = label; saveConfig(); }
  res.json(a);
}));
app.delete('/api/codex-accounts/:key', wrap(async (req, res) => {
  const key = req.params.key;
  const a = config.codexAccounts.find((x) => x.key === key);
  if (!a || key === 'default') return res.status(400).json({ error: 'compte introuvable ou non supprimable' });
  const live = await listSessions();
  if (Object.entries(slotsState).some(([n, r]) => isCodexRec(r) && r.account === key && live[n])) return res.status(409).json({ error: 'des agents Codex tournent encore avec ce compte' });
  try { await tmux('kill-session', '-t', '=' + codexLoginSession(key)); } catch {}
  await codex.removeHome(a);
  config.codexAccounts = config.codexAccounts.filter((x) => x.key !== key);
  for (const [p, k] of Object.entries(config.projectCodexAccounts)) if (k === key) delete config.projectCodexAccounts[p];
  saveConfig();
  codex.forgetUsage(key);
  res.json({ ok: true });
}));
app.post('/api/codex-accounts/:key/login', wrap(async (req, res) => {
  const a = config.codexAccounts.find((x) => x.key === req.params.key);
  if (!a) return res.status(404).json({ error: 'compte inconnu' });
  if (!(await codex.detect()).installed) return res.status(400).json({ error: 'Codex CLI introuvable sur le serveur' });
  const name = codexLoginSession(a.key);
  if (!(await hasSession(name))) {
    const cols = Math.max(40, Math.min(300, Number(req.body && req.body.cols) || 100));
    const rows = Math.max(10, Math.min(100, Number(req.body && req.body.rows) || 30));
    codex.linkShared(a);
    await tmux('new-session', '-d', '-s', name, '-c', HOME, '-x', String(cols), '-y', String(rows), ...codex.envOf(a), 'bash', '-lc', codex.loginScript());
  }
  codex.forgetUsage(a.key);
  res.json({ ok: true, session: name });
}));
app.delete('/api/codex-accounts/:key/login', wrap(async (req, res) => {
  const key = req.params.key;
  if (!config.codexAccounts.some((a) => a.key === key)) return res.status(404).json({ error: 'compte inconnu' });
  try { await tmux('kill-session', '-t', '=' + codexLoginSession(key)); } catch {}
  codex.forgetUsage(key);
  res.json({ ok: true });
}));
// Lien et code d'une connexion en cours, lus sur l'écran de sa session tmux (-J recolle les lignes coupées par la largeur
// du terminal) : la fenêtre de connexion les affiche avec un bouton Copier, car copier dans le terminal xterm ne marche pas
// partout (certaines applis de bureau). login = clé d'un compte Claude, « cx:<clé> » (Codex) ou « gh ».
app.get('/api/login-info', wrap(async (req, res) => {
  const login = String(req.query.login || '');
  const cx = login.startsWith('cx:'), key = cx ? login.slice(3) : login;
  if (cx ? !config.codexAccounts.some((a) => a.key === key) : key !== 'gh' && !config.accounts.some((a) => a.key === key)) return res.status(404).json({ error: 'compte inconnu' });
  const name = cx ? codexLoginSession(key) : loginSession(key);
  let screen = '';
  try { screen = await tmux('capture-pane', '-p', '-J', '-S', '-300', '-t', '=' + name + ':'); } catch { return res.json({ running: false, url: null, code: null }); }
  screen = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const urls = [...screen.matchAll(/https?:\/\/[^\s"'<>]+/g)].map((m) => m[0].replace(/[.,;)\]]+$/, ''));
  // Le lien utile : celui de connexion (OAuth Claude, page device de Codex ou GitHub), sinon le dernier affiché
  const url = urls.find((u) => /oauth|authorize|\/device|login/i.test(u)) || urls[urls.length - 1] || null;
  // Code à usage unique affiché (Codex, GitHub) : XXXX-XXXX ; Claude n'en affiche pas (on colle celui du navigateur)
  const codes = [...screen.matchAll(/\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/g)].map((m) => m[1]);
  res.json({ running: true, url, code: codes.length ? codes[codes.length - 1] : null });
}));

// Compte Codex par défaut des nouveaux agents Codex d'un projet
app.post('/api/projects/:id/codex-account', withProject(async (req, res, p) => {
  const key = req.body && req.body.account;
  if (!config.codexAccounts.some((a) => a.key === key)) return res.status(400).json({ error: 'compte inconnu' });
  if (key === 'default') delete config.projectCodexAccounts[p.path]; else config.projectCodexAccounts[p.path] = key;
  saveConfig();
  res.json({ ok: true, account: key });
}));

// ---------- dépôts : GitHub (via gh) et URL git ----------
// Setup « tout simple » : connecte GitHub une fois (gh auth login, dans une fenêtre terminal), puis clone tes
// dépôts dans le dossier des projets d'un clic. gh garde le token et sert d'assistant d'identifiants à git.
function cloneRoot() {
  const pref = config.roots.find((r) => r !== HOME && fs.existsSync(r)) || config.roots.find((r) => r !== HOME) || path.join(HOME, 'projects');
  return pref;
}
let ghCache = { at: 0, data: null };
async function ghStatus() {
  const out = { installed: false, loggedIn: false, user: null, host: 'github.com' };
  try { await run('gh', ['--version']); out.installed = true; } catch { return out; }
  try {
    const j = JSON.parse(await run('gh', ['api', 'user', '--jq', '{login: .login, name: .name}'], { timeout: 8000 }));
    out.loggedIn = true; out.user = j.login;
  } catch {}
  return out;
}
app.get('/api/repos/status', wrap(async (req, res) => res.json({ ...(await ghStatus()), cloneRoot: cloneRoot(), loginOpen: !!(await listSessions())[loginSession('gh')] })));

app.get('/api/repos', wrap(async (req, res) => {
  if (req.query.refresh !== '1' && Date.now() - ghCache.at < 120000 && ghCache.data) return res.json(ghCache.data);
  // Tout ce à quoi le compte a accès : ses dépôts, ceux de ses organisations, et ceux où il est invité comme
  // collaborateur (que `gh repo list` ne montre pas). Une ligne JSON par dépôt, toutes pages confondues.
  let repos = [];
  try {
    const jq = '.[] | {nameWithOwner: .full_name, description, updatedAt: (.pushed_at // .updated_at), isPrivate: .private, url: .html_url, isFork: .fork, isArchived: .archived}';
    const out = await run('gh', ['api', '--paginate', 'user/repos?affiliation=owner,collaborator,organization_member&per_page=100&sort=pushed', '--jq', jq], { timeout: 60000 });
    repos = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return res.status(502).json({ error: 'gh : ' + ((e.stderr || e.message || '').trim().split('\n')[0]) }); }
  const root = cloneRoot();
  const existing = new Set((await discoverProjects()).map((p) => path.basename(p.path).toLowerCase()));
  const data = repos.filter((r) => !r.isArchived).map((r) => ({
    name: r.nameWithOwner, description: r.description || '', updatedAt: Date.parse(r.updatedAt) || 0, private: !!r.isPrivate, fork: !!r.isFork, url: r.url,
    cloned: existing.has(r.nameWithOwner.split('/')[1].toLowerCase()) || fs.existsSync(path.join(root, r.nameWithOwner.split('/')[1])),
  })).sort((a, b) => b.updatedAt - a.updatedAt);
  ghCache = { at: Date.now(), data };
  res.json(data);
}));

// Invitations en attente : un dépôt où le compte est invité n'apparaît dans /api/repos qu'une fois l'invitation
// acceptée. On les liste pour les accepter d'ici, sans passer par github.com.
const ghErr = (e) => (e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'échec';
app.get('/api/repos/invitations', wrap(async (req, res) => {
  let rows = [];
  try {
    const jq = '.[] | {id, name: .repository.full_name, description: .repository.description, private: .repository.private, inviter: .inviter.login, permissions, createdAt: .created_at, expired}';
    const out = await run('gh', ['api', '--paginate', 'user/repository_invitations?per_page=100', '--jq', jq], { timeout: 30000 });
    rows = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) { return res.status(502).json({ error: 'gh : ' + ghErr(e) }); }
  res.json(rows.map((r) => ({
    id: r.id, name: r.name, description: r.description || '', private: !!r.private, inviter: r.inviter || '',
    permissions: r.permissions || '', createdAt: Date.parse(r.createdAt) || 0, expired: !!r.expired,
  })));
}));
app.post('/api/repos/invitations/:id/accept', wrap(async (req, res) => {
  const id = String(req.params.id);
  if (!/^\d{1,20}$/.test(id)) return res.status(400).json({ error: 'invitation invalide' });
  try { await run('gh', ['api', '-X', 'PATCH', 'user/repository_invitations/' + id], { timeout: 30000 }); }
  catch (e) { return res.status(502).json({ error: 'invitation : ' + ghErr(e) }); }
  ghCache.at = 0; // le dépôt rejoint la liste dès le prochain chargement
  res.json({ ok: true });
}));

// Bouton « Inviter » d'un projet : ajoute ton acolyte comme collaborateur GitHub du dépôt (remote origin) en un clic.
// L'acolyte = config.invitee, sinon le collaborateur direct le plus fréquent sur tes propres dépôts. Le pseudo n'est
// jamais pris dans la requête : une page tierce ne peut pas faire inviter quelqu'un d'autre.
const GH_LOGIN = /^[a-zA-Z\d](?:[a-zA-Z\d-]{0,38})$/;
let inviteeCache = { at: 0, login: null };
async function defaultInvitee() {
  const fixed = String(config.invitee || '').trim().replace(/^@/, '');
  if (fixed) return GH_LOGIN.test(fixed) ? fixed : null;
  if (Date.now() - inviteeCache.at < 3600000) return inviteeCache.login;
  let login = null, ttl = 3600000;
  try {
    const query = 'query { viewer { login repositories(first: 100, ownerAffiliations: OWNER, orderBy: {field: PUSHED_AT, direction: DESC}) { nodes { collaborators(affiliation: DIRECT, first: 30) { nodes { login } } } } } }';
    const jq = '.data.viewer as $v | [$v.repositories.nodes[] | (.collaborators.nodes // [])[] | .login | select(. != $v.login)] | group_by(.) | sort_by(-length) | (.[0][0] // "")';
    const out = (await run('gh', ['api', 'graphql', '-f', 'query=' + query, '--jq', jq], { timeout: 30000 })).trim();
    login = GH_LOGIN.test(out) ? out : null;
  } catch { ttl = 60000; } // gh absent ou non connecté : on réessaie dans une minute
  inviteeCache = { at: Date.now() - 3600000 + ttl, login };
  return login;
}
async function githubRepoOf(dir) {
  // origin si c'est un dépôt GitHub, sinon le premier remote GitHub (certains projets nomment leur remote autrement)
  try {
    let first = null;
    for (const line of (await run('git', ['-C', dir, 'remote', '-v'], { timeout: 5000 })).split('\n')) {
      const [name, url] = line.split(/\s+/);
      const m = url && url.match(/github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
      if (!m) continue;
      if (name === 'origin') return m[1] + '/' + m[2];
      first = first || m[1] + '/' + m[2];
    }
    return first;
  } catch { return null; }
}
// state : none (pas de dépôt GitHub ou pas d'acolyte) · invitable · pending (invitation envoyée) · member (a déjà
// accès) · noadmin (le compte gh n'a pas les droits d'inviter sur ce dépôt)
const inviteCache = new Map(); // chemin du projet -> { at, data }
async function inviteState(dir, fresh) {
  const c = inviteCache.get(dir);
  if (!fresh && c && Date.now() - c.at < 60000) return c.data;
  const data = { invitee: null, repo: await githubRepoOf(dir), state: 'none' };
  if (data.repo) data.invitee = await defaultInvitee();
  if (data.repo && data.invitee) {
    const [member, pending] = await Promise.all([
      run('gh', ['api', '--silent', `repos/${data.repo}/collaborators/${data.invitee}`], { timeout: 20000 }).then(() => true, () => false),
      run('gh', ['api', '--paginate', `repos/${data.repo}/invitations?per_page=100`, '--jq', '.[] | .invitee.login // empty'], { timeout: 20000 }).then((o) => o.split('\n').filter(Boolean), () => null),
    ]);
    data.state = member ? 'member' : !pending ? 'noadmin' : pending.some((l) => l.toLowerCase() === data.invitee.toLowerCase()) ? 'pending' : 'invitable';
  }
  inviteCache.set(dir, { at: Date.now(), data });
  return data;
}
app.get('/api/projects/:id/invite', withProject(async (req, res, p) => res.json(await inviteState(p.path))));
app.post('/api/projects/:id/invite', withProject(async (req, res, p) => {
  const st = await inviteState(p.path, true);
  if (st.state === 'member' || st.state === 'pending') return res.json(st);
  if (st.state !== 'invitable') return res.status(409).json({ error: st.state === 'noadmin' ? `il faut être admin de ${st.repo} pour inviter` : 'ce projet n\'a pas de dépôt GitHub' });
  // sans paramètre « permission » : accès en écriture, le défaut de GitHub (le seul possible sur un dépôt personnel)
  try { await run('gh', ['api', '--silent', '-X', 'PUT', `repos/${st.repo}/collaborators/${st.invitee}`], { timeout: 30000 }); }
  catch (e) { return res.status(502).json({ error: 'invitation : ' + ghErr(e) }); }
  res.json(await inviteState(p.path, true));
}));

const cloning = new Set();
app.post('/api/repos/clone', wrap(async (req, res) => {
  let src = String((req.body && (req.body.repo || req.body.url)) || '').trim();
  if (!src) return res.status(400).json({ error: 'dépôt manquant' });
  const isName = /^[\w.-]+\/[\w.-]+$/.test(src);
  if (!isName && !/^(https?:\/\/|git@|ssh:\/\/)[^\s]+$/.test(src)) return res.status(400).json({ error: 'dépôt ou URL git invalide' });
  const base = (isName ? src.split('/')[1] : src.replace(/\/+$/, '').split(/[\/:]/).pop()).replace(/\.git$/, '');
  if (!/^[\w.-]+$/.test(base) || base.startsWith('.')) return res.status(400).json({ error: 'nom de dossier invalide' });
  const root = cloneRoot();
  const dest = path.join(root, base);
  if (fs.existsSync(dest)) return res.status(409).json({ error: `le dossier ${dest} existe déjà` });
  if (cloning.has(dest)) return res.status(409).json({ error: 'clonage déjà en cours' });
  cloning.add(dest);
  try {
    await fsp.mkdir(root, { recursive: true });
    if (isName) await run('gh', ['repo', 'clone', src, dest], { timeout: 600000 });
    else await run('git', ['clone', src, dest], { timeout: 600000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  } catch (e) {
    await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
    return res.status(502).json({ error: 'clone : ' + ((e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'échec') });
  } finally { cloning.delete(dest); }
  if (!config.roots.includes(root) && !config.extra.includes(dest)) { config.extra.push(dest); saveConfig(); }
  ghCache.at = 0;
  await discoverProjects(true);
  res.json({ id: projId(dest), path: dest, name: base });
}));

// Nouveau dépôt : dossier vide dans le dossier des projets, git init + premier commit, et (optionnel) création du
// dépôt GitHub via gh avec push. Si GitHub échoue, le projet local est quand même créé (avertissement renvoyé).
app.post('/api/repos/new', wrap(async (req, res) => {
  const name = String((req.body && req.body.name) || '').trim();
  const github = ['private', 'public'].includes(req.body && req.body.github) ? req.body.github : null;
  const description = String((req.body && req.body.description) || '').trim().slice(0, 350);
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.') || name.endsWith('.git')) return res.status(400).json({ error: 'nom de dépôt invalide (lettres, chiffres, - _ .)' });
  const root = cloneRoot();
  const dest = path.join(root, name);
  if (fs.existsSync(dest)) return res.status(409).json({ error: `le dossier ${dest} existe déjà` });
  if (cloning.has(dest)) return res.status(409).json({ error: 'création déjà en cours' });
  cloning.add(dest);
  let warning = null;
  try {
    await fsp.mkdir(dest, { recursive: true });
    await fsp.writeFile(path.join(dest, 'README.md'), `# ${name}\n${description ? '\n' + description + '\n' : ''}`);
    await fsp.writeFile(path.join(dest, '.gitignore'), 'node_modules/\n.env\n*.log\n.DS_Store\n');
    // identité git de secours si l'utilisateur n'en a pas configuré, sinon le commit échoue
    const ident = [];
    try { await run('git', ['config', '--get', 'user.email']); } catch { ident.push('-c', 'user.name=AgentDeck', '-c', 'user.email=agentdeck@' + os.hostname()); }
    const g = (...a) => run('git', [...ident, '-C', dest, ...a], { timeout: 30000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    await g('init', '-q', '-b', 'main');
    await g('add', '-A');
    await g('commit', '-q', '-m', 'Initial commit');
    if (github) {
      try {
        const args = ['repo', 'create', name, '--' + github, '--source', dest, '--remote', 'origin', '--push'];
        if (description) args.push('--description', description);
        await run('gh', args, { timeout: 120000 });
      } catch (e) { warning = 'GitHub : ' + ((e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'création du dépôt distant échouée'); }
    }
  } catch (e) {
    await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
    return res.status(502).json({ error: 'nouveau dépôt : ' + ((e.stderr || e.message || '').trim().split('\n').filter(Boolean).pop() || 'échec') });
  } finally { cloning.delete(dest); }
  if (!config.roots.includes(root) && !config.extra.includes(dest)) { config.extra.push(dest); saveConfig(); }
  ghCache.at = 0;
  await discoverProjects(true);
  res.json({ id: projId(dest), path: dest, name, warning });
}));

// Connexion GitHub : fenêtre terminal sur `gh auth login` (code à saisir sur github.com), puis git utilise gh pour s'identifier
app.post('/api/repos/login', wrap(async (req, res) => {
  const name = loginSession('gh');
  if (!(await hasSession(name))) {
    const cols = Math.max(40, Math.min(300, Number(req.body && req.body.cols) || 100));
    const rows = Math.max(10, Math.min(100, Number(req.body && req.body.rows) || 30));
    const script = 'gh auth login --hostname github.com --git-protocol https --web; s=$?; echo; if [ $s = 0 ]; then gh auth setup-git; gh auth status; echo; echo "✔ GitHub connecté — fermeture dans 4 s"; else echo "✖ Connexion échouée ($s)"; fi; sleep 4';
    await tmux('new-session', '-d', '-s', name, '-c', HOME, '-x', String(cols), '-y', String(rows), 'bash', '-lc', script);
  }
  res.json({ ok: true, session: name });
}));

// ---------- contrôle vocal ----------
// Synthèse vocale : texte → audio mp3 via OpenAI TTS, avec consigne de style (« Jarvis »). Le navigateur le joue
// à la place de la voix système. Petit cache mémoire : les mêmes phrases reviennent souvent.
const TTS_URL = 'https://api.openai.com/v1/audio/speech';
const ttsCache = new Map();
app.post('/api/voice/speak', wrap(async (req, res) => {
  const key = secret('OPENAI_API_KEY');
  if (!key) return res.status(503).json({ error: 'synthèse non configurée : OPENAI_API_KEY manquante' });
  const text = String((req.body && req.body.text) || '').replace(/\s+/g, ' ').trim().slice(0, 600);
  if (!text) return res.status(400).json({ error: 'texte vide' });
  const tts = (config.voice && config.voice.tts) || {};
  const ck = crypto.createHash('sha1').update([tts.model, tts.voice, tts.instructions, text].join('\u0000')).digest('hex');
  let audio = ttsCache.get(ck);
  if (!audio) {
    let r;
    try {
      r = await fetch(TTS_URL, {
        method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ model: tts.model || 'gpt-4o-mini-tts', voice: tts.voice || 'ash', input: text, instructions: tts.instructions || undefined, response_format: 'mp3', speed: tts.speed || 1 }),
      });
    } catch (e) { return res.status(502).json({ error: e.name === 'TimeoutError' ? 'synthèse : délai dépassé' : 'synthèse injoignable' }); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); return res.status(502).json({ error: 'synthèse : ' + ((j.error && j.error.message) || ('HTTP ' + r.status)).slice(0, 200) }); }
    audio = Buffer.from(await r.arrayBuffer());
    ttsCache.set(ck, audio);
    if (ttsCache.size > 200) ttsCache.delete(ttsCache.keys().next().value);
  }
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.end(audio);
}));

// Secrets hors git : data/secrets.env (KEY=valeur par ligne), prioritaire sur l'environnement du service
const SECRETS_FILE = path.join(DATA, 'secrets.env');
function secret(name) {
  try {
    for (const line of fs.readFileSync(SECRETS_FILE, 'utf8').split('\n')) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && m[1] === name) return m[2].replace(/^["']|["']$/g, '');
    }
  } catch {}
  return process.env[name] || '';
}

// Transcription : le navigateur enregistre (webm/opus ou mp4) et envoie l'audio brut ; on le passe à
// gpt-4o-transcribe avec la langue et un prompt de vocabulaire (noms des projets) pour qu'ils soient bien reconnus.
const STT_URL = 'https://api.openai.com/v1/audio/transcriptions';
const STT_EXT = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'mp4', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac', 'audio/aac': 'aac' };
app.post('/api/voice/transcribe', express.raw({ type: () => true, limit: '25mb' }), wrap(async (req, res) => {
  const key = secret('OPENAI_API_KEY');
  if (!key) return res.status(503).json({ error: 'transcription non configurée : OPENAI_API_KEY manquante dans data/secrets.env' });
  const mime = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = STT_EXT[mime];
  if (!ext || !Buffer.isBuffer(req.body) || req.body.length < 1000) return res.status(400).json({ error: 'audio attendu (webm, ogg, mp4, wav…)' });
  const lang = ((config.voice && config.voice.lang) || 'fr-FR').split('-')[0];
  const names = (await discoverProjects()).filter((p) => !p.parked).slice(0, 60).map((p) => p.name).join(', ');
  const form = new FormData();
  form.append('file', new Blob([req.body], { type: mime }), 'voice.' + ext);
  form.append('model', (config.voice && config.voice.stt && config.voice.stt.model) || 'gpt-4o-transcribe');
  form.append('language', lang);
  form.append('response_format', 'json');
  form.append('prompt', `Commande vocale pour Agent Deck, qui pilote des agents Claude Code numérotés de 1 à 4 par projet. Noms des projets : ${names}.`);
  let r;
  try { r = await fetch(STT_URL, { method: 'POST', headers: { authorization: 'Bearer ' + key }, body: form, signal: AbortSignal.timeout(45000) }); }
  catch (e) { return res.status(502).json({ error: e.name === 'TimeoutError' ? 'transcription : délai dépassé' : 'transcription injoignable' }); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return res.status(502).json({ error: 'transcription : ' + ((j.error && j.error.message) || ('HTTP ' + r.status)).slice(0, 200) });
  res.json({ text: String(j.text || '').trim() });
}));

// Une seule entrée (voix ou texte). Un Claude headless (claude -p, abonnement, pas d'outils) reçoit l'état des
// projets et agents et décide : envoyer l'instruction à un agent qui tourne, en démarrer un, ou juste répondre.
const VOICE_SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['send', 'start', 'reply'] },
    projectId: { type: 'string' },
    slot: { type: 'integer' },
    instruction: { type: 'string' },
    reply: { type: 'string' },
  },
  required: ['action', 'reply'],
});
const VOICE_SYSTEM = `Tu es le dispatcher vocal d'Agent Deck, un cockpit qui pilote plusieurs agents Claude Code (jusqu'à 4 par projet, numérotés 1 à 4) sur un serveur.
L'utilisateur parle à voix haute ; sa phrase a été transcrite, elle peut contenir des erreurs de reconnaissance (noms de projets approximatifs, homophones). Devine le projet visé par ressemblance.
Tu reçois l'état des projets et des agents (état + dernières lignes de terminal). Décide :
- "send" : transmettre l'instruction à un agent qui tourne déjà (projectId + slot 0-3). Préfère l'agent dont le terminal montre qu'il travaille sur le sujet, sinon un agent qui attend. Un agent en attente d'autorisation ("perm") attend une réponse comme "oui"/"y" : si l'utilisateur dit d'accepter, envoie "y".
- "start" : démarrer un nouvel agent dans un projet (projectId) avec l'instruction, si aucun agent de ce projet ne convient ou si l'utilisateur le demande.
  Pour une demande générale qui ne concerne aucun projet (question, recherche, calcul…), utilise le projet "Agent libre".
- "reply" : si la demande est une question sur l'état (qui travaille sur quoi, qui attend) ou si tu ne peux pas déterminer la cible : réponds ou demande une précision, sans rien envoyer.
"instruction" : la consigne reformulée proprement pour l'agent (impérative, claire, en français ou dans la langue de l'utilisateur), pas la transcription brute. Jamais de retour à la ligne.
"reply" : lue à voix haute, c'est une conversation à l'oral, pas un rapport : une ou deux phrases naturelles, comme tu le dirais à quelqu'un à côté de toi. Ton calme et direct, façon Jarvis, un peu d'esprit bienvenu. Pour "send"/"start" : dis à qui c'est parti et en quoi ça consiste en quelques mots, sans réciter la consigne (ex. "C'est parti pour l'agent 2 de cabal, il s'occupe des tests."). Pour une question d'état : réponds en groupant, l'essentiel seulement (ex. "Trois agents t'attendent : le 1 de coldforge et les 2 et 4 de mod ; les autres bossent encore."). Jamais de liste, jamais de paragraphe, pas de markdown.`;

const shq = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
async function paneTail(name, lines = 12) {
  try {
    const out = await tmux('capture-pane', '-p', '-J', '-t', '=' + name + ':', '-S', String(-lines));
    return out.split('\n').map((l) => l.replace(/\s+$/, '')).filter(Boolean).slice(-lines).join('\n').slice(-700);
  } catch { return ''; }
}
async function voiceContext(currentId) {
  const [projects, live] = await Promise.all([discoverProjects(), listSessions()]);
  const now = Date.now();
  const lines = [];
  const withAgents = [], others = [];
  for (const p of projects) {
    (slotNames(p).some((n) => live[n]) ? withAgents : others).push(p);
  }
  lines.push(`Projet affiché à l'écran : ${currentId || 'aucun'}`);
  lines.push('', '## Projets avec agents en cours');
  for (const p of withAgents) {
    lines.push(`### ${p.name} (projectId=${p.id}, ${p.path})`);
    for (let i = 0; i < slotsOf(p.path); i++) {
      const n = sessionName(p.id, i);
      if (!live[n]) { lines.push(`- agent ${i + 1} (slot ${i}) : libre`); continue; }
      const s = live[n];
      const att = await readAttention(n);
      const state = now - s.activity < 3500 ? 'busy (travaille)' : att ? (att.kind === 'permission' ? 'perm (attend une autorisation / réponse)' : att.kind === 'question' ? `ask (pose une question : ${(att.message || '').slice(0, 200)})` : 'done (a fini, attend une consigne)') : 'idle';
      const tail = await paneTail(n);
      const rec = slotsState[n], task = rec ? await taskOf(rec.project, currentSessionId(n, rec)) : null;
      lines.push(`- agent ${i + 1} (slot ${i}) : ${state}${s.command && s.command !== 'claude' ? ` [${s.command}]` : ''}${task ? ` — consigne : ${task.text.slice(0, 160)}` : ''}`);
      if (tail) lines.push('  terminal :', ...tail.split('\n').map((l) => '    ' + l));
    }
  }
  lines.push('', '## Autres projets (aucun agent lancé, action "start" possible)');
  for (const p of others.filter((p) => !p.parked).slice(0, 40)) lines.push(`- ${p.name} (projectId=${p.id})`);
  return lines.join('\n');
}

async function runDispatcher(text, currentId) {
  const context = await voiceContext(currentId);
  const prompt = `${context}\n\n## Demande de l'utilisateur (transcription vocale)\n${text}`;
  const env = { ...process.env };
  delete env.AGENTDECK_SESSION; delete env.CLAUDE_CONFIG_DIR;
  const args = ['-p', '--no-session-persistence', '--output-format', 'json', '--json-schema', VOICE_SCHEMA, '--model', (config.voice && config.voice.model) || 'sonnet',
    '--tools', '', '--max-turns', '1', '--system-prompt', VOICE_SYSTEM, prompt];
  const raw = await run('claude', args, { cwd: HOME, env, timeout: 90000 });
  let j; try { j = JSON.parse(raw); } catch { throw new Error('dispatcher : réponse illisible'); }
  if (j.is_error) throw new Error('dispatcher : ' + String(j.result || 'erreur').slice(0, 200));
  let d = j.structured_output;
  if (!d) { try { d = JSON.parse(String(j.result).replace(/^```(?:json)?|```$/g, '').trim()); } catch { throw new Error('dispatcher : pas de JSON'); } }
  return d;
}

app.post('/api/voice/dispatch', wrap(async (req, res) => {
  const text = String((req.body && req.body.text) || '').trim().slice(0, 2000);
  if (!text) return res.status(400).json({ error: 'rien entendu' });
  const d = await runDispatcher(text, req.body.current);
  const out = { action: d.action, reply: String(d.reply || '').trim(), instruction: d.instruction || null, projectId: d.projectId || null, slot: Number.isInteger(d.slot) ? d.slot : null };
  const p = d.projectId ? (await discoverProjects()).find((x) => x.id === d.projectId) : null;
  if ((d.action === 'send' || d.action === 'start') && !p) { out.action = 'reply'; out.reply = out.reply || 'Je ne trouve pas ce projet.'; return res.json(out); }
  const instruction = String(d.instruction || '').replace(/\s*\n+\s*/g, ' ').trim();
  if (d.action === 'send') {
    const name = sessionName(p.id, out.slot);
    if (!(out.slot >= 0 && out.slot < slotsOf(p.path)) || !(await hasSession(name))) { out.action = 'reply'; out.reply = `L'agent ${out.slot + 1} de ${p.name} ne tourne pas.`; return res.json(out); }
    if (!instruction) { out.action = 'reply'; return res.json(out); }
    await tmux('send-keys', '-t', '=' + name + ':', '-l', instruction);
    await new Promise((r) => setTimeout(r, 150)); // laisse le TUI absorber le texte avant Entrée
    await tmux('send-keys', '-t', '=' + name + ':', 'Enter');
    voiceTargets.set(name, Date.now());
    await clearAttention(name);
  } else if (d.action === 'start') {
    const live = await listSessions();
    const slot = Array.from({ length: slotsOf(p.path) }, (_, i) => i).find((i) => !live[sessionName(p.id, i)]);
    if (slot == null) { out.action = 'reply'; out.reply = `Les ${slotsOf(p.path)} agents de ${p.name} sont déjà pris.`; return res.json(out); }
    const name = sessionName(p.id, slot);
    const sid = crypto.randomUUID();
    const cmd = `${commandOf('claude')} --session-id ${sid}${instruction ? ' ' + shq(instruction) : ''}`;
    const account = projectAccount(p.path);
    await spawnSlot(name, p.path, cmd, req.body || {}, account);
    slotsState[name] = { project: p.path, slot, cmdKey: 'claude', sessionId: sid, account: account.key, stopped: false, startedAt: Date.now() };
    writeSessionFile(name, sid); saveSlots();
    if (autoState.suppressed.includes(p.path)) { autoState.suppressed = autoState.suppressed.filter((x) => x !== p.path); saveAuto(); }
    voiceTargets.set(name, Date.now());
    out.slot = slot; out.started = true;
  }
  if (p) { out.projectId = p.id; out.projectName = p.name; }
  res.json(out);
}));

// ---------- Main : routes de la commande bin/deck ----------
// État d'un emplacement, calculé comme la pastille du navigateur
const agentState = (s, att, now) => (!s ? 'off' : now - s.activity < 3500 ? 'busy' : att ? ({ permission: 'perm', question: 'ask' }[att.kind] || 'attn') : 'idle');
async function agentInfo(p, slot, live, now) {
  const name = sessionName(p.id, slot), s = live[name], rec = slotsState[name];
  const sid = rec && currentSessionId(name, rec);
  const att = s ? codexAttention(s, await readAttention(name)) : null;
  const task = s && sid ? await taskOf(rec.project, sid) : null;
  return {
    n: slot === MAIN_SLOT ? 'main' : slot + 1, slot, running: !!s, state: agentState(s, att, now),
    command: s ? s.command : null, agent: s ? agentKind(rec, s) : rec && rec.agent === 'codex' ? 'codex' : null, task: task ? task.text : null, since: s ? s.activity : null,
    attention: att ? { kind: att.kind, at: att.at, message: att.message || '' } : null,
    resumable: !s && !!sid && !(rec && rec.stopped), name: s ? team.nameOf(name) : null,
  };
}
app.get('/api/projects/:id/agents', withProject(async (req, res, p) => {
  const live = await listSessions(), now = Date.now();
  const agents = [];
  for (let i = 0; i < slotsOf(p.path); i++) agents.push(await agentInfo(p, i, live, now));
  res.json({ project: { id: p.id, name: p.name, path: p.path }, now, main: await agentInfo(p, MAIN_SLOT, live, now), agents });
}));

// Derniers échanges d'une conversation, lus dans le transcript : demandes reçues et réponses texte de l'agent
async function lastExchanges(project, sid, n) {
  if (codex.isCodexSid(sid)) { const cx = await codex.findRollout(sid, config.codexAccounts); return cx ? codex.exchanges(cx.file, n) : { items: [] }; }
  const fp = transcriptPath(project, sid);
  let text;
  try { text = (await readSlice(fp, true, 1024 * 1024)).text; } catch { return { items: [] }; }
  const items = [];
  const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '');
  for (const l of text.split('\n')) {
    if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
    let j; try { j = JSON.parse(l); } catch { continue; }
    if (j.isSidechain || j.isMeta || !j.message) continue;
    const t = textOf(j.message.content).trim();
    if (!t || (j.type === 'user' && (t.startsWith('<') || /^This session is being continued/.test(t)))) continue;
    const prev = items[items.length - 1];
    const role = j.type === 'user' ? 'demande' : 'agent';
    if (prev && prev.role === role && role === 'agent') { prev.text += '\n\n' + t; prev.at = j.timestamp; continue; }
    items.push({ role, at: j.timestamp, text: t });
  }
  return { items: items.slice(-n).map((x) => ({ ...x, text: x.text.length > 6000 ? '…' + x.text.slice(-6000) : x.text })) };
}
app.get('/api/projects/:id/slots/:slot/read', withProject(async (req, res, p) => {
  const slot = Number(req.params.slot);
  if (!validSlot(p, slot)) return res.status(400).json({ error: 'emplacement invalide' });
  const name = sessionName(p.id, slot);
  if (req.query.mode === 'screen') {
    if (!(await hasSession(name))) return res.status(409).json({ error: 'cet agent ne tourne pas' });
    const lines = Math.max(10, Math.min(2000, Number(req.query.lines) || 80));
    const out = await tmux('capture-pane', '-p', '-J', '-t', '=' + name + ':', '-S', String(-lines));
    return res.json({ screen: out.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n{3,}/g, '\n\n').trim() });
  }
  const rec = slotsState[name], sid = rec && currentSessionId(name, rec);
  if (!sid) return res.status(404).json({ error: 'aucune conversation dans cet emplacement' });
  res.json(await lastExchanges(rec.project, sid, Math.max(1, Math.min(40, Number(req.query.n) || 4))));
}));

// Écrire dans le terminal d'un agent comme l'utilisateur : une ligne est tapée, plusieurs lignes sont collées (collage
// « bracketed », que Claude Code garde en un seul message), puis Entrée. Préfixe [Main] pour que l'agent et
// l'utilisateur sachent d'où ça vient.
async function typeInto(name, text) {
  const t = '=' + name + ':';
  if (text.includes('\n')) {
    const b = 'deck_' + name;
    await tmux('set-buffer', '-b', b, '--', text);
    await tmux('paste-buffer', '-p', '-d', '-b', b, '-t', t);
  } else await tmux('send-keys', '-t', t, '-l', text);
  // laisse le TUI absorber le texte avant Entrée ; Codex ignore une Entrée qui suit de trop près une frappe rapide (anti-collage)
  const cx = isCodexRec(slotsState[name]);
  await new Promise((r) => setTimeout(r, cx ? 500 : 250));
  await tmux('send-keys', '-t', t, 'Enter');
  // Codex (0.177, vu en test le 2026-12-13) : juste après une reprise, la première Entrée est parfois avalée et le texte
  // reste dans la zone de saisie. On regarde la zone de saisie (entre les deux derniers traits horizontaux de l'écran)
  // et on rappuie sur Entrée tant que le début du message y est encore.
  if (!cx) return;
  const probe = text.split('\n')[0].trim().slice(0, 24);
  for (let i = 0; i < 3 && probe; i++) {
    await new Promise((r) => setTimeout(r, 900));
    let lines;
    try { lines = (await tmux('capture-pane', '-p', '-t', t)).split('\n'); } catch { return; }
    const rules = lines.map((l, k) => (/^\s*─{20,}\s*$/.test(l) ? k : -1)).filter((k) => k >= 0);
    if (rules.length < 2) return;
    const box = lines.slice(rules[rules.length - 2] + 1, rules[rules.length - 1]).join(' ');
    if (!box.includes(probe)) return;
    await tmux('send-keys', '-t', t, 'Enter');
  }
}
app.post('/api/projects/:id/slots/:slot/send', withProject(async (req, res, p) => {
  const slot = Number(req.params.slot);
  if (!(slot >= 0 && slot < slotsOf(p.path))) return res.status(400).json({ error: 'emplacement invalide' });
  const name = sessionName(p.id, slot);
  if (!(await hasSession(name))) return res.status(409).json({ error: `l'agent ${slot + 1} ne tourne pas` });
  const keys = req.body && req.body.keys;
  if (Array.isArray(keys) && keys.length) {
    if (!keys.every((k) => /^[\w-]{1,16}$/.test(String(k)))) return res.status(400).json({ error: 'touche invalide' });
    await tmux('send-keys', '-t', '=' + name + ':', ...keys.map(String));
  } else {
    const text = String((req.body && req.body.text) || '').replace(/\r/g, '').trim();
    if (!text) return res.status(400).json({ error: 'texte vide' });
    await typeInto(name, '[Main] ' + text);
  }
  await clearAttention(name);
  res.json({ ok: true });
}));

// Compte utilisé par défaut pour les agents d'un projet (les agents déjà lancés ne changent pas)
app.post('/api/projects/:id/account', withProject(async (req, res, p) => {
  const key = req.body && req.body.account;
  if (!config.accounts.some((a) => a.key === key)) return res.status(400).json({ error: 'compte inconnu' });
  if (key === 'default') delete config.projectAccounts[p.path]; else config.projectAccounts[p.path] = key;
  saveConfig();
  await discoverProjects(true);
  res.json({ ok: true, account: key });
}));

// Lancements d'un même projet un par un : deux `deck start` simultanés ne peuvent pas viser le même emplacement neuf
// (le second voit la session déjà créée et répond existing)
const startLocks = new Map();
function underStartLock(id, fn) {
  const run = (startLocks.get(id) || Promise.resolve()).then(() => fn());
  startLocks.set(id, run.catch(() => {}));
  return run;
}
app.post('/api/projects/:id/slots/:slot/start', withProject(async (req, res, p) => underStartLock(p.id, async () => {
  const slot = Number(req.params.slot);
  if (!validSlot(p, slot)) return res.status(400).json({ error: 'slot invalide' });
  const name = sessionName(p.id, slot);
  if (await hasSession(name)) return res.json({ ok: true, existing: true });
  let key = (req.body && req.body.cmd) || config.commands[0].key;
  if (slot === MAIN_SLOT && key !== 'continue') key = 'orchestrator';
  if (slot !== MAIN_SLOT && key === 'orchestrator') key = config.commands[0].key;
  const rec = slotsState[name];
  const prevSid = rec && currentSessionId(name, rec);
  let cmd, sid = null;
  const instruction = String((req.body && req.body.instruction) || '').trim();
  // Codex : nouvelle conversation, ou « Reprendre » d'un emplacement Codex. Son ID n'existe qu'au premier tour (hook
  // SessionStart) : on efface l'ancien pour ne pas reprendre la conversation précédente de l'emplacement par erreur.
  const codexResume = key === 'continue' && prevSid && isCodexRec(rec) && (await codex.findRollout(prevSid, config.codexAccounts));
  if (slot !== MAIN_SLOT && (key === 'codex' || (key === 'continue' && isCodexRec(rec)))) {
    const kinfo = await codex.detect();
    if (!kinfo.installed) return res.status(400).json({ error: 'Codex CLI introuvable sur le serveur (npm i -g @openai/codex)' });
    let promptFile;
    if (instruction && !codexResume) {
      promptFile = path.join(DATA, 'briefs', 'codex-' + crypto.randomUUID() + '.md');
      await fsp.mkdir(path.dirname(promptFile), { recursive: true });
      await fsp.writeFile(promptFile, '[Main] ' + instruction);
    }
    const account = req.body && req.body.codexAccount ? getCodexAccount(req.body.codexAccount) : codexResume ? getCodexAccount(codexResume.account) : projectCodexAccount(p.path);
    if (account.key !== 'default') codex.linkShared(account);
    if (codexResume) sid = prevSid; else await fsp.unlink(path.join(SESS_DIR, name)).catch(() => {});
    await spawnSlot(name, p.path, codexCmd(p.path, codexResume ? { resume: sid } : { promptFile }), req.body, account, 'codex');
    if (autoState.suppressed.includes(p.path)) { autoState.suppressed = autoState.suppressed.filter((x) => x !== p.path); saveAuto(); }
    slotsState[name] = { project: p.path, slot, agent: 'codex', cmdKey: 'codex', sessionId: sid, account: account.key, stopped: false, startedAt: Date.now() };
    saveSlots();
    return res.json({ ok: true, agent: 'codex', account: account.key, slot });
  }
  if (key === 'codex') key = 'orchestrator'; // le Main reste un Claude (outils restreints par --disallowedTools)
  if (key === 'continue' && prevSid && !isCodexRec(rec)) {
    // « Reprendre » : rouvre la conversation de CET emplacement, avec les mêmes options qu'avant
    key = rec.cmdKey === 'continue' ? 'claude' : rec.cmdKey;
    sid = prevSid;
    cmd = resumeCmd(key, sid, p.path);
  } else {
    cmd = commandOf(key);
    if (key !== 'continue' && /^claude\b/.test(cmd)) { sid = crypto.randomUUID(); cmd += ` --session-id ${sid}`; }
    // Consigne de départ (deck start) : passée en premier message, via un fichier (plusieurs lignes, guillemets)
    if (instruction && sid) {
      const f = path.join(DATA, 'briefs', sid + '.md');
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, '[Main] ' + instruction);
      cmd += ` "$(cat ${shq(f)})"`;
    }
  }
  // Compte choisi explicitement dans l'emplacement : respecté. Pour une reprise, celui qui détient la conversation.
  // Sinon celui du projet. Jamais de bascule automatique.
  const account = req.body && req.body.account ? getAccount(req.body.account) : (sid && transcriptAccount(p.path, sid)) || projectAccount(p.path);
  await spawnSlot(name, p.path, cmd, req.body, account);
  if (autoState.suppressed.includes(p.path)) { autoState.suppressed = autoState.suppressed.filter((x) => x !== p.path); saveAuto(); }
  slotsState[name] = { project: p.path, slot, cmdKey: key, sessionId: sid, account: account.key, stopped: false, startedAt: Date.now() };
  if (sid) writeSessionFile(name, sid);
  if (slot === MAIN_SLOT) noteOrch(sid);
  saveSlots();
  res.json({ ok: true, account: account.key, slot });
})));

// Arrêt voulu d'un agent : tue la session tmux, pas de reprise auto de cette conversation.
// Et si plus rien ne tourne dans le projet, on n'y relance plus rien tant que tu n'y démarres pas un agent toi-même.
async function stopSlot(p, slot) {
  const name = sessionName(p.id, slot);
  const rec = slotsState[name];
  if (rec) { rec.stopped = true; saveSlots(); }
  try { await tmux('kill-session', '-t', '=' + name); } catch {}
  const sid = rec && currentSessionId(name, rec);
  if (sid) autoState.dismissed = [...new Set([...autoState.dismissed, sid])].slice(-500);
  const live = await listSessions();
  if (!slotNames(p).some((n) => live[n])) autoState.suppressed = [...new Set([...autoState.suppressed, p.path])];
  saveAuto();
}
async function stopProject(p) {
  const live = await listSessions();
  for (let i = 0; i < slotsOf(p.path); i++) if (live[sessionName(p.id, i)]) await stopSlot(p, i);
}

// « Toi, t'es l'agent X maintenant » : renumérote un agent ; si la place est prise, les deux s'échangent.
// Tout ce qui est indexé par nom d'emplacement suit (session tmux, conversation à reprendre, événements, voix).
async function renameSlot(x, y, slot) {
  if (await hasSession(x)) { await tmux('rename-session', '-t', '=' + x, y); await tmux('set-environment', '-t', '=' + y, 'AGENTDECK_SESSION', y).catch(() => {}); }
  for (const dir of [SESS_DIR, EVENTS_DIR]) await fsp.rename(path.join(dir, x), path.join(dir, y)).catch(() => {});
  if (slotsState[x]) { slotsState[y] = { ...slotsState[x], slot }; delete slotsState[x]; }
  if (voiceTargets.has(x)) { voiceTargets.set(y, voiceTargets.get(x)); voiceTargets.delete(x); }
}
// Consigne affichée dans l'en-tête de l'agent : texte libre, vide pour revenir à la première demande de la conversation
app.post('/api/projects/:id/slots/:slot/task', withProject(async (req, res, p) => {
  const name = sessionName(p.id, Number(req.params.slot));
  const rec = slotsState[name];
  const sid = rec && currentSessionId(name, rec);
  if (!sid) return res.status(400).json({ error: 'aucune conversation dans cet emplacement' });
  const text = taskText(req.body && req.body.text);
  const t = (tasksState[sid] ||= {});
  if (text) t.manual = text; else delete t.manual;
  saveTasks();
  res.json({ ok: true, task: await taskOf(rec.project, sid) });
}));

app.post('/api/projects/:id/slots/:slot/move', withProject(async (req, res, p) => {
  const from = Number(req.params.slot), to = Number(req.body && req.body.to);
  const n = slotsOf(p.path);
  if (!(from >= 0 && from < n) || !(to >= 0 && to < n)) return res.status(400).json({ error: 'emplacement invalide' });
  if (from === to) return res.json({ ok: true });
  const a = sessionName(p.id, from), b = sessionName(p.id, to);
  if (!(await hasSession(a))) return res.status(409).json({ error: `l'agent ${from + 1} ne tourne pas` });
  const tmp = `${a}_tmp${Date.now()}`;
  await renameSlot(a, tmp, to);
  await renameSlot(b, a, from); // l'autre agent, ou la conversation « à reprendre » de la place vide, prend l'ancien numéro
  await renameSlot(tmp, b, to);
  delete slotsState[tmp];
  saveSlots();
  res.json({ ok: true });
  detachAll([a, b], 4011, 'renuméroté');
}));

// Nombre d'emplacements d'un projet. On ne peut pas descendre sous un agent qui tourne (ou une conversation à reprendre).
app.post('/api/projects/:id/slots', withProject(async (req, res, p) => {
  const count = Number(req.body && req.body.count);
  if (!(count >= 1 && count <= MAX_SLOTS)) return res.status(400).json({ error: `entre 1 et ${MAX_SLOTS} agents` });
  const live = await listSessions();
  let used = 0;
  for (let i = 0; i < MAX_SLOTS; i++) {
    const name = sessionName(p.id, i);
    if (live[name] || (slotsState[name] && !slotsState[name].stopped && currentSessionId(name, slotsState[name]))) used = i + 1;
  }
  if (count < used) return res.status(409).json({ error: `l'agent ${used} tourne encore : arrête-le d'abord` });
  if (count === DEFAULT_SLOTS) delete config.projectSlots[p.path]; else config.projectSlots[p.path] = count;
  saveConfig();
  await discoverProjects(true);
  res.json({ ok: true, slots: count });
}));

// Un emplacement de plus (comme le + de l'en-tête), pour `deck start` quand tout est pris. Compté et enregistré sans
// attente : deux appels simultanés reçoivent deux emplacements différents. Jamais de retrait automatique (renumérotation).
app.post('/api/projects/:id/slots/add', withProject(async (req, res, p) => {
  const count = slotsOf(p.path) + 1;
  if (count > MAX_SLOTS) return res.status(409).json({ error: `le projet a déjà ${MAX_SLOTS} emplacements, le maximum : arrête un agent devenu inutile (deck stop N) ou réutilise-en un (deck send)` });
  if (count === DEFAULT_SLOTS) delete config.projectSlots[p.path]; else config.projectSlots[p.path] = count;
  saveConfig();
  await discoverProjects(true);
  res.json({ ok: true, slot: count - 1, slots: count });
}));

app.post('/api/projects/:id/slots/:slot/stop', withProject(async (req, res, p) => {
  await stopSlot(p, Number(req.params.slot));
  res.json({ ok: true });
}));

// Ouverture d'un projet sans agent lancé : reprend ses conversations Claude récentes, une par emplacement
const inflight = new Set();
app.post('/api/projects/:id/autoresume', withProject(async (req, res, p) => {
  const ar = config.autoResume;
  if (!ar.enabled || p.scratch || autoState.suppressed.includes(p.path) || inflight.has(p.id)) return res.json({ started: [] });
  inflight.add(p.id);
  try {
    const live = await listSessions();
    const names = slotNames(p);
    if (names.some((n) => live[n])) return res.json({ started: [] });
    const cands = await resumableConversations(p.path);
    const recent = cands.filter((c) => Date.now() - c.t < ar.days * 86400000);
    const pick = (recent.length ? recent : cands.slice(0, 1)).slice(0, Math.min(ar.max, names.length));
    const started = [];
    for (let i = 0; i < pick.length; i++) {
      if (pick[i].agent === 'codex') {
        const account = getCodexAccount(pick[i].account);
        await spawnSlot(names[i], p.path, codexCmd(p.path, { resume: pick[i].sid }), req.body || {}, account, 'codex');
        slotsState[names[i]] = { project: p.path, slot: i, agent: 'codex', cmdKey: 'codex', sessionId: pick[i].sid, account: account.key, stopped: false, startedAt: Date.now() };
        writeSessionFile(names[i], pick[i].sid);
        started.push(i);
        continue;
      }
      const account = getAccount(pick[i].account);
      await spawnSlot(names[i], p.path, resumeCmd('claude', pick[i].sid, p.path), req.body || {}, account);
      slotsState[names[i]] = { project: p.path, slot: i, cmdKey: 'claude', sessionId: pick[i].sid, account: account.key, stopped: false, startedAt: Date.now() };
      writeSessionFile(names[i], pick[i].sid);
      started.push(i);
    }
    saveSlots();
    res.json({ started });
  } finally { inflight.delete(p.id); }
}));

app.get('/api/projects/:id/tree', withProject(async (req, res, p) => {
  const dir = resolveIn(p.path, req.query.dir || '');
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (e.name === '.git') continue;
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(dir, e.name))).isDirectory(); } catch {} }
    out.push({ name: e.name, dir: isDir });
  }
  out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })));
  res.json(out);
}));

app.get('/api/projects/:id/git', withProject(async (req, res, p) => res.json(await gitStatus(p.path))));

app.get('/api/projects/:id/files', withProject(async (req, res, p) => res.json(await listAllFiles(p.path))));

app.get('/api/projects/:id/stat', withProject(async (req, res, p) => {
  const st = await fsp.stat(resolveIn(p.path, req.query.path)).catch(() => null);
  res.json(st ? { exists: true, mtime: st.mtimeMs, size: st.size } : { exists: false });
}));

// Image collée dans un terminal : Claude Code lit le presse-papiers de la machine où il tourne (ce VPS, sans
// presse-papiers), donc le navigateur envoie l'image ici ; on la range dans le projet et le client tape son chemin.
const PASTE_DIR = '.agentdeck/pastes';
const PASTE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
// Nom de fichier sûr : juste le nom de base, caractères simples, pas de chemin
const safeName = (n) => String(n || '').split(/[\\/]/).pop().replace(/[^\w.\- ()\[\]+@àâäéèêëîïôöùûüç]/gi, '_').replace(/^\.+/, '').slice(0, 120);

// Collage / dépôt dans un terminal : n'importe quel fichier, rangé dans .agentdeck/pastes/ (temporaire, une
// semaine), et son chemin est tapé dans le terminal pour que Claude le lise.
app.post('/api/projects/:id/paste', express.raw({ type: () => true, limit: '200mb' }), withProject(async (req, res, p) => {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'fichier vide' });
  const mime = String(req.query.type || req.headers['content-type'] || '').split(';')[0];
  const given = safeName(req.query.name).replace(/\s+/g, '_'); // pas d'espace : le chemin est tapé tel quel dans le terminal
  const ext = given.includes('.') ? '' : '.' + (PASTE_EXT[mime] || 'bin');
  const dir = path.join(p.path, PASTE_DIR);
  await fsp.mkdir(dir, { recursive: true });
  // Exclusion git locale (jamais commitée) pour ne pas polluer le statut du projet
  const exclude = path.join(p.path, '.git/info/exclude');
  if (fs.existsSync(path.dirname(exclude))) {
    const cur = fs.existsSync(exclude) ? await fsp.readFile(exclude, 'utf8') : '';
    if (!cur.split('\n').includes('.agentdeck/')) await fsp.appendFile(exclude, (cur && !cur.endsWith('\n') ? '\n' : '') + '.agentdeck/\n');
  }
  // Ménage : on garde une semaine d'images
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    const st = await fsp.stat(path.join(dir, f)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 7 * 86400e3) await fsp.unlink(path.join(dir, f)).catch(() => {});
  }
  const stamp = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')}-${crypto.randomBytes(2).toString('hex')}`;
  const name = given ? `${stamp}-${given}${ext}` : `paste-${stamp}${ext}`;
  await fsp.writeFile(path.join(dir, name), req.body);
  res.json({ path: `${PASTE_DIR}/${name}`, size: req.body.length });
}));

// Upload permanent dans le projet (bouton ⬆ ou dépôt sur l'arbre de fichiers) : ?dir=<dossier relatif>&name=<fichier>.
// Refuse d'écraser un fichier existant sauf ?overwrite=1.
app.post('/api/projects/:id/upload', express.raw({ type: () => true, limit: '200mb' }), withProject(async (req, res, p) => {
  if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'fichier vide' });
  const name = safeName(req.query.name);
  if (!name) return res.status(400).json({ error: 'nom de fichier manquant' });
  const dir = resolveIn(p.path, String(req.query.dir || ''));
  const st = await fsp.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) return res.status(400).json({ error: 'dossier introuvable' });
  const dest = path.join(dir, name);
  if (req.query.overwrite !== '1' && fs.existsSync(dest)) return res.status(409).json({ error: `${name} existe déjà` });
  await fsp.writeFile(dest, req.body);
  res.json({ path: path.relative(p.path, dest), size: req.body.length });
}));

app.get('/api/projects/:id/file', withProject(async (req, res, p) => {
  const abs = resolveIn(p.path, req.query.path);
  const st = await fsp.stat(abs);
  if (st.isDirectory()) return res.status(400).json({ error: 'est un dossier' });
  const ext = path.extname(abs).slice(1).toLowerCase();
  if (MIME[ext]) return res.json({ kind: 'media', mime: MIME[ext], size: st.size, mtime: st.mtimeMs });
  if (st.size > MAX_FILE) return res.json({ kind: 'large', size: st.size, mtime: st.mtimeMs });
  const buf = await fsp.readFile(abs);
  if (buf.subarray(0, 8000).includes(0)) return res.json({ kind: 'binary', size: st.size, mtime: st.mtimeMs });
  res.json({ kind: 'text', content: buf.toString('utf8'), size: st.size, mtime: st.mtimeMs });
}));

app.get('/api/projects/:id/raw', withProject(async (req, res, p) => {
  const abs = resolveIn(p.path, req.query.path);
  const ext = path.extname(abs).slice(1).toLowerCase();
  const st = await fsp.stat(abs);
  if (st.isDirectory()) return res.status(400).json({ error: 'est un dossier' });
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', st.size);
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'"); // SVG inertes
  // ?download=1 : téléchargement forcé, avec le vrai nom de fichier (même pour les images/PDF que le navigateur afficherait)
  if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs))}`);
  fs.createReadStream(abs).on('error', () => res.status(404).end()).pipe(res);
}));

// Dossier entier en .zip, généré à la volée : python3 zipfile écrit en flux sur stdout, sans fichier temporaire ni
// dépendance (pas de binaire zip sur la machine). Mêmes dossiers ignorés que l'arborescence (node_modules, .git…),
// liens symboliques sautés (ils peuvent pointer hors du projet), images/vidéos/archives stockées sans recompression.
const ZIP_PY = `
import os, sys, json, zipfile
root, ign = sys.argv[1], set(json.loads(sys.argv[2]))
base = os.path.basename(root.rstrip('/'))
packed = {'png','jpg','jpeg','gif','webp','avif','mp4','webm','mov','mkv','mp3','m4a','ogg','opus','zip','gz','tgz','xz','zst','7z','rar','pdf','woff2'}
with zipfile.ZipFile(sys.stdout.buffer, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for d, dirs, files in os.walk(root):
        dirs[:] = sorted(x for x in dirs if x not in ign and not os.path.islink(os.path.join(d, x)))
        for f in sorted(files):
            a = os.path.join(d, f)
            if os.path.islink(a) or not os.path.isfile(a): continue
            ct = zipfile.ZIP_STORED if f.rsplit('.', 1)[-1].lower() in packed else zipfile.ZIP_DEFLATED
            try: z.write(a, os.path.join(base, os.path.relpath(a, root)), compress_type=ct)
            except OSError as e: print(e, file=sys.stderr)
`;
app.get('/api/projects/:id/zip', withProject(async (req, res, p) => {
  const abs = resolveIn(p.path, req.query.path);
  if (!(await fsp.stat(abs)).isDirectory()) return res.status(400).json({ error: 'pas un dossier' });
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(abs) + '.zip')}`);
  const py = spawn('python3', ['-I', '-c', ZIP_PY, abs, JSON.stringify([...IGNORE])], { stdio: ['ignore', 'pipe', 'pipe'] });
  py.stdout.pipe(res);
  py.stderr.on('data', (d) => console.error('zip', p.path, String(d).trim()));
  py.on('error', (e) => { console.error('zip', e.message); res.destroy(); });
  res.on('close', () => { if (py.exitCode === null) py.kill(); }); // téléchargement annulé
}));

app.put('/api/projects/:id/file', withProject(async (req, res, p) => {
  const abs = resolveIn(p.path, req.body.path);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, req.body.content, 'utf8');
  fileListCache.delete(p.path);
  const st = await fsp.stat(abs);
  res.json({ ok: true, mtime: st.mtimeMs });
}));

// Version HEAD d'un fichier, pour la vue diff
app.get('/api/projects/:id/head', withProject(async (req, res, p) => {
  const abs = resolveIn(p.path, req.query.path);
  try {
    const top = (await run('git', ['rev-parse', '--show-toplevel'], { cwd: p.path })).trim();
    const rel = path.relative(top, abs).split(path.sep).join('/');
    const content = await run('git', ['show', 'HEAD:' + rel], { cwd: p.path });
    res.json({ exists: true, content });
  } catch { res.json({ exists: false, content: '' }); }
}));

// ---------- WebSocket terminal ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const cookies = Object.fromEntries((req.headers.cookie || '').split(';').map((c) => {
    const i = c.indexOf('='); return [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1).trim())];
  }));
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws/term' || !isAuthed(cookies)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  wss.handleUpgrade(req, socket, head, (ws) => onTerminal(ws, url));
});

async function onTerminal(ws, url) {
  let name, cwd;
  const loginKey = url.searchParams.get('login');
  if (loginKey) {
    if (loginKey.startsWith('cx:')) {
      if (!config.codexAccounts.some((a) => a.key === loginKey.slice(3))) return ws.close(4004, 'introuvable');
      name = codexLoginSession(loginKey.slice(3));
    } else {
      if (loginKey !== 'gh' && !config.accounts.some((a) => a.key === loginKey)) return ws.close(4004, 'introuvable');
      name = loginSession(loginKey);
    }
    cwd = HOME;
  } else {
    const p = await getProject(url.searchParams.get('project'));
    const slot = Number(url.searchParams.get('slot'));
    if (!p || !validSlot(p, slot)) return ws.close(4004, 'introuvable');
    name = sessionName(p.id, slot); cwd = fs.existsSync(p.path) ? p.path : HOME;
  }
  if (!(await hasSession(name))) return ws.close(4010, 'pas de session');
  (attachedWs.get(name) || attachedWs.set(name, new Set()).get(name)).add(ws);
  const cols = Number(url.searchParams.get('cols')) || 120;
  const rows = Number(url.searchParams.get('rows')) || 30;
  const term = pty.spawn('tmux', ['-L', TMUX_SOCK, '-f', TMUX_CONF, 'attach-session', '-t', '=' + name], {
    name: 'xterm-256color', cols, rows, cwd, env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });
  term.onData((d) => { if (ws.readyState === 1) ws.send(d); });
  let gone = false;
  term.onExit(() => { gone = true; if (ws.readyState === 1) ws.close(1000, 'fin'); });
  ws.on('message', (raw) => {
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    // le pty peut être déjà fermé (session tuée) : on ignore plutôt que de laisser remonter un EBADF
    if (gone) return;
    if (msg.t === 'i' && typeof msg.d === 'string') { try { term.write(msg.d); } catch {} }
    else if (msg.t === 'r') { try { term.resize(Math.max(2, msg.c | 0), Math.max(2, msg.r | 0)); } catch {} }
  });
  ws.on('close', () => { try { term.kill(); } catch {} const s = attachedWs.get(name); if (s) { s.delete(ws); if (!s.size) attachedWs.delete(name); } }); // détache seulement, la session tmux continue
}
// Terminaux attachés par nom d'emplacement : après une renumérotation, on les ferme pour que chaque onglet
// (y compris les autres navigateurs) se rattache à son numéro et montre le bon agent
const attachedWs = new Map();
function detachAll(names, code, reason) {
  for (const n of names) for (const ws of attachedWs.get(n) || []) { try { ws.close(code, reason); } catch {} }
}

restoreSlots().finally(() => setInterval(() => watchSlots().catch(() => {}), 5000));

server.listen(PORT, HOST, () => {
  console.log(`Agent Deck sur http://${HOST}:${PORT}/?token=${TOKEN}`);
});
