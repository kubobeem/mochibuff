// Configuration: defaults < ~/.config/mochibuff/config.json
//                < .mochibuff.json (project) < environment variables.
// Zero dependencies; everything is plain JSON so it works in Termux too.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: '',
  maxSteps: 25,
  contextTokens: 100000, // auto-compact threshold (estimated tokens)
  stream: true,
  apiRetries: 5,         // retry transient API failures (429 capacity, 5xx, network)
  apiRetryDelayMs: 2000, // first retry delay; doubles up to 30s, Retry-After wins
  mcpServers: {},        // { name: { command, args?, env? } }
  // Optional price table for /cost, USD per 1M tokens: { model: [in, out] }
  prices: {},
  // Gateway daemon (mochibuff daemon): HTTP API + heartbeat + cron.
  gateway: { host: '127.0.0.1', port: 18790, token: '', autoApprove: false },
  heartbeatMs: 30 * 60e3, // 0 disables the heartbeat
  notifyWebhook: '',      // POST {text} here when a heartbeat needs attention
  dreamMs: 24 * 3600e3,   // daemon re-reads old sessions and writes a dream diary (0 = never)
  nagMs: 0,               // unsolicited refactor proposals interval (0 = only on demand)
  repoMap: true,          // inject aider-style repo map into the system prompt
  autoContext: true,      // BM25 relevant-file excerpts attached per prompt
  verify: 'syntax',       // self-check after edits: 'off' | 'syntax' | 'test'
  cacheTtlMs: 24 * 3600e3, // response cache TTL (0 disables)
  models: {},             // routing: { cheap: '...', strong: '...' } same provider
  routing: true,          // pick cheap/strong by task difficulty, fallback on error
  channels: {},           // telegram/discord/slack/line adapters (see channels.js)
  profiles: {},           // named agent profiles (see profiles.js)
  routes: [],             // [{channel, sender?, profile}] sender routing
  defaultProfile: 'default',
  browser: {},            // { cdpUrl } Chrome DevTools Protocol endpoint
  search: {},             // { braveApiKey } else DuckDuckGo HTML
  sandbox: {},            // { mode: local|docker|podman|ssh, image, host, ... }
  embeddings: {},         // { baseUrl, apiKey, model } else local hash embedding
};

export function configDir(env = process.env) {
  if (env.MOCHIBUFF_HOME) return env.MOCHIBUFF_HOME;
  const xdg = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'mochibuff');
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export async function loadConfig({ root = process.cwd(), env = process.env } = {}) {
  const user = await readJson(path.join(configDir(env), 'config.json'));
  const project = await readJson(path.join(root, '.mochibuff.json'));
  const cfg = { ...DEFAULTS, ...(user || {}), ...(project || {}) };
  cfg.mcpServers = { ...(user?.mcpServers || {}), ...(project?.mcpServers || {}) };
  cfg.prices = { ...(user?.prices || {}), ...(project?.prices || {}) };
  cfg.models = { ...(user?.models || {}), ...(project?.models || {}) };
  cfg.gateway = { ...DEFAULTS.gateway, ...(user?.gateway || {}), ...(project?.gateway || {}) };
  for (const key of ['channels', 'profiles', 'browser', 'search', 'sandbox', 'embeddings']) {
    cfg[key] = { ...(user?.[key] || {}), ...(project?.[key] || {}) };
  }
  cfg.routes = project?.routes || user?.routes || [];
  if (env.MOCHIBUFF_BASE_URL) cfg.baseUrl = env.MOCHIBUFF_BASE_URL;
  if (env.MOCHIBUFF_MODEL) cfg.model = env.MOCHIBUFF_MODEL;
  if (env.MOCHIBUFF_API_RETRIES) cfg.apiRetries = Number(env.MOCHIBUFF_API_RETRIES);
  if (env.MOCHIBUFF_API_RETRY_DELAY_MS) cfg.apiRetryDelayMs = Number(env.MOCHIBUFF_API_RETRY_DELAY_MS);
  cfg.apiKey = env.MOCHIBUFF_API_KEY || env.OPENAI_API_KEY || cfg.apiKey || '';
  cfg.sources = {
    user: user ? path.join(configDir(env), 'config.json') : null,
    project: project ? path.join(root, '.mochibuff.json') : null,
  };
  return cfg;
}

// Project instruction files, Claude Code / opencode style. First hit wins
// per name, all found files are concatenated in this order.
export const INSTRUCTION_FILES = ['MOCHIBUFF.md', 'AGENTS.md', 'CLAUDE.md'];

export async function loadInstructions(root) {
  const parts = [];
  for (const name of INSTRUCTION_FILES) {
    try {
      const text = await fs.readFile(path.join(root, name), 'utf8');
      if (text.trim()) parts.push(`# Project instructions (${name})\n${text.trim()}`);
    } catch { /* not present */ }
  }
  // .mochibuff/instructions.md is also honoured.
  try {
    const text = await fs.readFile(path.join(root, '.mochibuff', 'instructions.md'), 'utf8');
    if (text.trim()) parts.push(`# Project instructions (.mochibuff/instructions.md)\n${text.trim()}`);
  } catch { /* not present */ }
  return parts.join('\n\n');
}
