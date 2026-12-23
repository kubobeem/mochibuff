// Browser control via Chrome DevTools Protocol, vision message
// building, and web search. Zero deps:
//   - CDP: HTTP /json endpoints + the global WebSocket (Node >= 22;
//     on older Node / Termux without it, browser tools report a clear
//     error instead of crashing). Point it at a Chrome started with
//     --remote-debugging-port=9222 (config browser.cdpUrl).
//   - Vision: build OpenAI-compatible image_url content parts from a
//     local file (data URL) or remote URL; describeImage() sends one
//     vision chat completion through the configured client.
//   - Search: Brave Search API when a key is configured, otherwise
//     DuckDuckGo's HTML endpoint parsed locally.
import fs from 'node:fs/promises';
import path from 'node:path';
import { stripHtml } from './tools.js';

export const cdpBase = (cfg = {}, env = process.env) =>
  (cfg.browser?.cdpUrl || env.MOCHIBUFF_CDP_URL || 'http://127.0.0.1:9222').replace(/\/$/, '');

export async function listBrowserTargets(cfg = {}, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(cdpBase(cfg) + '/json/list',
    { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status} — is Chrome running with --remote-debugging-port?`);
  const targets = await res.json();
  return targets.filter(t => t.type === 'page');
}

// Minimal CDP session over WebSocket: id-correlated request/response.
export class CdpSession {
  constructor(wsUrl, { WebSocketImpl = globalThis.WebSocket } = {}) {
    if (!WebSocketImpl) {
      throw new Error('browser control needs a global WebSocket (Node >= 22); ' +
        'on this runtime the browser tools are disabled');
    }
    this.ws = new WebSocketImpl(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', e => reject(new Error('CDP WebSocket error: ' + (e.message || 'connect failed'))), { once: true });
    });
    this.ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`));
      else p.resolve(msg.result);
    });
  }

  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} timed out`));
      }, 30000).unref?.();
    });
  }

  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

async function withPage(cfg, opts, fn) {
  const targets = await listBrowserTargets(cfg, opts);
  const target = targets.find(t => t.webSocketDebuggerUrl);
  if (!target) throw new Error('no debuggable page target in Chrome');
  const session = new CdpSession(target.webSocketDebuggerUrl, opts);
  try {
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    return await fn(session, target);
  } finally { session.close(); }
}

export async function browserNavigate(cfg, url, opts = {}) {
  return withPage(cfg, opts, async session => {
    const { frameId } = await session.send('Page.navigate', { url });
    // Give the page a moment to settle; load-event waiting needs
    // event plumbing, a short poll on readyState is enough here.
    for (let i = 0; i < 20; i++) {
      const r = await session.send('Runtime.evaluate',
        { expression: 'document.readyState', returnByValue: true }).catch(() => null);
      if (r?.result?.value === 'complete') break;
      await new Promise(r => setTimeout(r, 250));
    }
    const title = await session.send('Runtime.evaluate',
      { expression: 'document.title', returnByValue: true }).catch(() => null);
    return { frameId, url, title: title?.result?.value || '' };
  });
}

export async function browserText(cfg, opts = {}) {
  return withPage(cfg, opts, async session => {
    const r = await session.send('Runtime.evaluate', {
      expression: 'document.body ? document.body.innerText : ""',
      returnByValue: true,
    });
    return String(r.result?.value || '').slice(0, 20000);
  });
}

export async function browserEvaluate(cfg, expression, opts = {}) {
  return withPage(cfg, opts, async session => {
    const r = await session.send('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('page exception: ' +
        (r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown'));
    }
    const v = r.result?.value;
    return typeof v === 'string' ? v : JSON.stringify(v ?? null);
  });
}

// Screenshot to a PNG file under the workspace; returns the path.
export async function browserScreenshot(cfg, root, opts = {}) {
  return withPage(cfg, opts, async session => {
    const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
    const dir = path.join(root, '.mochibuff', 'screenshots');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `shot-${Date.now()}.png`);
    await fs.writeFile(file, Buffer.from(data, 'base64'));
    return file;
  });
}

// ---- vision ---------------------------------------------------------
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp' };

export async function imageContentPart(source, root = process.cwd()) {
  if (/^https?:\/\//.test(source)) {
    return { type: 'image_url', image_url: { url: source } };
  }
  const file = path.isAbsolute(source) ? source : path.join(root, source);
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!mime) throw new Error('unsupported image type: ' + source);
  const data = await fs.readFile(file);
  if (data.length > 8 * 1024 * 1024) throw new Error('image too large (>8MB)');
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${data.toString('base64')}` } };
}

export async function visionMessage(source, text, root) {
  return {
    role: 'user',
    content: [
      { type: 'text', text: text || 'Describe this image.' },
      await imageContentPart(source, root),
    ],
  };
}

// One-shot vision question through an OpenAI-compatible client.
export async function describeImage(client, source, question, root) {
  const msg = await visionMessage(source, question, root);
  const data = await client.chat([msg], { tools: [] });
  return data.choices?.[0]?.message?.content || '';
}

// ---- web search -------------------------------------------------------
export function parseDdgHtml(html, k = 5) {
  const out = [];
  const re = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>)?/g;
  for (const m of html.matchAll(re)) {
    let url = m[1].replace(/&amp;/g, '&');
    const uddg = url.match(/[?&]uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    out.push({ title: stripHtml(m[2]), url, snippet: stripHtml(m[3] || '') });
    if (out.length >= k) break;
  }
  return out;
}

export async function webSearch(query, cfg = {}, { fetchImpl = fetch, k = 5, env = process.env } = {}) {
  const braveKey = cfg.search?.braveApiKey || env.BRAVE_API_KEY || '';
  if (braveKey) {
    const res = await fetchImpl(
      `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${k}`,
      { headers: { 'x-subscription-token': braveKey, accept: 'application/json' },
        signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Brave search HTTP ${res.status}`);
    const data = await res.json();
    return (data.web?.results || []).slice(0, k).map(r => ({
      title: r.title, url: r.url, snippet: stripHtml(r.description || ''),
    }));
  }
  const res = await fetchImpl(
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    { headers: { 'user-agent': 'Mozilla/5.0 (compatible; mochibuff/0.6)' },
      signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`DuckDuckGo search HTTP ${res.status}`);
  return parseDdgHtml(await res.text(), k);
}
