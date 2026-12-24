import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runTool, globToRegExp, stripHtml } from '../src/tools.js';
import { diffPreview, diffStats } from '../src/diff.js';
import { estimateTokens, messagesTokens, trimMessages, compactHistory } from '../src/context.js';
import { saveSession, loadSession, listSessions } from '../src/session.js';
import { loadConfig, loadInstructions } from '../src/config.js';
import { loadAgents } from '../src/agents.js';
import { loadCustomCommands, expandCommand } from '../src/commands.js';
import { McpHub } from '../src/mcp.js';
import { runAgent, Usage } from '../src/agent.js';

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-'));

test('glob matching', async () => {
  const dir = await tmp();
  await fs.mkdir(path.join(dir, 'src/deep'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src/a.js'), '');
  await fs.writeFile(path.join(dir, 'src/deep/b.js'), '');
  await fs.writeFile(path.join(dir, 'README.md'), '');
  assert.equal(await runTool('glob', { pattern: 'src/*.js' }, dir), 'src/a.js');
  assert.match(await runTool('glob', { pattern: '**/*.js' }, dir), /deep\/b\.js/);
  assert.ok(globToRegExp('*.md').test('README.md'));
  assert.ok(!globToRegExp('*.md').test('src/a.md'));
});

test('edit_file refuses ambiguous replace, replace_all works', async () => {
  const dir = await tmp();
  await runTool('write_file', { path: 'a.txt', content: 'x x x' }, dir);
  assert.match(await runTool('edit_file', { path: 'a.txt', old_text: 'x', new_text: 'y' }, dir), /occurs 3 times/);
  assert.match(await runTool('edit_file', { path: 'a.txt', old_text: 'x', new_text: 'y', replace_all: true }, dir), /3 replacements/);
  assert.equal(await fs.readFile(path.join(dir, 'a.txt'), 'utf8'), 'y y y');
});

test('todo write/read roundtrip', async () => {
  const dir = await tmp();
  await runTool('todo_write', { todos: [{ content: 'one', status: 'done' }, { content: 'two' }] }, dir);
  const out = await runTool('todo_read', {}, dir);
  assert.match(out, /\[done\] one/);
  assert.match(out, /\[pending\] two/);
});

test('stripHtml removes tags and scripts', () => {
  assert.equal(stripHtml('<p>hi<script>evil()</script> &amp; bye</p>'), 'hi & bye');
});

test('unified diff has hunks and stats', () => {
  const old = Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n');
  const neu = old.replace('line10', 'LINE10');
  const d = diffPreview(old, neu, 'f.txt');
  assert.match(d, /@@ -\d+ \+\d+ @@/);
  assert.match(d, /-line10/);
  assert.match(d, /\+LINE10/);
  assert.ok(!d.includes('line0\n'), 'context is trimmed');
  assert.deepEqual(diffStats(old, neu), { added: 1, removed: 1 });
});

test('token estimate and trim keep system + last turn', () => {
  assert.ok(estimateTokens('hello world') > 0);
  const messages = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 10; i++) {
    messages.push({ role: 'user', content: 'x'.repeat(400) });
    messages.push({ role: 'assistant', content: 'y'.repeat(400) });
  }
  const trimmed = trimMessages(messages, 300);
  assert.equal(trimmed[0].role, 'system');
  assert.ok(messagesTokens(trimmed) <= 300 + 250);
  assert.equal(trimmed.at(-1).content, 'y'.repeat(400));
});

test('compact falls back to extractive summary without a model', async () => {
  const messages = [{ role: 'system', content: 'sys' },
    { role: 'user', content: 'goal one' }, { role: 'assistant', content: 'did one' },
    { role: 'user', content: 'goal two' }, { role: 'assistant', content: 'did two' }];
  const { messages: out, compacted } = await compactHistory(messages, null);
  assert.ok(compacted);
  assert.match(out[1].content, /goal one/);
});

test('session save / list / load by prefix', async () => {
  const env = { MOCHIBUFF_HOME: await tmp() };
  await saveSession({ id: '20261223120000-abcd', cwd: '/x', model: 'mock',
    messages: [{ role: 'user', content: 'hello session' }] }, env);
  const list = await listSessions(env);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'hello session');
  const loaded = await loadSession('20261223', env);
  assert.equal(loaded.id, '20261223120000-abcd');
  const latest = await loadSession(null, env);
  assert.equal(latest.id, '20261223120000-abcd');
});

test('config layering: defaults < user < project < env', async () => {
  const home = await tmp();
  const root = await tmp();
  await fs.writeFile(path.join(home, 'config.json'),
    JSON.stringify({ model: 'user-model', maxSteps: 5, mcpServers: { a: { command: 'x' } } }));
  await fs.writeFile(path.join(root, '.mochibuff.json'),
    JSON.stringify({ model: 'project-model', mcpServers: { b: { command: 'y' } } }));
  const cfg = await loadConfig({ root, env: { MOCHIBUFF_HOME: home } });
  assert.equal(cfg.model, 'project-model');
  assert.equal(cfg.maxSteps, 5);
  assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ['a', 'b']);
  const cfg2 = await loadConfig({ root, env: { MOCHIBUFF_HOME: home, MOCHIBUFF_MODEL: 'env-model' } });
  assert.equal(cfg2.model, 'env-model');
});

test('instruction files are loaded', async () => {
  const root = await tmp();
  await fs.writeFile(path.join(root, 'AGENTS.md'), 'always run tests');
  const text = await loadInstructions(root);
  assert.match(text, /AGENTS\.md/);
  assert.match(text, /always run tests/);
});

test('custom agents and commands from .mochibuff/', async () => {
  const root = await tmp();
  await fs.mkdir(path.join(root, '.mochibuff/agents'), { recursive: true });
  await fs.mkdir(path.join(root, '.mochibuff/commands'), { recursive: true });
  await fs.writeFile(path.join(root, '.mochibuff/agents/docs.md'),
    '---\nname: docs\ndescription: Writes docs\ntools: read_file, grep\n---\nYou write documentation.');
  await fs.writeFile(path.join(root, '.mochibuff/commands/fix.md'),
    '# Fix an issue\nFix this: $ARGUMENTS');
  const agents = await loadAgents(root);
  assert.equal(agents.docs.description, 'Writes docs');
  assert.deepEqual(agents.docs.tools, ['read_file', 'grep']);
  assert.ok(agents.explore, 'builtins still present');
  const commands = await loadCustomCommands(root, { MOCHIBUFF_HOME: await tmp() });
  assert.equal(expandCommand(commands.fix, 'the bug'), '# Fix an issue\nFix this: the bug');
});

test('sub-agent delegation via task tool', async () => {
  const dir = await tmp();
  await fs.writeFile(path.join(dir, 'hello.txt'), 'hi');
  let calls = 0;
  const client = { isMock: true, async chat(messages) {
    calls++;
    if (calls === 1) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'task',
        arguments: JSON.stringify({ agent: 'explore', prompt: 'list files', description: 'explore' }) } }] } }] };
    if (calls === 2) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
      { id: 'c2', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] };
    if (calls === 3) return { choices: [{ message: { role: 'assistant', content: 'sub found hello.txt' } }] };
    const toolMsg = messages.filter(m => m.role === 'tool').at(-1);
    return { choices: [{ message: { role: 'assistant', content: `main got: ${toolMsg.content}` } }] };
  } };
  const logs = [];
  const { answer } = await runAgent({ client, root: dir, prompt: 'delegate', log: e => logs.push(e) });
  assert.match(answer, /sub found hello\.txt/);
  assert.ok(logs.some(l => l.type === 'subagent' && l.name === 'explore'));
});

test('usage tracking and cost', () => {
  const usage = new Usage();
  usage.add({ prompt_tokens: 1_000_000, completion_tokens: 500_000 });
  assert.equal(usage.cost({ m: [2, 4] }, 'm'), 4);
  assert.equal(usage.cost({}, 'm'), null);
});

test('MCP stdio client against a fake server', async () => {
  const dir = await tmp();
  const serverFile = path.join(dir, 'server.mjs');
  await fs.writeFile(serverFile, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') reply(msg.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '0' } });
  else if (msg.method === 'tools/list') reply(msg.id, { tools: [{ name: 'echo', description: 'echo back',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
  else if (msg.method === 'tools/call') reply(msg.id, { content: [{ type: 'text', text: 'echo: ' + msg.params.arguments.text }] });
});
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`);
  const hub = await new McpHub({ fake: { command: process.execPath, args: [serverFile] } }).start();
  try {
    assert.equal(hub.errors.length, 0);
    const schemas = hub.toolSchemas();
    assert.equal(schemas[0].function.name, 'mcp__fake__echo');
    assert.equal(await hub.callTool('mcp__fake__echo', { text: 'hi' }), 'echo: hi');
    assert.equal(await runTool('mcp__fake__echo', { text: 'yo' }, dir, { mcp: hub }), 'echo: yo');
  } finally { hub.stop(); }
});

test('streaming client accumulates SSE deltas and tool calls', async () => {
  const { OpenAIClient } = await import('../src/agent.js');
  const events = [
    { choices: [{ delta: { content: 'Hel' } }] },
    { choices: [{ delta: { content: 'lo' } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'grep', arguments: '{"pat' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'tern":"x"}' } }] } }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ];
  const body = events.map(e => `data: ${JSON.stringify(e)}\n`).join('') + 'data: [DONE]\n';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(body, { status: 200 });
  try {
    const client = new OpenAIClient({ baseUrl: 'http://x/v1', apiKey: 'k', model: 'm' });
    const deltas = [];
    const data = await client.chat([{ role: 'user', content: 'hi' }], { onDelta: t => deltas.push(t) });
    assert.equal(deltas.join(''), 'Hello');
    assert.equal(data.choices[0].message.content, 'Hello');
    assert.equal(data.choices[0].message.tool_calls[0].function.arguments, '{"pattern":"x"}');
    assert.equal(data.usage.prompt_tokens, 10);
  } finally { globalThis.fetch = originalFetch; }
});

test('client retries retryable capacity errors but not billing errors', async () => {
  const { OpenAIClient } = await import('../src/agent.js');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { code: 'no_provider_available', retryable: true } }), { status: 429 });
    }
    return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\ndata: [DONE]\n', { status: 200 });
  };
  try {
    const client = new OpenAIClient({
      baseUrl: 'http://x/v1', apiKey: 'k', model: 'm', apiRetries: 3, apiRetryDelayMs: 0,
    });
    const data = await client.chat([{ role: 'user', content: 'hi' }], { onDelta: () => {} });
    assert.equal(calls, 2);
    assert.equal(data.choices[0].message.content, 'OK');

    calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: { code: 'routed_model_billing_unsupported', retryable: false } }), { status: 403 });
    };
    await assert.rejects(
      client.chat([{ role: 'user', content: 'hi' }], { onDelta: () => {} }),
      /API 403/,
    );
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
