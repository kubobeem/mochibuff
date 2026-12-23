// Scheduled jobs, Hermes/OpenClaw style: the daemon wakes up, checks what
// is due, and enqueues it. Schedules can be a 5-field cron expression or
// plain phrases: "every 30m", "every 2h", "hourly", "daily 07:00",
// "every day at 7:30", "weekly mon 09:00".
import fs from 'node:fs/promises';
import path from 'node:path';
import { configDir } from './config.js';

export const cronFile = (env = process.env) => path.join(configDir(env), 'cron.json');

const DAYS = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function fieldMatches(field, value, min, max) {
  for (const part of field.split(',')) {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? parseInt(stepRaw, 10) : 1;
    if (!step || step < 1) return false;
    let lo = min, hi = max;
    if (range !== '*') {
      const [a, b] = range.split('-');
      lo = parseInt(a, 10);
      hi = b === undefined ? lo : parseInt(b, 10);
      if (Number.isNaN(lo) || Number.isNaN(hi)) return false;
    }
    if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
  }
  return false;
}

export function parseCron(expr) {
  const parts = String(expr).trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron needs 5 fields (min hour dom mon dow): ${expr}`);
  const [min, hour, dom, mon, dow] = parts;
  // Validate eagerly so `cron add` fails fast instead of in the daemon.
  const probe = new Date(2026, 0, 1, 0, 0);
  cronMatches({ min, hour, dom, mon, dow }, probe);
  for (const [f, lo, hi] of [[min, 0, 59], [hour, 0, 23], [dom, 1, 31], [mon, 1, 12], [dow, 0, 7]]) {
    for (const part of f.split(',')) {
      const m = part.match(/^(\*|\d+(-\d+)?)(\/\d+)?$/);
      if (!m) throw new Error(`bad cron field: ${f}`);
      const nums = part.replace(/\/\d+$/, '').split('-').map(Number).filter(n => !Number.isNaN(n));
      if (nums.some(n => n < lo || n > hi)) throw new Error(`cron value out of range ${lo}-${hi}: ${f}`);
    }
  }
  return { min, hour, dom, mon, dow };
}

export function cronMatches(c, date) {
  const dow = date.getDay();
  return fieldMatches(c.min, date.getMinutes(), 0, 59)
    && fieldMatches(c.hour, date.getHours(), 0, 23)
    && fieldMatches(c.dom, date.getDate(), 1, 31)
    && fieldMatches(c.mon, date.getMonth() + 1, 1, 12)
    && (fieldMatches(c.dow, dow, 0, 7) || (dow === 0 && fieldMatches(c.dow, 7, 0, 7)));
}

// Next minute boundary strictly after `from` that matches. Minute-stepping
// is plenty fast for a daemon tick and handles every cron quirk honestly.
export function nextCronRun(expr, from = new Date()) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (cronMatches(c, d)) return d;
    d.setMinutes(d.getMinutes() + 1);
  }
  throw new Error('no cron run within a year: ' + expr);
}

// Normalize a human schedule into { kind:'interval', ms } or
// { kind:'cron', expr }. Throws on anything it does not understand.
export function parseSchedule(input) {
  const s = String(input).trim().toLowerCase().replace(/\s+/g, ' ');
  let m;
  if ((m = s.match(/^every (\d+)\s*(m|min|mins|minutes?|h|hours?|d|days?)$/))) {
    const n = parseInt(m[1], 10);
    const unit = m[2][0] === 'm' ? 60e3 : m[2][0] === 'h' ? 3600e3 : 86400e3;
    if (n < 1) throw new Error('interval must be >= 1');
    return { kind: 'interval', ms: n * unit, label: s };
  }
  if (s === 'hourly') return { kind: 'cron', expr: '0 * * * *', label: s };
  if ((m = s.match(/^(?:every day|daily)(?: at)? (\d{1,2}):(\d{2})$/))) {
    return { kind: 'cron', expr: `${+m[2]} ${+m[1]} * * *`, label: s };
  }
  if ((m = s.match(/^(?:every )?(sun|mon|tue|wed|thu|fri|sat)(?:day)?(?: at)? (\d{1,2}):(\d{2})$/))) {
    return { kind: 'cron', expr: `${+m[3]} ${+m[2]} * * ${DAYS[m[1]]}`, label: s };
  }
  if (/^[\d*][\d*/,-]* [\d*][\d*/,-]* [\d*][\d*/,-]* [\d*][\d*/,-]* [\d*][\d*/,-]*$/.test(s)) {
    parseCron(s); // validate
    return { kind: 'cron', expr: s, label: s };
  }
  throw new Error(`cannot parse schedule "${input}" — try "every 30m", "daily 07:00", "weekly mon 09:00" (as "mon 09:00"), or a 5-field cron expression`);
}

export function nextRun(schedule, from = new Date()) {
  if (schedule.kind === 'interval') return new Date(from.getTime() + schedule.ms);
  return nextCronRun(schedule.expr, from);
}

export async function loadCronJobs(env = process.env) {
  try {
    const jobs = JSON.parse(await fs.readFile(cronFile(env), 'utf8'));
    return Array.isArray(jobs) ? jobs : [];
  } catch { return []; }
}

export async function saveCronJobs(jobs, env = process.env) {
  await fs.mkdir(configDir(env), { recursive: true });
  await fs.writeFile(cronFile(env), JSON.stringify(jobs, null, 2));
}

export async function addCronJob({ schedule, prompt, name = '' }, env = process.env, now = new Date()) {
  const parsed = parseSchedule(schedule);
  const jobs = await loadCronJobs(env);
  const job = {
    id: Math.random().toString(36).slice(2, 8),
    name: name || prompt.slice(0, 40),
    schedule: parsed,
    prompt,
    enabled: true,
    createdAt: now.toISOString(),
    lastRun: null,
    nextRun: nextRun(parsed, now).toISOString(),
    runs: 0,
  };
  jobs.push(job);
  await saveCronJobs(jobs, env);
  return job;
}

export async function removeCronJob(id, env = process.env) {
  const jobs = await loadCronJobs(env);
  const kept = jobs.filter(j => j.id !== id && !j.id.startsWith(id));
  if (kept.length === jobs.length) return false;
  await saveCronJobs(kept, env);
  return true;
}

// Jobs whose nextRun has passed. Caller marks them run via markCronRun.
export function dueCronJobs(jobs, now = new Date()) {
  return jobs.filter(j => j.enabled && j.nextRun && new Date(j.nextRun) <= now);
}

export function markCronRun(job, now = new Date()) {
  job.lastRun = now.toISOString();
  job.runs = (job.runs || 0) + 1;
  job.nextRun = nextRun(job.schedule, now).toISOString();
  return job;
}
