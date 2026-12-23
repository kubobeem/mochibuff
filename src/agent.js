// The agent loop: model <-> tools, with streaming, permission prompts,
// sub-agent delegation, MCP tools, usage tracking and auto-compaction.
import fs from 'node:fs/promises';
import path from 'node:path';
import { toolSchemas, runTool, MUTATING, diffPreview, safePath } from './tools.js';
import { BUILTIN_AGENTS } from './agents.js';
import { messagesTokens, trimMessages, compactHistory } from './context.js';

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

export class OpenAIClient {
  constructor({ baseUrl, apiKey, model, stream = true }) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = apiKey;
    this.model = model;
    this.stream = stream;
  }

  async chat(messages, { tools = toolSchemas, onDelta = null } = {}) {
    const body = { model: this.model, messages, tool_choice: 'auto' };
    if (tools?.length) body.tools = tools;
    else delete body.tool_choice;
    if (this.stream && onDelta) return this.chatStream(body, onDelta);
    const res = await fetch(this.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 500)}`);
    return res.json();
  }

  // SSE streaming: accumulate content deltas (forwarded to onDelta) and
  // tool-call fragments (by index) into a normal completion object.
  async chatStream(body, onDelta) {
    const res = await fetch(this.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ ...body, stream: true, stream_options: { include_usage: true } }),
    });
    if (!res.ok) throw new Error(`API ${res.status}: ${(await res.text()).slice(0, 500)}`);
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
  constructor() { this.prompt = 0; this.completion = 0; this.requests = 0; }
  add(usage) {
    if (!usage) return;
    this.prompt += usage.prompt_tokens || 0;
    this.completion += usage.completion_tokens || 0;
    this.requests++;
  }
  cost(prices, model) {
    const price = prices?.[model];
    if (!price) return null;
    return (this.prompt * price[0] + this.completion * price[1]) / 1e6;
  }
}

export async function runAgent({
  client, root, prompt, history = [], confirm = async () => true,
  log = () => {}, maxSteps = 25, instructions = '', agents = BUILTIN_AGENTS,
  mcp = null, usage = new Usage(), contextTokens = 100000, depth = 0,
  allowedTools = null, system = SYSTEM,
}) {
  const allSchemas = [...toolSchemas, ...(mcp ? mcp.toolSchemas() : [])];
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
      allowedTools: def.tools, system: def.system,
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
    let streamed = false;
    const data = await client.chat(messages, {
      tools: schemas,
      onDelta: text => { streamed = true; log({ type: 'delta', text }); },
    });
    usage.add(data.usage);
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('empty API response');
    messages.push(msg);
    if (!msg.tool_calls?.length) {
      if (msg.content && !streamed) log({ type: 'answer', text: msg.content });
      if (streamed) log({ type: 'delta-end' });
      return { messages, answer: msg.content || '', usage };
    }
    if (streamed) log({ type: 'delta-end' });
    for (const call of msg.tool_calls) {
      const name = call.function.name;
      let args = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { /* keep {} */ }
      log({ type: 'tool', name, args });
      if (MUTATING.has(name) || name.startsWith('mcp__')) {
        if (name === 'write_file' || name === 'edit_file') {
          let old = '';
          try { old = await fs.readFile(safePath(root, args.path), 'utf8'); } catch { /* new file */ }
          const neu = name === 'write_file' ? args.content
            : args.replace_all ? old.split(args.old_text || '').join(args.new_text || '')
            : old.replace(args.old_text || '', args.new_text || '');
          log({ type: 'diff', text: diffPreview(old, neu, args.path) });
        }
        if (!(await confirm(name, args))) {
          messages.push({ role: 'tool', tool_call_id: call.id, content: 'User denied this tool call.' });
          log({ type: 'result', text: 'denied by user' });
          continue;
        }
      }
      const result = await runTool(name, args, root, { log, mcp, runSubagent });
      log({ type: 'result', text: String(result) });
      messages.push({ role: 'tool', tool_call_id: call.id, content: String(result) });
    }
  }
  throw new Error('max steps reached');
}

export { messagesTokens };
