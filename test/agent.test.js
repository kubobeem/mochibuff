import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MockClient, runAgent } from '../src/agent.js';
import { runTool, diffPreview } from '../src/tools.js';

test('mock agent lists files end-to-end', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-'));
  await fs.writeFile(path.join(dir, 'hello.txt'), 'hi');
  const logs = [];
  const { answer } = await runAgent({ client: new MockClient(), root: dir, prompt: 'list', log: s => logs.push(s) });
  assert.match(answer, /hello\.txt/);
  assert.ok(logs.some(l => l.type==='tool' && l.name==='list_files'));
});
test('tools edit + path escape guard', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-'));
  await runTool('write_file', { path: 'a.txt', content: 'one\ntwo\n' }, dir);
  await runTool('edit_file', { path: 'a.txt', old_text: 'two', new_text: 'three' }, dir);
  assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'one\nthree\n');
  assert.match(await runTool('read_file', { path: '../secret' }, dir), /ERROR/);
});
test('diff preview shows +/- lines', () => {
  const d = diffPreview('a\nb\n', 'a\nc\n', 'x.txt');
  assert.match(d, /-b/); assert.match(d, /\+c/);
});
test('permission denial blocks write', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-'));
  const client = { step: 0, async chat() { this.step++;
    if (this.step === 1) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'x.txt', content: 'no' }) } }] } }] };
    return { choices: [{ message: { role: 'assistant', content: 'denied, ok' } }] }; } };
  const { answer } = await runAgent({ client, root: dir, prompt: 'write', confirm: async () => false, log: () => {} });
  assert.equal(answer, 'denied, ok');
  await assert.rejects(fs.stat(path.join(dir, 'x.txt')));
});

test('safePath rejects symlink escape, allows symlinked root', async () => {
  const { safePath } = await import('../src/safepath.js');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-'));
  const root = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  await fs.mkdir(root); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'secret.txt'), 'secret');
  await fs.symlink(outside, path.join(root, 'link'));
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
  // symlink dir / file pointing outside: rejected, incl. new files under it
  assert.throws(() => safePath(root, 'link/secret.txt'), /escapes/);
  assert.throws(() => safePath(root, 'link/new.txt'), /escapes/);
  assert.throws(() => safePath(root, 'file-link'), /escapes/);
  assert.match(await runTool('read_file', { path: 'link/secret.txt' }, root), /ERROR/);
  assert.match(await runTool('write_file', { path: 'link/evil.txt', content: 'x' }, root), /ERROR/);
  // plain .. escape still rejected; normal and not-yet-existing paths fine
  assert.throws(() => safePath(root, '../outside/secret.txt'), /escapes/);
  assert.equal(safePath(root, 'a/b.txt'), path.join(await fs.realpath(root), 'a', 'b.txt'));
  // root itself reached through a symlink / with trailing slash works
  const rootLink = path.join(base, 'ws-link');
  await fs.symlink(root, rootLink);
  await fs.writeFile(path.join(root, 'ok.txt'), 'ok');
  assert.equal(await runTool('read_file', { path: 'ok.txt' }, rootLink + '/'), '1\tok');
  assert.throws(() => safePath(rootLink, 'link/secret.txt'), /escapes/);
});
