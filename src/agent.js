// The agent loop: model <-> tools, with streaming, permission prompts,
// sub-agent delegation, MCP tools, usage tracking and auto-compaction.
import fs from 'node:fs/promises';
import path from 'node:path';
import { toolSchemas, runTool, MUTATING, READ_ONLY, diffPreview, safePath } from './tools.js';
import { syntaxCheck, runVerify, ToolCache } from './perf.js';
import { BUILTIN_AGENTS } from './agents.js';
import { messagesTokens, trimMessages, compactHistory, pruneToolResults } from './context.js';

export const SYSTEM = `You are mochibuff, a terminal coding agent in the style of Claude Code.
Work in small steps: inspect before editing, edit minimally, run tests after changes.
Use tools instead of guessing file contents. For multi-step work, keep a todo
list with todo_write. Delegate broad exploration or review to sub-agents with
the task tool when it saves context. Keep final answers short and concrete.
Never invent test results; report only what tools returned.`;

export class MockClient {
  constructor() { this.step = 0; this.isMock = true; this.model = 'mock'; }
  async chat(messages) {
    this.step++;
    if (this.step === 1) {
      return { choices: [{ message: { role: 'assistant', content: '', tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 100, completion_tokens: 20 } };
    }
    const files = messages.at(-1)?.content || '';
    return { choices: [{ message: { role: 'assistant',
      content: `Mock run OK. I listed the workspace via the list_files tool and got:\n${files.split('\n').slice(0, 10).join('\n')}\nSet MOCHIBUFF_API_KEY + MOCHIBUFF_BASE_URL + MOCHIBUFF_MODEL for a real model.` } }],
      usage: { prompt_tokens: 200, completion_tokens: 60 } };
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class OpenAIClient {
  constructor({ baseUrl, apiKey, model, stream = true, apiRetries = 5, apiRetryDelayMs = 2000 }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.stream = stream;
    this.apiRetries = Math.max(0, Number(apiRetries) || 0);
    this.apiRetryDelayMs = Math.max(0, Number(apiRetryDelayMs) || 0);
  }

  retryDelayMs(attempt, res = null) {
    const retryAfter = res?.headers?.get?.('retry-after');
    if (retryAfter) {
      const seconds = Number(retryAfter);
      const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
      if (ms > 0) return Math.min(ms, 60000);
    }
    return Math.min(this.apiRetryDelayMs * 2 ** attempt, 30000);
  }

  isRetryable(status, text) {
    try {
      const retryable = JSON.parse(text)?.error?.retryable;
      if (typeof retryable === 'boolean') return retryable;
    } catch { /* fall through to status */ }
    return RETRYABLE_STATUS.has(status);
  }

  // Retry transient provider failures (notably capacity 429s) before any
  // response body is consumed. Once streaming starts, never replay it:
  // deltas/tool calls could otherwise be duplicated.
  async request(body) {
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(this.baseUrl + '/chat/completions', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify(body),
        });
      } catch (err) {
        if (attempt >= this.apiRetries) throw err;
        await sleep(this.retryDelayMs(attempt));
        continue;
      }
      if (res.ok) return res;
      const text = await res.text();
      if (attempt >= this.apiRetries || !this.isRetryable(res.status, text)) {
        throw new Error(`API ${res.status}: ${text.slice(0, 500)}`);
      }
      await sleep(this.retryDelayMs(attempt, res));
    }
  }

  async chat(messages, { tools = toolSchemas, onDelta = null } = {}) {
    const body = { model: this.model, messages, tool_choice: 'auto' };
    if (tools?.length) body.tools = tools;
    else delete body.tool_choice;
    if (this.stream && onDelta) return this.chatStream(body, onDelta);
    const res = await this.request(body);
    return res.json();
  }

  // SSE streaming: accumulate content deltas (forwarded to onDelta) and
  // tool-call fragments (by index) into a normal completion object.
  async chatStream(body, onDelta) {
    const res = await this.request({ ...body, stream: true, stream_options: { include_usage: true } });
    const message = { role: 'assistant', content: '' };
    const calls = new Map();
    let usage = null;
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let event;
        try { event = JSON.parse(data); } catch { continue; }
        if (event.usage) usage = event.usage;
        const delta = event.choices?.[0]?.delta;
        if (!delta) continue;
        if (delta.content) { message.content += delta.content; onDelta(delta.content); }
        for (const tc of delta.tool_calls || []) {
          const cur = calls.get(tc.index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.function.name += tc.function.name;
          if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
          calls.set(tc.index, cur);
        }
      }
    }
    if (calls.size) message.tool_calls = [...calls.values()];
    return { choices: [{ message }], usage };
  }
}

export class Usage {
  constructor() {
    this.prompt = 0; this.completion = 0; this.requests = 0;
    this.ms = 0; this.byModel = {}; this.cacheHits = 0;
  }
  add(usage, { model = 'unknown', ms = 0 } = {}) {
    this.ms += ms;
    if (!usage) return;
    this.prompt += usage.prompt_tokens || 0;
    this.completion += usage.completion_tokens || 0;
    this.requests++;
    const m = this.byModel[model] ||= { prompt: 0, completion: 0, requests: 0, ms: 0 };
    m.prompt += usage.prompt_tokens || 0;
    m.completion += usage.completion_tokens || 0;
    m.requests++; m.ms += ms;
  }
  cost(prices, model) {
    // Per-model when we have the breakdown, else the flat total.
    let total = 0, priced = false;
    for (const [name, m] of Object.entries(this.byModel)) {
      const price = prices?.[name];
      if (price) { total += (m.prompt * price[0] + m.completion * price[1]) / 1e6; priced = true; }
    }
    if (priced) return total;
    const price = prices?.[model];
    return price ? (this.prompt * price[0] + this.completion * price[1]) / 1e6 : null;
  }
  summary(prices, model) {
    const secs = (this.ms / 1000).toFixed(1);
    const tps = this.ms > 0 && this.completion
      ? ` · ${(this.completion / (this.ms / 1000)).toFixed(0)} tok/s out` : '';
    const cost = this.cost(prices, model);
    const perModel = Object.entries(this.byModel)
      .map(([n, m]) => `${n}: ${m.requests} req, ${m.prompt}+${m.completion} tok, ${(m.ms / 1000).toFixed(1)}s`)
      .join('\n');
    return `requests ${this.requests} · prompt ${this.prompt} tok · completion ${this.completion} tok` +
      ` · ${secs}s in API${tps}` +
      (cost != null ? ` · ~$${cost.toFixed(4)}` : ' · (set prices in config for $ estimate)') +
      (this.cacheHits ? ` · cache hits ${this.cacheHits}` : '') +
      (perModel ? `\n${perModel}` : '');
  }
}

export async function runAgent({
  client, root, prompt, history = [], confirm = async () => true,
  log = () => {}, maxSteps = 25, instructions = '', agents = BUILTIN_AGENTS,
  mcp = null, usage = new Usage(), contextTokens = 100000, depth = 0,
  allowedTools = null, system = SYSTEM,
  verify = 'syntax', // 'off' | 'syntax' | 'test' — self-check after edits
  toolCache = new ToolCache(),
  cfg = {}, env = process.env, plugins = [],
  pluginSchemas = [], pluginMutating = new Set(), denyTools = new Set(),
}) {
  const allSchemas = [...toolSchemas, ...(mcp ? mcp.toolSchemas() : []), ...pluginSchemas]
    .filter(s => !denyTools.has(s.function.name));
  const schemas = allowedTools
    ? allSchemas.filter(s => allowedTools.includes(s.function.name))
    : allSchemas.filter(s => depth === 0 || s.function.name !== 'task');
  const systemText = instructions ? `${system}\n\n${instructions}` : system;
  let messages = [{ role: 'system', content: systemText }, ...history, { role: 'user', content: prompt }];

  const runSubagent = async ({ prompt: subPrompt, agent = 'general', description = '' }) => {
    const def = agents[agent] || agents.general;
    log({ type: 'subagent', name: def.name, description });
    const sub = await runAgent({
      client, root, prompt: subPrompt, confirm, maxSteps: 15, instructions,
      agents, mcp, usage, contextTokens, depth: depth + 1,
      allowedTools: def.tools, system: def.system, verify, toolCache,
      cfg, env, plugins, pluginSchemas, pluginMutating, denyTools,
      log: e => log({ ...e, subagent: def.name }),
    });
    return sub.answer || '(sub-agent returned no answer)';
  };

  for (let i = 0; i < maxSteps; i++) {
    if (messagesTokens(messages) > contextTokens) {
      const result = await compactHistory(messages, client);
      if (result.compacted) {
        messages = result.messages;
        log({ type: 'compact', before: result.before, after: messagesTokens(messages) });
      } else {
        messages = trimMessages(messages, contextTokens);
      }
    }
    messages = pruneToolResults(messages).messages;
    let streamed = false;
    const started = Date.now();
    const data = await client.chat(messages, {
      tools: schemas,
      onDelta: text => { streamed = true; log({ type: 'delta', text }); },
    });
    usage.add(data.usage, { model: client.model || 'unknown', ms: Date.now() - started });
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('empty API response');
    messages.push(msg);
    if (!msg.tool_calls?.length) {
      if (msg.content && !streamed) log({ type: 'answer', text: msg.content });
      if (streamed) log({ type: 'delta-end' });
      return { messages, answer: msg.content || '', usage };
    }
    if (streamed) log({ type: 'delta-end' });
    const execute = async call => {
      const name = call.function.name;
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* keep {} */ }
      log({ type: 'tool', name, args });
      if (MUTATING.has(name) || name.startsWith('mcp__') || pluginMutating.has(name)) {
        if (name === 'write_file' || name === 'edit_file') {
          let old = '';
          try { old = await fs.readFile(safePath(root, args.path), 'utf8'); } catch { /* new file */ }
          const neu = name === 'write_file' ? args.content
            : args.replace_all ? old.split(args.old_text || '').join(args.new_text || '')
            : old.replace(args.old_text || '', args.new_text || '');
          log({ type: 'diff', text: diffPreview(old, neu, args.path) });
        }
        if (!(await confirm(name, args))) {
          log({ type: 'result', text: 'denied by user' });
          return { role: 'tool', tool_call_id: call.id, content: 'User denied this tool call.' };
        }
      }
      const cacheable = READ_ONLY.has(name);
      let result = cacheable ? toolCache.get(name, args) : null;
      if (result != null) {
        usage.cacheHits++;
        log({ type: 'result', text: '(cached) ' + String(result).slice(0, 200) });
      } else {
        result = await runTool(name, args, root, { log, mcp, runSubagent, cfg, env, client, plugins });
        if (cacheable) toolCache.set(name, args, result);
        log({ type: 'result', text: String(result) });
      }
      if (MUTATING.has(name) || pluginMutating.has(name)) toolCache.invalidate();
      // Self-verification: syntax-check edited files immediately and
      // hand failures back so the model fixes them in the next step.
      if (verify !== 'off' && (name === 'write_file' || name === 'edit_file') &&
          !String(result).startsWith('ERROR')) {
        const check = await syntaxCheck(root, args.path).catch(() => null);
        if (check && !check.ok) {
          result += `\n\nSELF-CHECK FAILED (${check.command}):\n${check.output}\nFix this before continuing.`;
          log({ type: 'result', text: 'self-check failed: ' + check.output.slice(0, 300) });
        } else if (check?.ok && verify === 'test') {
          const v = await runVerify(root).catch(() => null);
          if (v && v.results.length) {
            result += `\n\nVERIFY ${v.ok ? 'OK' : 'FAILED'}: ` +
              v.results.map(r => `${r.name} ${r.ok ? '✔' : '✘'} (${r.ms}ms)`).join(', ') +
              (v.ok ? '' : `\n${v.results.filter(r => !r.ok).map(r => r.output).join('\n').slice(0, 3000)}\nFix this before continuing.`);
            log({ type: 'result', text: `verify ${v.ok ? 'ok' : 'FAILED'}` });
          }
        }
      }
      return { role: 'tool', tool_call_id: call.id, content: String(result) };
    };
    // Read-only calls and sub-agent delegations run in parallel;
    // mutating calls run one at a time, in order, after them.
    const parallel = msg.tool_calls.filter(c =>
      READ_ONLY.has(c.function.name) || c.function.name === 'task');
    const sequential = msg.tool_calls.filter(c => !parallel.includes(c));
    const results = new Map();
    await Promise.all(parallel.map(async call => results.set(call.id, await execute(call))));
    for (const call of sequential) results.set(call.id, await execute(call));
    for (const call of msg.tool_calls) messages.push(results.get(call.id));
  }
  throw new Error('max steps reached');
}

export { messagesTokens };
