// Session persistence: one JSON file per session under
// ~/.config/mochibuff/sessions/. --resume / --continue / /sessions.
import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './config.js';

export function sessionsDir(env = process.env) {
  return path.join(configDir(env), 'sessions');
}

export function newSessionId(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

export async function saveSession(session, env = process.env) {
  const dir = sessionsDir(env);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${session.id}.json`);
  await fs.writeFile(file, JSON.stringify({ ...session, updatedAt: new Date().toISOString() }, null, 2));
  return file;
}

export async function loadSession(id, env = process.env) {
  const dir = sessionsDir(env);
  if (id) {
    // Allow prefix match so users can type the short stamp.
    const names = await fs.readdir(dir).catch(() => []);
    const hit = names.find(n => n === `${id}.json`) || names.find(n => n.startsWith(id));
    if (!hit) return null;
    return JSON.parse(await fs.readFile(path.join(dir, hit), 'utf8'));
  }
  const list = await listSessions(env);
  return list.length ? loadSession(list[0].id, env) : null;
}

export async function listSessions(env = process.env) {
  const dir = sessionsDir(env);
  const names = await fs.readdir(dir).catch(() => []);
  const out = [];
  for (const name of names.filter(n => n.endsWith('.json'))) {
    try {
      const s = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'));
      const firstUser = (s.messages || []).find(m => m.role === 'user');
      out.push({
        id: s.id, cwd: s.cwd, model: s.model, updatedAt: s.updatedAt,
        turns: (s.messages || []).filter(m => m.role === 'user').length,
        title: String(firstUser?.content || '').slice(0, 60),
      });
    } catch { /* skip corrupt */ }
  }
  return out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
