import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  encodePiCwd, parsePiSession, listPiSessions, importPiSession,
  exportToPi, detectPi, runPi, PI,
} from '../src/pi.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-pi-'));

const PI_SESSION = [
  { type: 'session', version: 3, id: 'pi-uuid-1', timestamp: '2026-12-23T00:00:00.000Z', cwd: '/proj' },
  { type: 'message', id: 'aaaa0001', parentId: null, timestamp: '2026-12-23T00:00:01.000Z',
    message: { role: 'user', content: 'fix the bug' } },
  { type: 'message', id: 'aaaa0002', parentId: 'aaaa0001', timestamp: '2026-12-23T00:00:02.000Z',
    message: { role: 'assistant', provider: 'anthropic', model: 'claude', stopReason: 'toolUse',
      content: [{ type: 'thinking', thinking: 'hmm' },
        { type: 'toolCall', id: 'call_9', name: 'bash', arguments: { command: 'ls' } }] } },
  { type: 'message', id: 'aaaa0003', parentId: 'aaaa0002', timestamp: '2026-12-23T00:00:03.000Z',
    message: { role: 'toolResult', toolCallId: 'call_9', toolName: 'bash',
      content: [{ type: 'text', text: 'file.txt' }], isError: false } },
  // abandoned branch off aaaa0001 — must not appear in the active path
  { type: 'message', id: 'bbbb0001', parentId: 'aaaa0001', timestamp: '2026-12-23T00:00:04.000Z',
    message: { role: 'user', content: 'abandoned branch prompt' } },
  { type: 'message', id: 'aaaa0004', parentId: 'aaaa0003', timestamp: '2026-12-23T00:00:05.000Z',
    message: { role: 'assistant', provider: 'anthropic', model: 'claude', stopReason: 'stop',
      content: [{ type: 'text', text: 'fixed it' }] } },
].map(e => JSON.stringify(e)).join('\n');

test('pi cwd encoding matches pi layout', () => {
  assert.equal(encodePiCwd('/home/dana/webapp'), '--home-dana-webapp--');
  assert.equal(encodePiCwd('/proj'), '--proj--');
});

test('parse pi session follows active branch, converts tool calls', () => {
  const { header, messages } = parsePiSession(PI_SESSION);
  assert.equal(header.id, 'pi-uuid-1');
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(messages[0].content, 'fix the bug');
  assert.equal(messages[1].tool_calls[0].function.name, 'bash');
  assert.equal(messages[2].tool_call_id, 'call_9');
  assert.equal(messages[3].content, 'fixed it');
  assert.ok(!JSON.stringify(messages).includes('abandoned'));
});

test('list + import pi sessions from agent dir', async () => {
  const agentDir = await tmp();
  const root = '/proj';
  const dir = path.join(agentDir, 'sessions', encodePiCwd(root));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, '2026-12-23T00-00-00-000Z_pi-uuid-1.jsonl'), PI_SESSION);
  const env = { PI_CODING_AGENT_DIR: agentDir };
  const list = await listPiSessions(root, env);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'fix the bug');
  const imported = await importPiSession(root, 'pi-uuid', env);
  assert.equal(imported.messages.length, 4);
});

test('export to pi round-trips through parse', async () => {
  const agentDir = await tmp();
  const env = { PI_CODING_AGENT_DIR: agentDir };
  const history = [
    { role: 'user', content: 'hello pi' },
    { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'grep', arguments: '{"pattern":"x"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'match' },
    { role: 'assistant', content: 'done' },
  ];
  const { file, id } = await exportToPi('/proj', history, env);
  assert.ok(file.includes(encodePiCwd('/proj')));
  const parsed = parsePiSession(await fs.readFile(file, 'utf8'));
  assert.equal(parsed.header.id, id);
  assert.equal(parsed.header.version, 3);
  assert.deepEqual(parsed.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(parsed.messages[0].content, 'hello pi');
  assert.equal(parsed.messages[1].tool_calls[0].function.name, 'grep');
  assert.equal(parsed.messages[3].content, 'done');
});

test('detect pi + delegate to a fake pi binary', async () => {
  const dir = await tmp();
  const fake = path.join(dir, 'pi');
  await fs.writeFile(fake, '#!/bin/sh\necho "pi answer: $2"\n');
  await fs.chmod(fake, 0o755);
  await fs.mkdir(path.join(dir, '.pi'), { recursive: true });
  await fs.writeFile(path.join(dir, '.pi', 'settings.json'), '{}');
  await fs.writeFile(path.join(dir, 'AGENTS.md'), 'shared instructions');
  const env = { PATH: dir, PI_CODING_AGENT_DIR: path.join(dir, 'agent') };
  const info = await detectPi(dir, env);
  assert.equal(info.binary, fake);
  assert.ok(info.projectSettings && info.agentsMd);
  assert.equal(await runPi('hello', { root: dir, binary: fake }), 'pi answer: hello');
});

test('pi constant is pi', () => {
  assert.ok(Math.abs(parseFloat(PI) - Math.PI) < 1e-15);
});
