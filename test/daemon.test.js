// Resident-agent features: cron, memory, skills, queue, gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseSchedule, nextCronRun, addCronJob, loadCronJobs, dueCronJobs, markCronRun } from '../src/cron.js';
import { ensureWorkspace, remember, loadMemory, searchMemory, extractMemories, loadHeartbeat, heartbeatFile, inboxDir } from '../src/memory.js';
import { loadSkills, saveSkill, matchSkills, skillIndex } from '../src/skills.js';
import { enqueue, loadQueue, nextTask, failTask } from '../src/queue.js';
import { Gateway } from '../src/daemon.js';

async function tmpEnv() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-test-'));
  return { MOCHIBUFF_HOME: home };
}

test('cron: parse human schedules and expressions', () => {
  assert.deepEqual(parseSchedule('every 30m'), { kind: 'interval', ms: 1800e3, label: 'every 30m' });
  assert.equal(parseSchedule('daily 07:00').expr, '0 7 * * *');
  assert.equal(parseSchedule('every day at 7:30').expr, '30 7 * * *');
  assert.equal(parseSchedule('mon 09:00').expr, '0 9 * * 1');
  assert.equal(parseSchedule('*/15 * * * *').kind, 'cron');
  assert.throws(() => parseSchedule('whenever lol'));
  assert.throws(() => parseSchedule('99 * * * *'));
});

test('cron: next run computation', () => {
  const from = new Date(2026, 11, 23, 6, 59, 30); // Wed 2026-12-23 06:59
  assert.equal(nextCronRun('0 7 * * *', from).getHours(), 7);
  assert.equal(nextCronRun('0 7 * * *', from).getDate(), 23);
  const monday = nextCronRun('0 9 * * 1', from);
  assert.equal(monday.getDay(), 1);
  assert.ok(monday > from);
  assert.equal(nextCronRun('*/15 * * * *', from).getMinutes(), 0); // 07:00
});

test('cron: add, due, mark run persists', async () => {
  const env = await tmpEnv();
  const now = new Date(2026, 11, 23, 7, 0);
  const job = await addCronJob({ schedule: 'every 30m', prompt: 'check build' }, env, now);
  assert.equal(job.nextRun, new Date(now.getTime() + 1800e3).toISOString());
  let jobs = await loadCronJobs(env);
  assert.equal(dueCronJobs(jobs, now).length, 0);
  assert.equal(dueCronJobs(jobs, new Date(now.getTime() + 1800e3)).length, 1);
  markCronRun(jobs[0], new Date(now.getTime() + 1800e3));
  assert.equal(jobs[0].runs, 1);
  assert.ok(new Date(jobs[0].nextRun) > new Date(now.getTime() + 1800e3));
});

test('memory: remember dedupes, load includes daily, search finds', async () => {
  const env = await tmpEnv();
  await ensureWorkspace(env);
  assert.equal(await remember('User prefers tabs over spaces', env), true);
  assert.equal(await remember('User prefers tabs over spaces', env), false);
  const loaded = await loadMemory(env);
  assert.match(loaded, /tabs over spaces/);
  const hits = await searchMemory('tabs spaces', env);
  assert.equal(hits.length, 1);
  assert.equal((await searchMemory('nonexistent-thing', env)).length, 0);
});

test('memory: extraction from conversation is conservative', () => {
  const facts = extractMemories([
    { role: 'user', content: 'remember that the deploy key lives in the vault' },
    { role: 'user', content: 'I prefer short answers' },
    { role: 'user', content: 'what is the weather' },
    { role: 'assistant', content: 'remember that I said this' },
  ]);
  assert.equal(facts.length, 2);
  assert.match(facts[0], /deploy key/);
});

test('skills: save, load, match, index', async () => {
  const env = await tmpEnv();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-proj-'));
  await saveSkill({ name: 'Deploy Blog', description: 'how to deploy the blog', body: 'Run make deploy.' }, env);
  const skills = await loadSkills(root, env);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, 'deploy-blog');
  assert.equal(matchSkills(skills, 'deploy')[0].name, 'deploy-blog');
  assert.match(skillIndex(skills), /deploy-blog/);
});

test('queue: enqueue, backoff, park after max attempts', async () => {
  const env = await tmpEnv();
  const task = await enqueue('do the thing', { source: 'test', env });
  let tasks = await loadQueue(env);
  assert.equal(nextTask(tasks).id, task.id);
  const now = new Date();
  failTask(tasks[0], new Error('boom'), { maxAttempts: 2, backoffMs: 1000, now });
  assert.equal(tasks[0].status, 'pending');
  assert.equal(nextTask(tasks, now), null); // backing off
  failTask(tasks[0], new Error('boom again'), { maxAttempts: 2, backoffMs: 1000, now });
  assert.equal(tasks[0].status, 'failed');
  assert.match(tasks[0].error, /boom again/);
});

test('gateway: HTTP message -> queue -> run -> status + dashboard', async () => {
  const env = await tmpEnv();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-proj-'));
  const seen = [];
  const gw = new Gateway({
    env, root,
    cfg: { gateway: { host: '127.0.0.1', port: 0 }, heartbeatMs: 0, tickMs: 60e3 },
    runTask: async prompt => { seen.push(prompt); return 'done: ' + prompt; },
  });
  await gw.start();
  try {
    const port = gw.server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/message`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello daemon' }),
    });
    assert.equal(res.status, 202);
    // drain is async after enqueue; poll status until done
    let status;
    for (let i = 0; i < 50; i++) {
      status = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
      if (status.queue.done === 1) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(status.queue.done, 1);
    assert.deepEqual(seen, ['hello daemon']);
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /mochibuff gateway/);
    assert.match(html, /hello daemon/);
  } finally { await gw.stop(); }
});

test('gateway: webhook token auth', async () => {
  const env = await tmpEnv();
  const gw = new Gateway({
    env, root: os.tmpdir(),
    cfg: { gateway: { host: '127.0.0.1', port: 0, token: 'sekrit' }, heartbeatMs: 0, tickMs: 60e3 },
    runTask: async () => 'ok',
  });
  await gw.start();
  try {
    const port = gw.server.address().port;
    const bad = await fetch(`http://127.0.0.1:${port}/webhook`, { method: 'POST', body: '{}' });
    assert.equal(bad.status, 401);
    const good = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: 'POST',
      headers: { authorization: 'Bearer sekrit', 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'from webhook' }),
    });
    assert.equal(good.status, 202);
  } finally { await gw.stop(); }
});

test('gateway: heartbeat quiet vs attention', async () => {
  const env = await tmpEnv();
  await ensureWorkspace(env);
  await fs.writeFile(heartbeatFile(env), '# HEARTBEAT\n- [ ] check the thing\n');
  assert.deepEqual(await loadHeartbeat(env), ['check the thing']);
  let answer = 'HEARTBEAT_OK';
  const gw = new Gateway({
    env, root: os.tmpdir(),
    cfg: { gateway: { port: 0 }, heartbeatMs: 0 },
    runTask: async () => answer,
  });
  assert.equal((await gw.heartbeat()).result, 'ok');
  answer = 'the build is broken';
  const loud = await gw.heartbeat();
  assert.match(loud.result, /build is broken/);
  assert.match(await loadMemory(env), /heartbeat: the build is broken/);
});

test('gateway: inbox drop and cron tick enqueue work', async () => {
  const env = await tmpEnv();
  await ensureWorkspace(env);
  const ran = [];
  const gw = new Gateway({
    env, root: os.tmpdir(),
    cfg: { gateway: { port: 0 }, heartbeatMs: 0 },
    runTask: async prompt => { ran.push(prompt); return 'ok'; },
  });
  await fs.writeFile(path.join(inboxDir(env), 'task1.md'), 'summarize the inbox');
  const past = new Date(Date.now() - 60e3);
  const job = await addCronJob({ schedule: 'every 30m', prompt: 'cron prompt' }, env, past);
  job.nextRun = past.toISOString();
  const { saveCronJobs } = await import('../src/cron.js');
  await saveCronJobs([job], env);
  await gw.tick();
  assert.ok(ran.includes('summarize the inbox'));
  assert.ok(ran.includes('cron prompt'));
  const tasks = await loadQueue(env);
  assert.equal(tasks.filter(t => t.status === 'done').length, 2);
  // inbox file moved to done/
  const done = await fs.readdir(path.join(inboxDir(env), 'done'));
  assert.equal(done.length, 1);
});

test('gateway: failing task retries then parks', async () => {
  const env = await tmpEnv();
  const gw = new Gateway({
    env, root: os.tmpdir(),
    cfg: { gateway: { port: 0 }, heartbeatMs: 0, maxAttempts: 2, backoffMs: 1 },
    runTask: async () => { throw new Error('always fails'); },
  });
  await enqueue('doomed', { env });
  await gw.drainQueue();
  await new Promise(r => setTimeout(r, 10));
  await gw.drainQueue();
  const tasks = await loadQueue(env);
  assert.equal(tasks[0].status, 'failed');
  assert.equal(tasks[0].attempts, 2);
});
