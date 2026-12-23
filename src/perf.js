// Performance features: repo map, BM25 code search, self-verification,
// model routing with fallback, response/tool caching, eval harness.
// All local, dependency-free, Termux-friendly. The point is simple:
// give the model the right context first, verify edits immediately,
// spend expensive tokens only where they matter, never pay twice.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { configDir } from './config.js';

const execAsync = promisify(exec);
const shellOpt = () => (process.env.SHELL ? { shell: process.env.SHELL } : {});
const SKIP = new Set(['.git', 'node_modules', '.mochibuff', 'dist', 'build', '__pycache__']);
const TEXT_EXT = /\.(js|mjs|cjs|ts|tsx|jsx|py|rs|go|c|h|cpp|hpp|java|rb|php|sh|md|json|toml|yaml|yml|html|css)$/i;

export async function walkFiles(root, { maxFiles = 2000 } = {}) {
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 8 || out.length >= maxFiles) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else out.push(path.relative(root, p));
    }
  };
  await walk(root, 0);
  return out.sort();
}

// ---- repo map (aider-style): files + top symbols, ranked, capped ----
const SYMBOL_RES = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:export\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/gm,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm,
  /^\s*(?:pub\s+)?(?:fn|struct|enum|trait|impl)\s+([A-Za-z_]\w*)/gm,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/gm,
  /^#{1,3}\s+(.+)$/gm, // markdown headings
];

export function extractSymbols(text, max = 12) {
  const seen = [];
  for (const re of SYMBOL_RES) {
    for (const m of text.matchAll(re)) {
      const name = m[1].trim().slice(0, 60);
      if (name && !seen.includes(name)) seen.push(name);
      if (seen.length >= max) return seen;
    }
  }
  return seen;
}

export async function buildRepoMap(root, { maxChars = 4000, maxFiles = 400 } = {}) {
  const files = (await walkFiles(root)).filter(f => TEXT_EXT.test(f));
  const entries = [];
  for (const rel of files.slice(0, maxFiles)) {
    const text = await fs.readFile(path.join(root, rel), 'utf8').catch(() => '');
    if (!text || text.length > 512 * 1024) continue;
    const symbols = extractSymbols(text);
    const lines = text.split('\n').length;
    // Rank: symbol-rich, reasonably sized, shallow files first.
    const score = symbols.length * 3 + Math.min(lines / 50, 10) - rel.split('/').length;
    entries.push({ path: rel, lines, symbols, score });
  }
  entries.sort((a, b) => b.score - a.score);
  const lines = ['# Repository map (auto-generated, ranked)'];
  let used = lines[0].length;
  for (const e of entries) {
    const line = `- ${e.path} (${e.lines} lines)` +
      (e.symbols.length ? `: ${e.symbols.join(', ')}` : '');
    if (used + line.length > maxChars) break;
    lines.push(line); used += line.length + 1;
  }
  if (entries.length > lines.length - 1) {
    lines.push(`- …and ${entries.length - (lines.length - 1)} more files (use list_files/glob)`);
  }
  return { text: lines.join('\n'), files: entries.length };
}

// ---- BM25 local code search -------------------------------------------
export function tokenize(text) {
  const lower = String(text).toLowerCase();
  const latin = lower.match(/[a-z][a-z0-9_]{1,}/g) || [];
  const cjk = lower.match(/[ぁ-んァ-ヶ一-龠]+/g) || [];
  const bigrams = [];
  for (const run of cjk) {
    if (run.length === 1) bigrams.push(run);
    for (let i = 0; i + 1 < run.length; i++) bigrams.push(run.slice(i, i + 2));
  }
  // Split camelCase / snake_case identifiers into parts too.
  const parts = [];
  for (const w of latin) {
    parts.push(w);
    for (const p of w.split('_')) if (p.length > 1 && p !== w) parts.push(p);
  }
  return [...parts, ...bigrams];
}

export class Bm25Index {
  constructor() { this.docs = []; this.df = new Map(); this.avgLen = 0; }
  add(id, text) {
    const tokens = tokenize(text);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const t of tf.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.docs.push({ id, text, tf, len: tokens.length });
    this.avgLen = this.docs.reduce((a, d) => a + d.len, 0) / this.docs.length;
  }
  search(query, k = 5) {
    const terms = [...new Set(tokenize(query))];
    const N = this.docs.length;
    if (!N || !terms.length) return [];
    const scored = this.docs.map(doc => {
      let score = 0;
      for (const t of terms) {
        const tf = doc.tf.get(t) || 0;
        if (!tf) continue;
        const idf = Math.log(1 + (N - (this.df.get(t) || 0) + 0.5) / ((this.df.get(t) || 0) + 0.5));
        score += idf * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * doc.len / (this.avgLen || 1)));
      }
      return { id: doc.id, score, text: doc.text };
    }).filter(d => d.score > 0).sort((a, b) => b.score - a.score);
    return scored.slice(0, k).map(({ id, score, text }) => {
      const hitLine = text.split('\n').find(l =>
        terms.some(t => l.toLowerCase().includes(t))) || '';
      return { id, path: id, score: Math.round(score * 100) / 100, snippet: hitLine.trim().slice(0, 160) };
    });
  }
}

export async function searchCode(root, query, k = 5) {
  const index = new Bm25Index();
  const files = (await walkFiles(root)).filter(f => TEXT_EXT.test(f));
  for (const rel of files.slice(0, 1000)) {
    const text = await fs.readFile(path.join(root, rel), 'utf8').catch(() => '');
    if (text && text.length <= 512 * 1024) index.add(rel, text);
  }
  return index.search(query, k);
}

// Relevant-file context auto-attached to a prompt: top BM25 hits with
// short excerpts, capped so it helps instead of flooding.
export async function relevantContext(root, prompt, { k = 3, maxChars = 3000 } = {}) {
  const hits = await searchCode(root, prompt, k).catch(() => []);
  if (!hits.length) return '';
  const parts = ['# Possibly relevant files (BM25 over the repo; verify before trusting)'];
  let used = parts[0].length;
  for (const hit of hits) {
    const text = await fs.readFile(path.join(root, hit.path), 'utf8').catch(() => '');
    const excerpt = text.split('\n').slice(0, 40).join('\n').slice(0, 900);
    const block = `## ${hit.path} (score ${hit.score})\n${excerpt}`;
    if (used + block.length > maxChars) break;
    parts.push(block); used += block.length + 2;
  }
  return parts.length > 1 ? parts.join('\n\n') : '';
}

// ---- self-verification: syntax check + project test/lint commands ----
export async function syntaxCheck(root, rel) {
  const file = path.join(root, rel);
  const cmd = /\.(js|mjs|cjs)$/.test(rel) ? `node --check ${JSON.stringify(file)}`
    : /\.py$/.test(rel) ? `python3 -m py_compile ${JSON.stringify(file)}`
    : /\.json$/.test(rel) ? `node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" ${JSON.stringify(file)}`
    : null;
  if (!cmd) return null;
  try {
    await execAsync(cmd, { cwd: root, timeout: 30000, ...shellOpt() });
    return { ok: true, command: cmd, output: '' };
  } catch (e) {
    return { ok: false, command: cmd, output: String(e.stderr || e.stdout || e.message).slice(0, 2000) };
  }
}

export async function detectVerifyCommands(root) {
  const commands = [];
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
    for (const name of ['test', 'lint', 'typecheck', 'build']) {
      if (pkg.scripts?.[name]) commands.push({ name, command: `npm run ${name} --silent` });
    }
  } catch { /* no package.json */ }
  try {
    const mk = await fs.readFile(path.join(root, 'Makefile'), 'utf8');
    if (/^test:/m.test(mk)) commands.push({ name: 'make test', command: 'make test' });
  } catch { /* no Makefile */ }
  try {
    await fs.stat(path.join(root, 'pyproject.toml'));
    commands.push({ name: 'pytest', command: 'python3 -m pytest -q' });
  } catch { /* not python */ }
  return commands;
}

export async function runVerify(root, { only = null, timeoutMs = 180000 } = {}) {
  let commands = await detectVerifyCommands(root);
  if (only) commands = commands.filter(c => only.includes(c.name));
  const results = [];
  for (const c of commands) {
    const started = Date.now();
    try {
      const { stdout, stderr } = await execAsync(c.command,
        { cwd: root, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, ...shellOpt() });
      results.push({ ...c, ok: true, ms: Date.now() - started,
        output: (stdout + stderr).slice(-2000) });
    } catch (e) {
      results.push({ ...c, ok: false, ms: Date.now() - started,
        output: String((e.stdout || '') + (e.stderr || '') || e.message).slice(-3000) });
    }
  }
  return { ok: results.every(r => r.ok), results };
}

// ---- caches -------------------------------------------------------------
const hashKey = value => crypto.createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');

// Read-only tool results, cached in memory; any mutating tool clears it
// (files may have changed under the cached answers).
export class ToolCache {
  constructor({ ttlMs = 60000 } = {}) { this.ttlMs = ttlMs; this.map = new Map(); this.hits = 0; }
  get(name, args) {
    const hit = this.map.get(hashKey({ name, args }));
    if (!hit || Date.now() - hit.at > this.ttlMs) return null;
    this.hits++;
    return hit.value;
  }
  set(name, args, value) {
    this.map.set(hashKey({ name, args }), { value, at: Date.now() });
  }
  invalidate() { this.map.clear(); }
}

// Whole-response cache on disk for identical (model, messages, tools)
// requests — compaction summaries, eval reruns, repeated questions.
export class ResponseCache {
  constructor(env = process.env, { ttlMs = 24 * 3600e3 } = {}) {
    this.dir = path.join(configDir(env), 'cache');
    this.ttlMs = ttlMs;
    this.hits = 0;
  }
  key(model, messages, tools) { return hashKey({ model, messages, tools }); }
  async get(model, messages, tools) {
    const file = path.join(this.dir, this.key(model, messages, tools) + '.json');
    try {
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > this.ttlMs) return null;
      this.hits++;
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch { return null; }
  }
  async set(model, messages, tools, data) {
    try {
      await fs.mkdir(this.dir, { recursive: true });
      await fs.writeFile(path.join(this.dir, this.key(model, messages, tools) + '.json'),
        JSON.stringify(data));
    } catch { /* cache is best-effort */ }
  }
}

// Wrap any client with the response cache. Streaming requests bypass
// the cache (deltas cannot be replayed honestly); non-streaming
// identical requests are served from disk.
export function cachedClient(client, cache) {
  if (!cache) return client;
  return {
    isMock: client.isMock, model: client.model,
    async chat(messages, opts = {}) {
      if (opts.onDelta) return client.chat(messages, opts);
      const hit = await cache.get(client.model, messages, opts.tools?.map(t => t.function.name));
      if (hit) return hit;
      const data = await client.chat(messages, opts);
      await cache.set(client.model, messages, opts.tools?.map(t => t.function.name), data);
      return data;
    },
  };
}

// ---- model routing: cheap for easy, strong for hard, fallback on error -
const HARD_HINTS = /refactor|architect|design|debug|why|complex|migrate|security|performance|optimi[sz]e|設計|リファクタ|デバッグ|なぜ|複雑|移行|最適化/gi;

export function classifyTask(prompt) {
  const text = String(prompt);
  let score = 0;
  if (text.length > 400) score += 2;
  else if (text.length > 120) score += 1;
  score += Math.min(3, (text.match(HARD_HINTS) || []).length);
  if ((text.match(/\n/g) || []).length > 5) score += 1;
  if (/```/.test(text)) score += 1;
  return { score, tier: score >= 3 ? 'strong' : 'cheap' };
}

// clients: { cheap, strong } — either may be missing. Picks by the
// last user message; on API error falls back to the other tier once.
export class RouterClient {
  constructor({ cheap = null, strong = null } = {}) {
    this.cheap = cheap; this.strong = strong;
    this.model = (strong || cheap)?.model || 'router';
    this.isMock = !!(cheap?.isMock && strong?.isMock);
    this.lastTier = null;
    this.fallbacks = 0;
  }
  async chat(messages, opts = {}) {
    const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content || '';
    const { tier } = classifyTask(lastUser);
    const first = tier === 'strong' ? (this.strong || this.cheap) : (this.cheap || this.strong);
    const second = first === this.strong ? this.cheap : this.strong;
    this.lastTier = first === this.strong ? 'strong' : 'cheap';
    try {
      return await first.chat(messages, opts);
    } catch (e) {
      if (!second || second === first) throw e;
      this.fallbacks++;
      this.lastTier = second === this.strong ? 'strong' : 'cheap';
      return second.chat(messages, opts);
    }
  }
}

// ---- eval harness: measured success rate, not vibes --------------------
// Each task runs in a fresh temp workspace through the real agent loop;
// checks inspect files/answers afterwards. Mock tasks pass with the
// mock client; real tasks need a real model and measure it honestly.
import os from 'node:os';

export const EVAL_TASKS = [
  {
    name: 'list-workspace', mockOk: true,
    prompt: 'List the files in this workspace and tell me what you found.',
    setup: async root => fs.writeFile(path.join(root, 'hello.txt'), 'hi'),
    check: async (root, answer) => /hello\.txt/.test(answer),
  },
  {
    name: 'create-file', mockOk: false,
    prompt: 'Create a file named answer.txt containing exactly: mochibuff',
    setup: async () => {},
    check: async root =>
      (await fs.readFile(path.join(root, 'answer.txt'), 'utf8').catch(() => '')).trim() === 'mochibuff',
  },
  {
    name: 'fix-syntax', mockOk: false,
    prompt: 'main.js has a syntax error. Find and fix it so node --check passes.',
    setup: async root => fs.writeFile(path.join(root, 'main.js'), 'const x = ;\nconsole.log(x);\n'),
    check: async root => (await syntaxCheck(root, 'main.js'))?.ok === true,
  },
  {
    name: 'answer-from-code', mockOk: false,
    prompt: 'What does the function in calc.js return for add(2, 3)? Answer with just the number.',
    setup: async root => fs.writeFile(path.join(root, 'calc.js'),
      'export function add(a, b) { return a + b; }\n'),
    check: async (root, answer) => /\b5\b/.test(answer),
  },
];

// runOne({root, prompt}) -> {answer, usage?}; injected by the CLI so
// eval uses exactly the production agent loop and client.
export async function runEval({ runOne, mock = false, tasks = EVAL_TASKS } = {}) {
  const selected = mock ? tasks.filter(t => t.mockOk) : tasks;
  const results = [];
  for (const task of selected) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mochibuff-eval-'));
    const started = Date.now();
    let ok = false, error = null, answer = '';
    try {
      await task.setup(root);
      ({ answer } = await runOne({ root, prompt: task.prompt }));
      ok = !!(await task.check(root, answer || ''));
    } catch (e) { error = e.message; }
    results.push({ name: task.name, ok, ms: Date.now() - started, error });
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }
  const passed = results.filter(r => r.ok).length;
  return {
    results, passed, total: results.length,
    rate: results.length ? passed / results.length : 0,
    totalMs: results.reduce((a, r) => a + r.ms, 0),
  };
}

export function formatEval(report) {
  const lines = report.results.map(r =>
    `${r.ok ? '✔' : '✘'} ${r.name} (${(r.ms / 1000).toFixed(1)}s)${r.error ? ' — ' + r.error : ''}`);
  lines.push(`success ${report.passed}/${report.total} = ${Math.round(report.rate * 100)}%` +
    ` · total ${(report.totalMs / 1000).toFixed(1)}s`);
  return lines.join('\n');
}
