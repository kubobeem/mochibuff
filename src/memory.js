// Persistent memory, Hermes style: a workspace directory the agent owns.
//   MEMORY.md          long-term facts, loaded every run
//   memory/YYYY-MM-DD.md  daily notes (today + yesterday loaded)
//   HEARTBEAT.md       checklist the daemon runs on its heartbeat
//   skills/            SKILL.md procedures (see skills.js)
//   inbox/             drop a .md/.txt here and the daemon picks it up
// Plain markdown on purpose: readable, diffable, syncable, Termux-friendly.
import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './config.js';

export function workspaceDir(env = process.env) {
  return env.MOCHIBUFF_WORKSPACE || path.join(configDir(env), 'workspace');
}

export const memoryFile = (env = process.env) => path.join(workspaceDir(env), 'MEMORY.md');
export const heartbeatFile = (env = process.env) => path.join(workspaceDir(env), 'HEARTBEAT.md');
export const inboxDir = (env = process.env) => path.join(workspaceDir(env), 'inbox');
export const dailyFile = (date = new Date(), env = process.env) =>
  path.join(workspaceDir(env), 'memory', `${date.toISOString().slice(0, 10)}.md`);

const MEMORY_TEMPLATE = `# MEMORY

Long-term facts mochibuff should remember across sessions.
The agent appends here (memory_write tool, /remember, auto-extraction);
edit freely, it is just markdown.
`;

const HEARTBEAT_TEMPLATE = `# HEARTBEAT

Checklist the daemon runs on every heartbeat. Keep it short.
If nothing needs attention the agent replies HEARTBEAT_OK and stays quiet.

- [ ] Anything in the inbox or queue that failed?
- [ ] Any scheduled job overdue?
`;

export async function ensureWorkspace(env = process.env) {
  const ws = workspaceDir(env);
  await fs.mkdir(path.join(ws, 'memory'), { recursive: true });
  await fs.mkdir(path.join(ws, 'skills'), { recursive: true });
  await fs.mkdir(path.join(ws, 'inbox', 'done'), { recursive: true });
  for (const [file, template] of [[memoryFile(env), MEMORY_TEMPLATE], [heartbeatFile(env), HEARTBEAT_TEMPLATE]]) {
    try { await fs.writeFile(file, template, { flag: 'wx' }); } catch { /* exists */ }
  }
  return ws;
}

async function readOr(file, fallback = '') {
  try { return await fs.readFile(file, 'utf8'); } catch { return fallback; }
}

// What gets injected into the system prompt: long-term memory plus the
// last two days of notes, capped so it cannot eat the context window.
export async function loadMemory(env = process.env, { maxChars = 6000, now = new Date() } = {}) {
  const parts = [];
  const long = (await readOr(memoryFile(env))).trim();
  if (long) parts.push(`# Long-term memory (MEMORY.md)\n${long}`);
  for (const offset of [0, -1]) {
    const d = new Date(now.getTime() + offset * 86400e3);
    const note = (await readOr(dailyFile(d, env))).trim();
    if (note) parts.push(`# Daily note ${d.toISOString().slice(0, 10)}\n${note}`);
  }
  const text = parts.join('\n\n');
  return text.length > maxChars ? text.slice(0, maxChars) + '\n…(memory truncated)' : text;
}

// Append a fact to MEMORY.md. Dedupes exact lines so auto-extraction
// running every turn does not fill the file with repeats.
export async function remember(text, env = process.env) {
  const fact = String(text).trim().replace(/\s+/g, ' ');
  if (!fact) return false;
  await ensureWorkspace(env);
  const current = await readOr(memoryFile(env), MEMORY_TEMPLATE);
  if (current.split('\n').some(l => l.replace(/^-\s*/, '').trim() === fact)) return false;
  await fs.appendFile(memoryFile(env), `- ${fact}\n`);
  return true;
}

export async function appendDaily(text, env = process.env, now = new Date()) {
  await ensureWorkspace(env);
  const stamp = now.toISOString().slice(11, 16);
  await fs.appendFile(dailyFile(now, env), `- ${stamp} ${String(text).trim()}\n`);
}

// Keyword search over MEMORY.md + daily notes. Deliberately dumb (no
// embeddings, no deps): every term must appear, newest files first.
export async function searchMemory(query, env = process.env) {
  const terms = String(query).toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const files = [memoryFile(env)];
  const dir = path.join(workspaceDir(env), 'memory');
  const names = (await fs.readdir(dir).catch(() => [])).filter(n => n.endsWith('.md')).sort().reverse();
  for (const n of names) files.push(path.join(dir, n));
  const hits = [];
  for (const file of files) {
    const text = await readOr(file);
    for (const line of text.split('\n')) {
      const low = line.toLowerCase();
      if (terms.every(t => low.includes(t))) {
        hits.push({ file: path.basename(file), line: line.trim() });
        if (hits.length >= 50) return hits;
      }
    }
  }
  return hits;
}

// Heuristic extraction from a conversation turn, Hermes-flavoured:
// explicit "remember ..." plus stable preference/identity statements.
// Conservative on purpose — junk in MEMORY.md is worse than a miss.
const EXTRACTORS = [
  /\bremember(?: that)?[:\s]+(.{3,200})/i,
  /覚えて(?:おいて)?[：:\s]*(.{3,200})/,
  /\bmy name is ([A-Za-z][\w -]{0,40})/i,
  /\bI (?:prefer|like|use|always|never) ([^.!?\n]{3,120})/i,
  /(?:いつも|基本は|好みは)([^。\n]{3,80})/,
];

export function extractMemories(messages) {
  const facts = [];
  for (const m of messages || []) {
    if (m.role !== 'user' || typeof m.content !== 'string') continue;
    for (const re of EXTRACTORS) {
      const hit = m.content.match(re);
      if (hit) {
        const fact = re.source.startsWith('\\bmy name')
          ? `User's name is ${hit[1].trim()}`
          : hit[0].trim().replace(/\s+/g, ' ').slice(0, 200);
        if (!facts.includes(fact)) facts.push(fact);
      }
    }
  }
  return facts;
}

export async function learnFromConversation(messages, env = process.env) {
  const facts = extractMemories(messages);
  let saved = 0;
  for (const f of facts) if (await remember(f, env)) saved++;
  return { facts, saved };
}

// HEARTBEAT.md checklist items ("- [ ] ..."), comments/headings ignored.
export async function loadHeartbeat(env = process.env) {
  const text = await readOr(heartbeatFile(env));
  return text.split('\n')
    .map(l => l.match(/^\s*-\s*\[[ x]\]\s*(.+)$/)?.[1]?.trim())
    .filter(Boolean);
}
