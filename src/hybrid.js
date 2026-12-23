// Hybrid memory search: BM25 keyword ranking fused with vector
// similarity (reciprocal rank fusion). Embeddings come from an
// OpenAI-compatible /embeddings endpoint when configured
// (config embeddings: {baseUrl, apiKey, model} or the main provider),
// otherwise a local feature-hashing embedding (token + char-bigram
// hashing, L2-normalised) so it works offline and in Termux.
import { Bm25Index, tokenize } from './perf.js';
import { workspaceDir } from './memory.js';
import fs from 'node:fs/promises';
import path from 'node:path';

export const HASH_DIM = 256;

// Deterministic local embedding: signed feature hashing over tokens
// and character bigrams. Not semantic magic, but it catches
// morphological variants BM25's exact terms miss.
export function hashEmbedding(text, dim = HASH_DIM) {
  const vec = new Float64Array(dim);
  const features = [...tokenize(text)];
  const lower = String(text).toLowerCase();
  for (let i = 0; i + 1 < lower.length; i++) features.push(lower.slice(i, i + 2));
  for (const f of features) {
    let h = 2166136261;
    for (let i = 0; i < f.length; i++) {
      h ^= f.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % dim;
    vec[idx] += (h & 0x8000) ? -1 : 1;
  }
  const norm = Math.sqrt(vec.reduce((a, v) => a + v * v, 0)) || 1;
  return [...vec].map(v => v / norm);
}

export function cosine(a, b) {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot;
}

// API embeddings, batched. Throws on HTTP error; caller falls back.
export async function apiEmbeddings(texts, cfg = {}, { fetchImpl = fetch } = {}) {
  const e = cfg.embeddings || {};
  const baseUrl = (e.baseUrl || cfg.baseUrl || '').replace(/\/$/, '');
  const apiKey = e.apiKey || cfg.apiKey || '';
  const model = e.model || 'text-embedding-3-small';
  if (!baseUrl) throw new Error('no embeddings baseUrl');
  const res = await fetchImpl(baseUrl + '/embeddings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, input: texts }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`embeddings HTTP ${res.status}`);
  const data = await res.json();
  return data.data.sort((a, b) => a.index - b.index).map(d => d.embedding);
}

export async function embedTexts(texts, cfg = {}, opts = {}) {
  if (cfg.embeddings?.model || cfg.embeddings?.baseUrl) {
    try { return { vectors: await apiEmbeddings(texts, cfg, opts), source: 'api' }; }
    catch { /* fall through to local */ }
  }
  return { vectors: texts.map(t => hashEmbedding(t)), source: 'hash' };
}

// Reciprocal rank fusion of two ranked id lists.
export function rrf(rankings, k = 60) {
  const scores = new Map();
  for (const ranking of rankings) {
    ranking.forEach((id, i) => {
      scores.set(id, (scores.get(id) || 0) + 1 / (k + i + 1));
    });
  }
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}

// docs: [{id, text, ...}] -> ranked docs with .score and .via
export async function hybridRank(query, docs, cfg = {}, { k = 5, fetchImpl } = {}) {
  if (!docs.length) return [];
  const bm25 = new Bm25Index();
  for (const d of docs) bm25.add(d.id, d.text);
  const bmHits = bm25.search(query, docs.length);
  const { vectors, source } = await embedTexts([query, ...docs.map(d => d.text)], cfg, { fetchImpl });
  const [queryVec, ...docVecs] = vectors;
  const vecRanking = docs
    .map((d, i) => ({ id: d.id, sim: cosine(queryVec, docVecs[i]) }))
    .sort((a, b) => b.sim - a.sim)
    .map(x => x.id);
  const fused = rrf([bmHits.map(h => h.id), vecRanking]);
  const byId = new Map(docs.map(d => [d.id, d]));
  return fused.slice(0, k).map(f => ({
    ...byId.get(f.id), score: Number(f.score.toFixed(4)), via: `bm25+${source}`,
  }));
}

// Hybrid search over long-term memory (MEMORY.md + daily notes),
// line-granular like searchMemory but ranked, not exact-term gated.
export async function hybridSearchMemory(query, cfg = {}, env = process.env, opts = {}) {
  const ws = workspaceDir(env);
  const files = [path.join(ws, 'MEMORY.md')];
  const dir = path.join(ws, 'memory');
  const names = (await fs.readdir(dir).catch(() => []))
    .filter(n => n.endsWith('.md')).sort().reverse();
  for (const n of names) files.push(path.join(dir, n));
  const docs = [];
  for (const file of files) {
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    text.split('\n').forEach((line, i) => {
      const t = line.trim().replace(/^-\s*/, '');
      if (t.length >= 4 && !t.startsWith('#')) {
        docs.push({ id: `${path.basename(file)}:${i}`, file: path.basename(file), line: t, text: t });
      }
    });
  }
  const hits = await hybridRank(query, docs, cfg, { k: opts.k || 10, fetchImpl: opts.fetchImpl });
  return hits.map(h => ({ file: h.file, line: h.line, score: h.score, via: h.via }));
}
