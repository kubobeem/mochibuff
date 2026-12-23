import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildRepoMap, extractSymbols, Bm25Index, searchCode, relevantContext,
  syntaxCheck, detectVerifyCommands, runVerify, ToolCache, ResponseCache,
  cachedClient, classifyTask, RouterClient, runEval, formatEval,
} from '../src/perf.js';
import { runAgent, Usage } from '../src/agent.js';
import { pruneToolResults, importanceSummary } from '../src/context.js';

async function tmpRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-perf-'));
}

test('repo map ranks symbol-rich files and caps size', async () => {
  const root = await tmpRoot();
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'core.js'),
    'export function alpha() {}\nexport class Beta {}\nconst gamma = 1;\n');
  await fs.writeFile(path.join(root, 'notes.md'), '# Title\nhello\n');
  const map = await buildRepoMap(root, { maxChars: 500 });
  assert.match(map.text, /src\/core\.js/);
  assert.match(map.text, /alpha/);
  assert.ok(map.text.length <= 700);
  assert.ok(extractSymbols("def foo():\nclass Bar:\n").includes("foo"));
});

test('BM25 search finds the relevant file first', async () => {
  const root = await tmpRoot();
  await fs.writeFile(path.join(root, 'auth.js'),
    'export function loginUser(password) { return checkPassword(password); }\n');
  await fs.writeFile(path.join(root, 'render.js'),
    'export function drawCanvas(ctx) { ctx.fillRect(0, 0, 10, 10); }\n');
  const hits = await searchCode(root, 'password login', 2);
  assert.equal(hits[0].path, 'auth.js');
  const ctx = await relevantContext(root, 'fix the password login bug');
  assert.match(ctx, /auth\.js/);
  const idx = new Bm25Index();
  idx.add('a', '猫 猫 猫 犬');
  idx.add('b', '犬 犬 鳥');
  assert.equal(idx.search('猫')[0].id, 'a');
});

test('syntax check and verify commands', async () => {
  const root = await tmpRoot();
  await fs.writeFile(path.join(root, 'ok.js'), 'const x = 1;\n');
  await fs.writeFile(path.join(root, 'bad.js'), 'const x = ;\n');
  assert.equal((await syntaxCheck(root, 'ok.js')).ok, true);
  assert.equal((await syntaxCheck(root, 'bad.js')).ok, false);
  assert.equal(await syntaxCheck(root, 'README.md'), null);
  await fs.writeFile(path.join(root, 'package.json'),
    JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  assert.deepEqual((await detectVerifyCommands(root)).map(c => c.name), ['test']);
  const v = await runVerify(root);
  assert.equal(v.ok, true);
  assert.equal(v.results[0].name, 'test');
});

test('self-verification feeds syntax errors back for fixing', async () => {
  const root = await tmpRoot();
  let step = 0;
  const client = {
    model: 'fake',
    async chat(messages) {
      step++;
      if (step === 1) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'write_file',
          arguments: JSON.stringify({ path: 'x.js', content: 'const x = ;\n' }) } }] } }] };
      assert.match(messages.at(-1).content, /SELF-CHECK FAILED/);
      return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: 'c2', type: 'function', function: { name: 'write_file',
          arguments: JSON.stringify({ path: 'x.js', content: 'const x = 1;\n' }) } }] } }] };
    },
  };
  await assert.rejects(runAgent({
    client, root, prompt: 'write x.js', confirm: async () => true, maxSteps: 2,
  }), /max steps/);
  assert.equal(await fs.readFile(path.join(root, 'x.js'), 'utf8'), 'const x = 1;\n');
});

test('parallel read-only tools + tool cache', async () => {
  const root = await tmpRoot();
  await fs.writeFile(path.join(root, 'a.txt'), 'alpha');
  await fs.writeFile(path.join(root, 'b.txt'), 'beta');
  let step = 0;
  const client = {
    model: 'fake',
    async chat() {
      step++;
      if (step <= 2) return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: `c${step}a`, type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } },
        { id: `c${step}b`, type: 'function', function: { name: 'read_file', arguments: '{"path":"b.txt"}' } },
      ] } }] };
      return { choices: [{ message: { role: 'assistant', content: 'done' } }] };
    },
  };
  const usage = new Usage();
  const { answer } = await runAgent({ client, root, prompt: 'read', usage });
  assert.equal(answer, 'done');
  assert.equal(usage.cacheHits, 2);
  const cache = new ToolCache({ ttlMs: 1 });
  cache.set('read_file', { path: 'a' }, 'x');
  await new Promise(r => setTimeout(r, 5));
  assert.equal(cache.get('read_file', { path: 'a' }), null);
});

test('response cache serves identical requests from disk', async () => {
  const home = await tmpRoot();
  const cache = new ResponseCache({ MOCHIBUFF_HOME: home });
  let calls = 0;
  const inner = { model: 'm', async chat() { calls++; return { choices: [{ message: { content: 'hi' } }] }; } };
  const client = cachedClient(inner, cache);
  const msgs = [{ role: 'user', content: 'hello' }];
  await client.chat(msgs, { tools: [] });
  const again = await client.chat(msgs, { tools: [] });
  assert.equal(calls, 1);
  assert.equal(again.choices[0].message.content, 'hi');
  assert.equal(cache.hits, 1);
  await client.chat(msgs, { tools: [], onDelta: () => {} });
  assert.equal(calls, 2);
});

test('routing picks tier by difficulty and falls back on error', async () => {
  assert.equal(classifyTask('rename x to y').tier, 'cheap');
  assert.equal(classifyTask('refactor the architecture and debug why it is slow').tier, 'strong');
  const cheap = { model: 'cheap', async chat() { return { choices: [{ message: { content: 'cheap' } }] }; } };
  const strong = { model: 'strong', async chat() { throw new Error('API 500'); } };
  const router = new RouterClient({ cheap, strong });
  const easy = await router.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(easy.choices[0].message.content, 'cheap');
  assert.equal(router.lastTier, 'cheap');
  const hard = await router.chat([{ role: 'user', content: 'refactor and debug the complex design' }]);
  assert.equal(hard.choices[0].message.content, 'cheap');
  assert.equal(router.fallbacks, 1);
});

test('compaction keeps important lines, prunes old tool results', () => {
  const rest = [
    { role: 'user', content: 'please refactor src/core.js and never break the API' },
    { role: 'assistant', content: 'ok doing it now, some chatter here' },
    { role: 'tool', content: 'ERROR: test failed in src/core.js' },
    { role: 'assistant', content: 'more chatter '.repeat(50) },
  ];
  const summary = importanceSummary(rest, 400);
  assert.match(summary, /src\/core\.js/);
  assert.match(summary, /ERROR/);
  const messages = [
    { role: 'system', content: 's' },
    ...Array.from({ length: 6 }, (_, i) => ({ role: 'tool', content: 'x'.repeat(3000) + i })),
  ];
  const { messages: pruned, pruned: count } = pruneToolResults(messages, { keepRecent: 2 });
  assert.equal(count, 4);
  assert.ok(pruned[1].content.length < 3000);
  assert.equal(pruned.at(-1).content.length, 3001);
});

test('eval harness measures success rate', async () => {
  const report = await runEval({
    mock: true,
    runOne: async () => ({ answer: 'found hello.txt' }),
  });
  assert.equal(report.total, 1);
  assert.equal(report.rate, 1);
  assert.match(formatEval(report), /100%/);
  const failing = await runEval({
    tasks: [{ name: 'nope', mockOk: true, prompt: 'x', setup: async () => {}, check: async () => false }],
    runOne: async () => ({ answer: '' }),
  });
  assert.equal(failing.rate, 0);
});

test('usage summary has speed, per-model and cost', () => {
  const usage = new Usage();
  usage.add({ prompt_tokens: 1000, completion_tokens: 500 }, { model: 'm1', ms: 2000 });
  usage.add({ prompt_tokens: 100, completion_tokens: 50 }, { model: 'm2', ms: 500 });
  const text = usage.summary({ m1: [1, 2], m2: [0.1, 0.2] }, 'm1');
  assert.match(text, /tok\/s out/);
  assert.match(text, /m1: 1 req/);
  assert.match(text, /\$/);
});
