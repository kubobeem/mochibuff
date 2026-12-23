// pi coexistence. mochibuff and pi (the @earendil-works/pi-coding-agent
// CLI) can share a project without stepping on each other:
//   - both read AGENTS.md (already handled in config.js)
//   - mochibuff can list/import pi sessions from ~/.pi/agent/sessions/
//   - mochibuff can export its session as a pi JSONL session file
//   - /pi <prompt> delegates one-shot to the pi binary when installed
// Nothing here writes into pi's files except an explicit export, and
// imports are read-only. Zero dependencies, Termux-safe.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export function piAgentDir(env = process.env) {
  if (env.PI_CODING_AGENT_DIR) return env.PI_CODING_AGENT_DIR.replace(/^~/, os.homedir());
  return path.join(os.homedir(), '.pi', 'agent');
}

// pi encodes the cwd as --<path with / \ : turned into ->--
export function encodePiCwd(cwd) {
  return '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';
}

export async function detectPi(root, env = process.env) {
  const agentDir = piAgentDir(env);
  const exists = async p => { try { await fs.stat(p); return true; } catch { return false; } };
  const [agentDirExists, projectSettings, agentsMd] = await Promise.all([
    exists(agentDir),
    exists(path.join(root, '.pi', 'settings.json')),
    exists(path.join(root, 'AGENTS.md')),
  ]);
  const binary = await findOnPath('pi', env);
  return { agentDir, agentDirExists, projectSettings, agentsMd, binary };
}

export async function findOnPath(name, env = process.env) {
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      await fs.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

export async function listPiSessions(root, env = process.env) {
  const dir = path.join(piAgentDir(env), 'sessions', encodePiCwd(root));
  let names = [];
  try { names = await fs.readdir(dir); } catch { return []; }
  const out = [];
  for (const name of names.filter(n => n.endsWith('.jsonl')).sort().reverse()) {
    const file = path.join(dir, name);
    try {
      const text = await fs.readFile(file, 'utf8');
      const lines = text.trim().split('\n');
      const header = JSON.parse(lines[0]);
      let title = '';
      let turns = 0;
      for (const line of lines.slice(1)) {
        try {
          const entry = JSON.parse(line);
          if (entry.type === 'session_info' && entry.name) title = entry.name;
          if (entry.type === 'message' && entry.message?.role === 'user') {
            turns++;
            if (!title) title = textOf(entry.message.content).slice(0, 60);
          }
        } catch { /* skip bad line */ }
      }
      out.push({ file, name, id: header.id, cwd: header.cwd, timestamp: header.timestamp, turns, title });
    } catch { /* skip unreadable */ }
  }
  return out;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter(c => c.type === 'text').map(c => c.text).join('\n');
  }
  return '';
}

// Convert a pi session JSONL into mochibuff/OpenAI-style messages.
// Follows the active branch: entries form a tree via id/parentId, the leaf
// is the last entry, so walk leaf -> root and reverse.
export function parsePiSession(text) {
  const entries = [];
  let header = null;
  for (const line of text.trim().split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.type === 'session') header = entry;
    else entries.push(entry);
  }
  let pathEntries = entries;
  if (entries.length && entries.every(e => 'id' in e)) {
    const byId = new Map(entries.map(e => [e.id, e]));
    const chain = [];
    let cur = entries.at(-1);
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    pathEntries = chain.reverse();
  }
  const messages = [];
  for (const entry of pathEntries) {
    if (entry.type === 'compaction') {
      messages.push({ role: 'user', content: `[pi compaction summary]\n${entry.summary || ''}` });
      messages.push({ role: 'assistant', content: 'Understood, continuing from the summary.' });
      continue;
    }
    if (entry.type === 'branch_summary') {
      messages.push({ role: 'user', content: `[pi branch summary]\n${entry.summary || ''}` });
      continue;
    }
    if (entry.type === 'custom_message') {
      messages.push({ role: 'user', content: textOf(entry.content) });
      continue;
    }
    if (entry.type !== 'message' || !entry.message) continue;
    const m = entry.message;
    if (m.role === 'user') {
      messages.push({ role: 'user', content: textOf(m.content) });
    } else if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const toolCalls = blocks.filter(c => c.type === 'toolCall').map(c => ({
        id: c.id, type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.arguments || {}) },
      }));
      const msg = { role: 'assistant', content: textOf(m.content) };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      messages.push(msg);
    } else if (m.role === 'toolResult') {
      messages.push({ role: 'tool', tool_call_id: m.toolCallId, content: textOf(m.content) });
    } else if (m.role === 'bashExecution') {
      messages.push({ role: 'user', content: `[bash] ${m.command}\n${m.output || ''}`.slice(0, 4000) });
    } else if (m.role === 'compactionSummary' || m.role === 'branchSummary') {
      messages.push({ role: 'user', content: `[pi summary]\n${m.summary || ''}` });
    }
  }
  // Tool results without a preceding tool_call break some APIs; drop orphans.
  const callIds = new Set();
  return {
    header,
    messages: messages.filter(m => {
      if (m.role === 'assistant') for (const c of m.tool_calls || []) callIds.add(c.id);
      if (m.role === 'tool') return callIds.has(m.tool_call_id);
      return m.content !== '' || m.tool_calls?.length;
    }),
  };
}

export async function importPiSession(root, idPrefix, env = process.env) {
  const sessions = await listPiSessions(root, env);
  const hit = idPrefix
    ? sessions.find(s => s.id?.startsWith(idPrefix) || s.name.startsWith(idPrefix))
    : sessions[0];
  if (!hit) return null;
  const parsed = parsePiSession(await fs.readFile(hit.file, 'utf8'));
  return { ...hit, messages: parsed.messages };
}

// Export mochibuff history as a pi session file pi can resume with
// `pi --session <file>`. Written into pi's per-cwd session directory.
export async function exportToPi(root, messages, env = process.env) {
  const dir = path.join(piAgentDir(env), 'sessions', encodePiCwd(root));
  await fs.mkdir(dir, { recursive: true });
  const now = new Date();
  const id = globalThis.crypto?.randomUUID?.() ||
    'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c =>
      (Math.random() * 16 | 0).toString(16));
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, `${stamp}_${id}.jsonl`);
  const lines = [JSON.stringify({
    type: 'session', version: 3, id, timestamp: now.toISOString(), cwd: root,
  })];
  let parentId = null;
  let counter = 0;
  const nextId = () => (++counter).toString(16).padStart(8, '0');
  for (const m of messages) {
    if (m.role === 'system') continue;
    const entryId = nextId();
    let message = null;
    if (m.role === 'user') {
      message = { role: 'user', content: m.content, timestamp: Date.now() };
    } else if (m.role === 'assistant') {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const call of m.tool_calls || []) {
        let args = {};
        try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* keep {} */ }
        content.push({ type: 'toolCall', id: call.id, name: call.function.name, arguments: args });
      }
      message = { role: 'assistant', content, provider: 'mochibuff', model: 'mochibuff',
        stopReason: m.tool_calls?.length ? 'toolUse' : 'stop', timestamp: Date.now() };
    } else if (m.role === 'tool') {
      message = { role: 'toolResult', toolCallId: m.tool_call_id, toolName: 'unknown',
        content: [{ type: 'text', text: String(m.content) }], isError: false, timestamp: Date.now() };
    }
    if (!message) continue;
    lines.push(JSON.stringify({
      type: 'message', id: entryId, parentId,
      timestamp: new Date().toISOString(), message,
    }));
    parentId = entryId;
  }
  await fs.writeFile(file, lines.join('\n') + '\n');
  return { file, id };
}

// One-shot delegation to the pi binary (`pi -p <prompt>`), output captured.
export function runPi(prompt, { root, binary = 'pi', timeoutMs = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, ['-p', prompt], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('pi timed out')); }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', d => { out += d; });
    proc.stderr.on('data', d => { err += d; });
    proc.on('error', e => { clearTimeout(timer); reject(e); });
    proc.on('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`pi exited ${code}: ${err.slice(0, 500)}`));
    });
  });
}

export const PI = '3.141592653589793238462643383279502884197169399375105820974944592307816406286208998628034825342117067982148086513282306647';
