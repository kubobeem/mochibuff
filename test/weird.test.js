import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  omikuji, calendarInfo, haiku, moraCount, loadPet, feedPet, petStage, petMood,
  buryFile, listGraves, resurrect, sealCapsule, listCapsules, openCapsule,
  startPomo, pomoStatus, checkPomo, loadSoul, moodHint, dream, nag,
  sendLetter, listSentLetters,
} from '../src/weird.js';
import { saveSession } from '../src/session.js';
import { runTool, MUTATING } from '../src/tools.js';

async function tmpEnv() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-weird-'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-root-'));
  return { env: { MOCHIBUFF_HOME: home }, root };
}

test('omikuji is deterministic per date+seed and calendar is sane', () => {
  const now = new Date('2026-12-23T12:00:00');
  const a = omikuji({ now, seedText: 'abc123', files: ['src', 'README.md'] });
  const b = omikuji({ now, seedText: 'abc123', files: ['src', 'README.md'] });
  assert.deepEqual(a, b);
  assert.ok(a.fortune && a.luckyCommand && a.luckyFile);
  const cal = calendarInfo(now);
  assert.equal(cal.zodiac, '午'); // 2026
  assert.ok(['大安', '赤口', '先勝', '友引', '先負', '仏滅', null].includes(cal.rokuyo));
  assert.match(cal.greeting, /こんにちは/);
});

test('haiku makes three lines from text', () => {
  const h = haiku('fix the parser bug in the terminal renderer tonight');
  assert.equal(h.split('\n').length, 3);
  assert.equal(haiku('もち コード 夜'), haiku('もち コード 夜')); // deterministic
  assert.ok(moraCount('ターミナル') >= 4);
});

test('pet grows, evolves and gets lonely', async () => {
  const { env } = await tmpEnv();
  let pet = await loadPet(env);
  assert.equal(pet.xp, 0);
  const fed = await feedPet(60, env, new Date('2026-12-23T12:00:00'));
  assert.equal(fed.pet.xp, 60);
  assert.equal(fed.evolved, true);
  assert.equal(petStage(60).name, 'もち');
  assert.equal(petMood(fed.pet, new Date('2026-12-23T12:30:00')), 'ごきげん');
  assert.equal(petMood(fed.pet, new Date('2026-12-30T12:00:00')), 'すねてる');
  pet = await loadPet(env);
  assert.equal(pet.meals, 1);
});

test('graveyard buries and resurrects, refuses overwrite and escape', async () => {
  const { env, root } = await tmpEnv();
  await fs.writeFile(path.join(root, 'doomed.txt'), 'farewell');
  const entry = await buryFile(root, 'doomed.txt', env);
  await assert.rejects(fs.stat(path.join(root, 'doomed.txt')));
  assert.equal((await listGraves(env)).length, 1);
  assert.ok(entry.epitaph);
  await resurrect(root, entry.id, env);
  assert.equal(await fs.readFile(path.join(root, 'doomed.txt'), 'utf8'), 'farewell');
  assert.equal((await listGraves(env)).length, 0);
  await assert.rejects(buryFile(root, '../outside.txt', env), /escapes/);
  // delete_file tool goes through the graveyard, and is mutating
  assert.ok(MUTATING.has('delete_file'));
  const out = await runTool('delete_file', { path: 'doomed.txt' }, root, { env });
  assert.match(out, /buried/);
  assert.equal((await listGraves(env)).length, 1);
});

test('time capsule refuses early opening, opens on the day', async () => {
  const { env } = await tmpEnv();
  const sealed = await sealCapsule('未来の自分へ', '2027-01-01', env,
    { now: new Date('2026-12-23T00:00:00') });
  const list = await listCapsules(env, new Date('2026-12-23T00:00:00'));
  assert.equal(list[0].ready, false);
  await assert.rejects(
    openCapsule(sealed.id, env, { now: new Date('2026-12-24T00:00:00') }), /まだ開けられない/);
  const text = await openCapsule(sealed.id, env, { now: new Date('2027-01-02T00:00:00') });
  assert.equal(text, '未来の自分へ');
});

test('passphrase capsule needs the passphrase', async () => {
  const { env } = await tmpEnv();
  const sealed = await sealCapsule('secret', '2026-01-01', env, { passphrase: 'hunter2' });
  await assert.rejects(openCapsule(sealed.id, env, { passphrase: 'wrong' }), /開けられない/);
  assert.equal(await openCapsule(sealed.id, env, { passphrase: 'hunter2' }), 'secret');
});

test('pomodoro counts down and finishes exactly once', async () => {
  const { env } = await tmpEnv();
  const t0 = new Date('2026-12-23T12:00:00');
  await startPomo(25, 'deep work', env, t0);
  const mid = await pomoStatus(env, new Date('2026-12-23T12:10:00'));
  assert.equal(mid.done, false);
  assert.ok(mid.bgm);
  assert.equal(await checkPomo(env, new Date('2026-12-23T12:10:00')), null);
  const done = await checkPomo(env, new Date('2026-12-23T12:26:00'));
  assert.equal(done.label, 'deep work');
  assert.equal(await checkPomo(env, new Date('2026-12-23T12:27:00')), null);
});

test('soul loads and mood drifts with xp', async () => {
  const { env, root } = await tmpEnv();
  assert.equal(await loadSoul(root, env), '');
  await fs.writeFile(path.join(root, 'SOUL.md'), '皮肉屋だが味方。');
  assert.match(await loadSoul(root, env), /皮肉屋/);
  assert.match(await moodHint(env), /still new/);
  await feedPet(500, env);
  assert.match(await moodHint(env), /history/);
});

test('dream writes a diary from past sessions', async () => {
  const { env } = await tmpEnv();
  await saveSession({
    id: '20261223000000-abcd', cwd: '/tmp', model: 'mock',
    messages: [
      { role: 'user', content: 'fix the parser parser bug' },
      { role: 'assistant', content: null, tool_calls: [{ function: { name: 'grep' } }] },
      { role: 'user', content: 'fix the parser parser bug' },
    ],
  }, env);
  const d = await dream(env, new Date('2026-12-23T03:00:00'));
  assert.equal(d.sessions, 1);
  assert.ok(d.topics.includes('parser'));
  assert.match(d.diary, /夢日記/);
  assert.match(await fs.readFile(d.file, 'utf8'), /grep/);
});

test('nag proposes but never applies', async () => {
  const { env, root } = await tmpEnv();
  await fs.writeFile(path.join(root, 'messy.js'),
    'console.log(1)\n'.repeat(6) + '// TODO a\n// TODO b\n// FIXME c\n');
  const before = await fs.readFile(path.join(root, 'messy.js'), 'utf8');
  const n = await nag(root, env);
  assert.ok(n.findings.some(f => /console\.log/.test(f)));
  assert.ok(n.findings.some(f => /TODO/.test(f)));
  assert.equal(await fs.readFile(path.join(root, 'messy.js'), 'utf8'), before);
  assert.match(await fs.readFile(n.file, 'utf8'), /おせっかい/);
});

test('letters land in the other inbox and keep a copy', async () => {
  const { env, root } = await tmpEnv();
  const inbox = path.join(root, 'other-agent', 'inbox');
  const sent = await sendLetter(inbox, '元気？こっちは常駐してる。', env);
  const body = await fs.readFile(sent.deliveredTo, 'utf8');
  assert.match(body, /from: mochibuff/);
  assert.match(body, /元気/);
  assert.deepEqual(await listSentLetters(env), [sent.name]);
});
