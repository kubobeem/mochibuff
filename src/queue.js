// Persistent task queue: the daemon's inbox for work. Anything can
// enqueue (cron, heartbeat, webhook, inbox folder, CLI); the daemon
// drains it one task at a time, retries failures with backoff, and
// keeps results so `mochibuff queue list` shows what happened while
// you were not looking. One JSON file, atomic-ish writes via rename.
import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './config.js';

export const queueFile = (env = process.env) => path.join(configDir(env), 'queue.json');

export async function loadQueue(env = process.env) {
  try {
    const q = JSON.parse(await fs.readFile(queueFile(env), 'utf8'));
    return Array.isArray(q) ? q : [];
  } catch { return []; }
}

export async function saveQueue(tasks, env = process.env) {
  await fs.mkdir(configDir(env), { recursive: true });
  const file = queueFile(env);
  await fs.writeFile(file + '.tmp', JSON.stringify(tasks, null, 2));
  await fs.rename(file + '.tmp', file);
}

export async function enqueue(prompt, { source = 'cli', env = process.env, now = new Date(), meta = null } = {}) {
  const tasks = await loadQueue(env);
  const task = {
    id: Math.random().toString(36).slice(2, 8),
    prompt: String(prompt),
    source,
    status: 'pending', // pending | running | done | failed
    attempts: 0,
    createdAt: now.toISOString(),
    notBefore: null,
    result: null,
    error: null,
    meta,
  };
  tasks.push(task);
  await saveQueue(tasks, env);
  return task;
}

// Oldest runnable task (pending and past its backoff), or null.
export function nextTask(tasks, now = new Date()) {
  return tasks.find(t => t.status === 'pending'
    && (!t.notBefore || new Date(t.notBefore) <= now)) || null;
}

export function completeTask(task, result, now = new Date()) {
  task.status = 'done';
  task.result = String(result).slice(0, 4000);
  task.error = null;
  task.finishedAt = now.toISOString();
  return task;
}

// Failure: retry with exponential backoff until maxAttempts, then park
// it as failed (visible in the dashboard, never silently dropped).
export function failTask(task, error, { maxAttempts = 3, backoffMs = 30000, now = new Date() } = {}) {
  task.attempts = (task.attempts || 0) + 1;
  task.error = String(error?.message || error).slice(0, 1000);
  if (task.attempts >= maxAttempts) {
    task.status = 'failed';
    task.finishedAt = now.toISOString();
  } else {
    task.status = 'pending';
    task.notBefore = new Date(now.getTime() + backoffMs * 2 ** (task.attempts - 1)).toISOString();
  }
  return task;
}

// Keep the file bounded: drop oldest finished tasks beyond `keep`.
export function pruneQueue(tasks, keep = 100) {
  const finished = tasks.filter(t => t.status === 'done' || t.status === 'failed');
  if (finished.length <= keep) return tasks;
  const drop = new Set(finished.slice(0, finished.length - keep).map(t => t.id));
  return tasks.filter(t => !drop.has(t.id));
}
