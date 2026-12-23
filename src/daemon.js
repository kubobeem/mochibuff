// The gateway daemon, OpenClaw style: one long-running process that
// stays awake so you don't have to.
//   - HTTP API + webhook receiver (127.0.0.1 by default, token optional)
//   - heartbeat: periodically runs the HEARTBEAT.md checklist, quiet
//     unless something needs attention
//   - cron: due jobs from cron.json get enqueued
//   - inbox/: drop a .md/.txt file in the workspace inbox, it runs
//   - queue worker: drains queue.json one task at a time, with retries
//   - status.json + a static dashboard at GET / so you can see what it
//     did while you were away
// Everything is plain files under MOCHIBUFF_HOME; kill it and restart
// it and it picks up where it left off. Termux-friendly: no deps.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { configDir } from './config.js';
import { ensureWorkspace, loadHeartbeat, appendDaily, inboxDir, workspaceDir } from './memory.js';
import { loadCronJobs, saveCronJobs, dueCronJobs, markCronRun } from './cron.js';
import { loadQueue, saveQueue, enqueue, nextTask, completeTask, failTask, pruneQueue } from './queue.js';
import { checkPomo, dream, nag } from './weird.js';
import { channelConfig, enabledChannels, parseChannelEvent, sendChannelMessage,
  senderAllowed, verifyLineSignature, TelegramPoller } from './channels.js';
import { routeProfile, listProfiles } from './profiles.js';
import { controlUiHtml, redactConfig } from './controlui.js';

export const pidFile = (env = process.env) => path.join(configDir(env), 'daemon.pid');
export const logFile = (env = process.env) => path.join(configDir(env), 'daemon.log');
export const statusFile = (env = process.env) => path.join(configDir(env), 'status.json');

export async function daemonPid(env = process.env) {
  try {
    const pid = parseInt(await fs.readFile(pidFile(env), 'utf8'), 10);
    process.kill(pid, 0); // throws if not alive
    return pid;
  } catch { return null; }
}

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function dashboardHtml(status) {
  const rows = (status.recentTasks || []).map(t =>
    `<tr><td>${esc(t.status)}</td><td>${esc(t.source)}</td><td>${esc(t.prompt.slice(0, 80))}</td>` +
    `<td>${esc((t.result || t.error || '').slice(0, 120))}</td></tr>`).join('\n');
  return `<!doctype html><meta charset="utf-8"><title>mochibuff gateway</title>
<style>body{font-family:ui-monospace,monospace;background:#111;color:#ddd;max-width:60em;margin:2em auto;padding:0 1em}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #333;padding:.3em .5em;text-align:left;vertical-align:top}
h1{font-size:1.2em}.ok{color:#8f8}</style>
<h1>🍡 mochibuff gateway</h1>
<p>status <span class="ok">${esc(status.state)}</span> · pid ${esc(status.pid)} · up since ${esc(status.startedAt)}
· model ${esc(status.model)} · heartbeat every ${esc(status.heartbeatMs / 1000)}s
· last heartbeat ${esc(status.lastHeartbeat?.at || 'never')} (${esc(status.lastHeartbeat?.result || '-')})</p>
<p>queue: ${esc(JSON.stringify(status.queue))} · cron jobs: ${esc(status.cronJobs)}</p>
<h2>recent tasks</h2>
<table><tr><th>status</th><th>source</th><th>prompt</th><th>result</th></tr>${rows}</table>
<p>POST /message {"text":"..."} · POST /webhook · POST /tasks {"prompt":"..."} · GET /status</p>`;
}

export class Gateway {
  // runTask(prompt, source) -> answer string. Injected so tests (and
  // --mock) never need a real model.
  constructor({ env = process.env, root = process.cwd(), runTask, cfg = {}, log = () => {} }) {
    this.env = env;
    this.root = root;
    this.runTask = runTask;
    this.cfg = {
      host: cfg.gateway?.host || '127.0.0.1',
      port: cfg.gateway?.port ?? 18790,
      token: cfg.gateway?.token || env.MOCHIBUFF_GATEWAY_TOKEN || '',
      heartbeatMs: cfg.heartbeatMs ?? 30 * 60e3,
      tickMs: cfg.tickMs ?? 20e3,
      maxAttempts: cfg.maxAttempts ?? 3,
      backoffMs: cfg.backoffMs ?? 30000,
      notifyWebhook: cfg.notifyWebhook || '',
      dreamMs: cfg.dreamMs ?? 24 * 3600e3,
      nagMs: cfg.nagMs ?? 0,
      model: cfg.model || 'mock',
    };
    this.fullCfg = cfg;
    this.channelPollers = [];
    this.log = log;
    this.state = 'starting';
    this.startedAt = new Date().toISOString();
    this.lastHeartbeat = null;
    this.lastDreamAt = 0;
    this.lastNagAt = 0;
    this.busy = false;
    this.timers = [];
    this.server = null;
  }

  async fileLog(line) {
    const text = `${new Date().toISOString()} ${line}\n`;
    this.log(line);
    try {
      await fs.mkdir(configDir(this.env), { recursive: true });
      await fs.appendFile(logFile(this.env), text);
    } catch { /* log is best-effort */ }
  }

  async status() {
    const tasks = await loadQueue(this.env);
    const jobs = await loadCronJobs(this.env);
    const count = s => tasks.filter(t => t.status === s).length;
    return {
      state: this.state,
      pid: process.pid,
      startedAt: this.startedAt,
      model: this.cfg.model,
      workspace: workspaceDir(this.env),
      heartbeatMs: this.cfg.heartbeatMs,
      lastHeartbeat: this.lastHeartbeat,
      queue: { pending: count('pending'), running: count('running'), done: count('done'), failed: count('failed') },
      cronJobs: jobs.length,
      channels: enabledChannels(this.fullCfg, this.env),
      profiles: ['default', ...listProfiles(this.fullCfg).map(p => p.name)],
      recentTasks: tasks.slice(-20).reverse(),
    };
  }

  async writeStatus() {
    const status = await this.status();
    await fs.mkdir(configDir(this.env), { recursive: true });
    await fs.writeFile(statusFile(this.env), JSON.stringify(status, null, 2));
    await fs.writeFile(path.join(workspaceDir(this.env), 'dashboard.html'), dashboardHtml(status));
    return status;
  }

  async notify(text) {
    if (!this.cfg.notifyWebhook) return;
    try {
      await fetch(this.cfg.notifyWebhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, source: 'mochibuff-heartbeat' }),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) { await this.fileLog(`notify webhook failed: ${e.message}`); }
  }

  // One heartbeat: run the checklist through the agent. HEARTBEAT_OK
  // means stay quiet; anything else is recorded + notified.
  async heartbeat(now = new Date()) {
    const items = await loadHeartbeat(this.env);
    if (!items.length) {
      this.lastHeartbeat = { at: now.toISOString(), result: 'no checklist' };
      return this.lastHeartbeat;
    }
    const prompt = `Heartbeat check. Work through this checklist using tools where needed:\n` +
      items.map(i => `- ${i}`).join('\n') +
      `\nIf nothing needs attention, reply with exactly HEARTBEAT_OK and nothing else. ` +
      `Otherwise summarize what needs attention, briefly.`;
    let answer;
    try {
      answer = await this.runTask(prompt, 'heartbeat');
    } catch (e) {
      this.lastHeartbeat = { at: now.toISOString(), result: 'error: ' + e.message };
      await this.fileLog(`heartbeat error: ${e.message}`);
      return this.lastHeartbeat;
    }
    const quiet = /HEARTBEAT_OK/.test(answer);
    this.lastHeartbeat = { at: now.toISOString(), result: quiet ? 'ok' : answer.slice(0, 500) };
    if (quiet) {
      await this.fileLog('heartbeat ok');
    } else {
      await this.fileLog(`heartbeat attention: ${answer.slice(0, 200)}`);
      await appendDaily(`heartbeat: ${answer.slice(0, 300)}`, this.env, now);
      await this.notify(answer);
    }
    return this.lastHeartbeat;
  }

  async tickCron(now = new Date()) {
    const jobs = await loadCronJobs(this.env);
    const due = dueCronJobs(jobs, now);
    for (const job of due) {
      await enqueue(job.prompt, { source: `cron:${job.name}`, env: this.env, now });
      markCronRun(job, now);
      await this.fileLog(`cron due: ${job.name} -> queued, next ${job.nextRun}`);
    }
    if (due.length) await saveCronJobs(jobs, this.env);
    return due.length;
  }

  async tickInbox() {
    const dir = inboxDir(this.env);
    const names = (await fs.readdir(dir).catch(() => []))
      .filter(n => /\.(md|txt)$/i.test(n)).sort();
    let moved = 0;
    for (const name of names) {
      const file = path.join(dir, name);
      const text = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
      if (text) await enqueue(text, { source: `inbox:${name}`, env: this.env });
      await fs.mkdir(path.join(dir, 'done'), { recursive: true });
      await fs.rename(file, path.join(dir, 'done', `${Date.now()}-${name}`)).catch(() => {});
      moved++;
      await this.fileLog(`inbox: ${name} -> queued`);
    }
    return moved;
  }

  // Drain runnable tasks one at a time. Returns how many ran.
  async drainQueue() {
    if (this.busy) return 0;
    this.busy = true;
    let ran = 0;
    try {
      for (;;) {
        let tasks = await loadQueue(this.env);
        const task = nextTask(tasks);
        if (!task) break;
        task.status = 'running';
        await saveQueue(tasks, this.env);
        await this.fileLog(`task ${task.id} (${task.source}): ${task.prompt.slice(0, 80)}`);
        try {
          const answer = await this.runTask(task.prompt, task.source, task.meta || {});
          if (task.meta?.channel && task.meta?.target != null) {
            await sendChannelMessage(task.meta.channel, this.fullCfg,
              task.meta.target, answer, { replyTo: task.meta.replyTo })
              .catch(e => this.fileLog(`channel reply failed: ${e.message}`));
          }
          tasks = await loadQueue(this.env);
          const t = tasks.find(x => x.id === task.id) || task;
          completeTask(t, answer);
          await appendDaily(`task done (${task.source}): ${task.prompt.slice(0, 80)}`, this.env);
        } catch (e) {
          tasks = await loadQueue(this.env);
          const t = tasks.find(x => x.id === task.id) || task;
          failTask(t, e, { maxAttempts: this.cfg.maxAttempts, backoffMs: this.cfg.backoffMs });
          await this.fileLog(`task ${task.id} failed (attempt ${t.attempts}): ${e.message}`);
        }
        await saveQueue(pruneQueue(tasks), this.env);
        ran++;
      }
    } finally {
      this.busy = false;
    }
    return ran;
  }

  async tick(now = new Date()) {
    await this.tickCron(now);
    await this.tickInbox();
    await this.drainQueue();
    const pomo = await checkPomo(this.env, now).catch(() => null);
    if (pomo) {
      await this.fileLog(`pomodoro done: ${pomo.label} (${pomo.minutes}m)`);
      await appendDaily(`pomodoro done: ${pomo.label}`, this.env, now);
      await this.notify(`🍅 pomodoro done: ${pomo.label} (${pomo.minutes}分)`);
    }
    // Strange resident behaviours, only while idle: dreaming over old
    // sessions, and (opt-in) unsolicited refactor proposals.
    if (!this.busy && this.cfg.dreamMs > 0 && now - this.lastDreamAt >= this.cfg.dreamMs) {
      this.lastDreamAt = now.getTime();
      const d = await dream(this.env, now).catch(() => null);
      if (d) await this.fileLog(`dreamed over ${d.sessions} sessions -> ${d.file}`);
    }
    if (!this.busy && this.cfg.nagMs > 0 && now - this.lastNagAt >= this.cfg.nagMs) {
      this.lastNagAt = now.getTime();
      const n = await nag(this.root, this.env, now).catch(() => null);
      if (n) await this.fileLog(`nag: ${n.findings.length} suggestions -> ${n.file}`);
    }
    await this.writeStatus();
  }

  authorized(req) {
    if (!this.cfg.token) return true;
    return req.headers.authorization === `Bearer ${this.cfg.token}`
      || req.headers['x-mochibuff-token'] === this.cfg.token;
  }

  async handleHttp(req, res) {
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': type });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/') {
      return send(200, dashboardHtml(await this.status()), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && (url.pathname === '/status' || url.pathname === '/health')) {
      return send(200, await this.status());
    }
    if (req.method === 'GET' && url.pathname === '/ui') {
      return send(200, controlUiHtml(), 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      if (!this.authorized(req)) return send(401, { error: 'unauthorized' });
      return send(200, redactConfig(this.fullCfg));
    }
    if (req.method === 'GET' && url.pathname === '/api/logs') {
      if (!this.authorized(req)) return send(401, { error: 'unauthorized' });
      const text = await fs.readFile(logFile(this.env), 'utf8').catch(() => '');
      return send(200, { lines: text.split('\n').filter(Boolean).slice(-200) });
    }
    if (req.method === 'GET' && url.pathname === '/api/tasks') {
      if (!this.authorized(req)) return send(401, { error: 'unauthorized' });
      return send(200, { tasks: (await loadQueue(this.env)).slice(-50).reverse() });
    }
    if (req.method !== 'POST') return send(404, { error: 'not found' });
    if (!this.authorized(req)) return send(401, { error: 'unauthorized' });
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1e6) return send(413, { error: 'too large' });
    }
    const rawBody = body;
    let data = {};
    try { data = JSON.parse(body || '{}'); } catch { data = { text: body }; }
    if (url.pathname === '/message' || url.pathname === '/tasks') {
      const text = String(data.text || data.prompt || '').trim();
      if (!text) return send(400, { error: 'text required' });
      const task = await enqueue(text, { source: url.pathname.slice(1), env: this.env });
      this.drainQueue().then(() => this.writeStatus()).catch(() => {});
      return send(202, { queued: true, id: task.id });
    }
    if (url.pathname === '/webhook') {
      // Generic webhook: turn whatever arrived into a task prompt.
      const text = String(data.text || data.prompt || data.message ||
        `A webhook arrived. Payload:\n${JSON.stringify(data, null, 2).slice(0, 3000)}\nDecide if anything needs doing and do it.`);
      const task = await enqueue(text, { source: 'webhook', env: this.env });
      this.drainQueue().then(() => this.writeStatus()).catch(() => {});
      return send(202, { queued: true, id: task.id });
    }
    if (url.pathname === '/api/chat') {
      const text = String(data.text || data.prompt || '').trim();
      if (!text) return send(400, { error: 'text required' });
      const profile = data.profile || routeProfile(this.fullCfg, { channel: 'control-ui' });
      try {
        const answer = await this.runTask(text, 'control-ui', { profile });
        return send(200, { answer, profile });
      } catch (e) { return send(500, { error: e.message }); }
    }
    if (url.pathname.startsWith('/channels/')) {
      const name = url.pathname.split('/')[2];
      const chanCfg = channelConfig(this.fullCfg, this.env)[name];
      if (!chanCfg) return send(404, { error: 'unknown channel' });
      if (name === 'line' && chanCfg.channelSecret &&
          !verifyLineSignature(chanCfg.channelSecret, rawBody, req.headers['x-line-signature'])) {
        return send(401, { error: 'bad line signature' });
      }
      const parsed = parseChannelEvent(name, data);
      if (parsed && !Array.isArray(parsed) && parsed.challenge) {
        return send(200, { challenge: parsed.challenge });
      }
      let queued = 0;
      for (const msg of parsed || []) {
        if (!senderAllowed(chanCfg, msg.senderId)) continue;
        const profile = routeProfile(this.fullCfg,
          { channel: name, senderId: msg.senderId });
        await enqueue(msg.text, {
          source: `channel:${name}`, env: this.env,
          meta: { channel: name, target: msg.target, replyTo: msg.replyTo,
            senderId: msg.senderId, profile },
        });
        queued++;
      }
      if (queued) this.drainQueue().then(() => this.writeStatus()).catch(() => {});
      return send(202, { queued });
    }
    if (url.pathname === '/heartbeat') {
      const result = await this.heartbeat();
      await this.writeStatus();
      return send(200, result);
    }
    return send(404, { error: 'not found' });
  }

  async start() {
    await ensureWorkspace(this.env);
    await fs.mkdir(configDir(this.env), { recursive: true });
    await fs.writeFile(pidFile(this.env), String(process.pid));
    this.server = http.createServer((req, res) =>
      this.handleHttp(req, res).catch(e => { res.writeHead(500); res.end(String(e.message)); }));
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.cfg.port, this.cfg.host, resolve);
    });
    this.state = 'running';
    const every = (ms, fn) => {
      const t = setInterval(() => fn().catch(e => this.fileLog('tick error: ' + e.message)), ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.cfg.tickMs, () => this.tick());
    if (this.cfg.heartbeatMs > 0) every(this.cfg.heartbeatMs, async () => {
      await this.heartbeat();
      await this.writeStatus();
    });
    if (enabledChannels(this.fullCfg, this.env).includes('telegram')) {
      const poller = new TelegramPoller(this.fullCfg, async msg => {
        const profile = routeProfile(this.fullCfg,
          { channel: 'telegram', senderId: msg.senderId });
        await enqueue(msg.text, {
          source: 'channel:telegram', env: this.env,
          meta: { channel: 'telegram', target: msg.target,
            replyTo: msg.replyTo, senderId: msg.senderId, profile },
        });
        this.drainQueue().then(() => this.writeStatus()).catch(() => {});
        return null; // reply is sent by drainQueue when the task finishes
      });
      this.channelPollers.push(poller);
      poller.run(line => this.fileLog(line)).catch(() => {});
      await this.fileLog('telegram channel polling started');
    }
    await this.fileLog(`gateway up on http://${this.cfg.host}:${this.cfg.port} (pid ${process.pid}, heartbeat ${this.cfg.heartbeatMs / 1000}s)`);
    await this.tick();
    return this;
  }

  async stop() {
    this.state = 'stopped';
    for (const p of this.channelPollers) p.stop();
    this.channelPollers = [];
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.server) await new Promise(r => this.server.close(r));
    this.server = null;
    try {
      if (parseInt(await fs.readFile(pidFile(this.env), 'utf8'), 10) === process.pid) {
        await fs.unlink(pidFile(this.env));
      }
    } catch { /* already gone */ }
    await this.fileLog('gateway stopped');
  }
}

// Detached start for `mochibuff daemon start`: re-exec this CLI with
// `daemon run`, stdio to the log file, survive the parent exiting.
// On Termux pair it with Termux:Boot (examples/termux/), on Linux with
// the systemd user unit (examples/systemd/) for restart-on-boot.
export async function startDetached({ env = process.env, root = process.cwd(), extraArgs = [] } = {}) {
  const existing = await daemonPid(env);
  if (existing) return { pid: existing, already: true };
  await fs.mkdir(configDir(env), { recursive: true });
  const log = await fs.open(logFile(env), 'a');
  const child = spawn(process.execPath,
    [process.argv[1], 'daemon', 'run', ...extraArgs],
    { cwd: root, env, detached: true, stdio: ['ignore', log.fd, log.fd] });
  child.unref();
  await log.close();
  // Wait briefly for the pidfile so callers can report a real pid.
  for (let i = 0; i < 50; i++) {
    const pid = await daemonPid(env);
    if (pid) return { pid, already: false };
    await new Promise(r => setTimeout(r, 100));
  }
  return { pid: child.pid, already: false };
}

export async function stopDaemon(env = process.env) {
  const pid = await daemonPid(env);
  if (!pid) return false;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50; i++) {
    if (!(await daemonPid(env))) return true;
    await new Promise(r => setTimeout(r, 100));
  }
  process.kill(pid, 'SIGKILL');
  return true;
}
