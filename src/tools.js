// Tools the model can call. Paths are jailed to the workspace.
// Mutating tools require permission in agent.js before they run here.
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { diffPreview } from './diff.js';
import { remember, searchMemory } from './memory.js';
import { loadSkills, saveSkill } from './skills.js';
import { buryFile } from './weird.js';
import { searchCode } from './perf.js';
import { safePath } from './safepath.js';
import { webSearch, browserNavigate, browserText, browserEvaluate, browserScreenshot, describeImage } from './browser.js';
import { runCommand } from './sandbox.js';
import { hybridSearchMemory } from './hybrid.js';
import { runPluginTool } from './plugins.js';

export { safePath };

export { diffPreview };
const execAsync = promisify(exec);
// Termux has no /bin/sh (it lives under $PREFIX); honour $SHELL there.
const shellOpt = process.env.SHELL ? { shell: process.env.SHELL } : {};

const fn = (name, description, properties, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});
const str = { type: 'string' };

export const toolSchemas = [
  fn('read_file', 'Read a text file (optional offset/limit in lines)',
    { path: str, offset: { type: 'number' }, limit: { type: 'number' } }, ['path']),
  fn('write_file', 'Write a whole file (creates dirs)', { path: str, content: str }, ['path', 'content']),
  fn('edit_file', 'Replace exact old_text with new_text (must occur exactly once unless replace_all)',
    { path: str, old_text: str, new_text: str, replace_all: { type: 'boolean' } },
    ['path', 'old_text', 'new_text']),
  fn('list_files', 'List files recursively (skips .git/node_modules)', { dir: str }),
  fn('glob', 'Find files matching a glob pattern like src/**/*.js or *.md', { pattern: str }, ['pattern']),
  fn('grep', 'Search text with ripgrep if available, else grep -rn', { pattern: str, dir: str }, ['pattern']),
  fn('bash', 'Run a shell command in the workspace', { command: str }, ['command']),
  fn('todo_write', 'Replace the task todo list. Items: {content, status: pending|in_progress|done}',
    { todos: { type: 'array', items: { type: 'object', properties: { content: str, status: str }, required: ['content'] } } },
    ['todos']),
  fn('todo_read', 'Read the current todo list', {}),
  fn('web_fetch', 'Fetch a URL and return its text (HTML tags stripped)', { url: str }, ['url']),
  fn('memory_search', 'Search long-term memory (MEMORY.md + daily notes)', { query: str }, ['query']),
  fn('memory_write', 'Save a durable fact to long-term memory (MEMORY.md)', { text: str }, ['text']),
  fn('skill_read', 'Load a saved skill procedure by name (see skill index in system prompt)', { name: str }, ['name']),
  fn('skill_save', 'Save a reusable procedure as a skill for future sessions', { name: str, description: str, body: str }, ['name', 'body']),
  fn('search_code', 'BM25 relevance search over the repo (better than grep for "where is X handled")',
    { query: str, k: { type: 'number' } }, ['query']),
  fn('delete_file', 'Delete a file. It is not unlinked: it rests in the graveyard and can be resurrected (mochibuff grave)',
    { path: str }, ['path']),
  fn('web_search', 'Search the web (Brave API if configured, else DuckDuckGo)', { query: str, k: { type: 'number' } }, ['query']),
  fn('browser_navigate', 'Navigate the attached Chrome (CDP) to a URL', { url: str }, ['url']),
  fn('browser_text', 'Get visible text of the current browser page', {}),
  fn('browser_evaluate', 'Evaluate a JS expression in the current browser page', { expression: str }, ['expression']),
  fn('browser_screenshot', 'Screenshot the current browser page to a PNG in the workspace', {}),
  fn('describe_image', 'Ask the vision model about an image file or URL', { source: str, question: str }, ['source']),
  fn('task', 'Delegate a self-contained subtask to a sub-agent. agent: explore|review|plan|general (or a custom agent name)',
    { description: str, prompt: str, agent: str }, ['prompt']),
];

export const MUTATING = new Set(['write_file', 'edit_file', 'bash', 'delete_file', 'browser_navigate', 'browser_evaluate']);
export const READ_ONLY = new Set(['read_file', 'list_files', 'glob', 'grep', 'todo_read', 'web_fetch', 'web_search', 'browser_text', 'browser_screenshot', 'describe_image', 'memory_search', 'skill_read', 'search_code']);

const SKIP = new Set(['.git', 'node_modules', '.mochibuff']);
async function walk(root, dir, depth, out, cap = 2000) {
  if (depth > 8 || out.length > cap) return;
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await walk(root, p, depth + 1, out, cap);
    else out.push(path.relative(root, p));
  }
}

// Minimal glob: ** crosses directories, * and ? stay within a segment.
export function globToRegExp(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++; if (pattern[i + 1] === '/') i++; }
      else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$');
}

export function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

const todoFile = root => path.join(root, '.mochibuff', 'todos.json');

export async function runTool(name, args, root, ctx = {}) {
  try {
    switch (name) {
      case 'read_file': {
        const text = await fs.readFile(safePath(root, args.path), 'utf8');
        const lines = text.split('\n');
        const offset = Math.max(0, (args.offset || 1) - 1);
        const limit = args.limit || 2000;
        const slice = lines.slice(offset, offset + limit);
        const numbered = slice.map((l, i) => `${offset + i + 1}\t${l}`).join('\n');
        return numbered.slice(0, 30000) +
          (lines.length > offset + limit ? `\n… (${lines.length - offset - limit} more lines)` : '');
      }
      case 'write_file': {
        const p = safePath(root, args.path);
        await fs.mkdir(path.dirname(p), { recursive: true });
        await fs.writeFile(p, args.content);
        return `wrote ${args.path} (${args.content.length} bytes)`;
      }
      case 'edit_file': {
        const p = safePath(root, args.path);
        const cur = await fs.readFile(p, 'utf8');
        const count = cur.split(args.old_text).length - 1;
        if (count === 0) return 'ERROR: old_text not found';
        if (count > 1 && !args.replace_all) {
          return `ERROR: old_text occurs ${count} times; add context or set replace_all`;
        }
        await fs.writeFile(p, args.replace_all
          ? cur.split(args.old_text).join(args.new_text)
          : cur.replace(args.old_text, args.new_text));
        return `edited ${args.path} (${count} replacement${count > 1 ? 's' : ''})`;
      }
      case 'list_files': {
        const out = [];
        await walk(root, safePath(root, args.dir || '.'), 0, out);
        return out.slice(0, 500).join('\n') || '(empty)';
      }
      case 'glob': {
        const out = [];
        await walk(root, root, 0, out);
        const re = globToRegExp(args.pattern);
        const hits = out.filter(f => re.test(f));
        return hits.slice(0, 500).join('\n') || '(no matches)';
      }
      case 'grep': {
        const dir = safePath(root, args.dir || '.');
        const cmd = `(command -v rg >/dev/null && rg -n --max-count 5 ${JSON.stringify(args.pattern)} ${JSON.stringify(dir)} || grep -rn ${JSON.stringify(args.pattern)} ${JSON.stringify(dir)}) | head -100`;
        const { stdout } = await execAsync(cmd, { timeout: 30000, ...shellOpt });
        return stdout || '(no matches)';
      }
      case 'bash': {
        return await runCommand(args.command, { root, cfg: ctx.cfg || {}, env: ctx.env });
      }
      case 'todo_write': {
        const todos = (args.todos || []).map(t => ({
          content: String(t.content),
          status: ['pending', 'in_progress', 'done'].includes(t.status) ? t.status : 'pending',
        }));
        await fs.mkdir(path.dirname(todoFile(root)), { recursive: true });
        await fs.writeFile(todoFile(root), JSON.stringify(todos, null, 2));
        ctx.log?.({ type: 'todos', todos });
        return `todos updated (${todos.filter(t => t.status === 'done').length}/${todos.length} done)`;
      }
      case 'todo_read': {
        try {
          const todos = JSON.parse(await fs.readFile(todoFile(root), 'utf8'));
          return todos.map(t => `[${t.status}] ${t.content}`).join('\n') || '(no todos)';
        } catch { return '(no todos)'; }
      }
      case 'web_fetch': {
        const url = new URL(args.url);
        if (!/^https?:$/.test(url.protocol)) return 'ERROR: only http/https URLs';
        const res = await fetch(url, {
          headers: { 'user-agent': 'mochibuff/0.2' },
          signal: AbortSignal.timeout(30000),
        });
        if (!res.ok) return `ERROR: HTTP ${res.status} for ${args.url}`;
        const body = await res.text();
        const text = /html/i.test(res.headers.get('content-type') || '') ? stripHtml(body) : body;
        return text.slice(0, 20000);
      }
      case 'memory_search': {
        const hits = await hybridSearchMemory(args.query, ctx.cfg || {}, ctx.env)
          .catch(() => searchMemory(args.query, ctx.env));
        return hits.length ? hits.map(h => `${h.file}: ${h.line}`).join('\n') : '(no memory hits)';
      }
      case 'memory_write':
        return (await remember(args.text, ctx.env)) ? 'remembered' : 'already in memory';
      case 'skill_read': {
        const skills = await loadSkills(root, ctx.env);
        const hit = skills.find(s => s.name === args.name);
        return hit ? `# ${hit.name}\n${hit.description}\n\n${hit.body}` : `ERROR: no skill named ${args.name} (have: ${skills.map(s => s.name).join(', ') || 'none'})`;
      }
      case 'skill_save': {
        const file = await saveSkill(args, ctx.env);
        return `skill saved: ${file}`;
      }
      case 'search_code': {
        const hits = await searchCode(root, args.query, args.k || 5);
        return hits.length
          ? hits.map(h => `${h.path} (score ${h.score})\n  ${h.snippet}`).join('\n')
          : '(no relevant files)';
      }
      case 'delete_file': {
        const entry = await buryFile(root, args.path, ctx.env);
        return `buried ${args.path} in the graveyard (id ${entry.id}). Resurrect: mochibuff grave resurrect ${entry.id}`;
      }
      case 'web_search': {
        const hits = await webSearch(args.query, ctx.cfg || {}, { k: args.k || 5, env: ctx.env });
        return hits.length
          ? hits.map(h => `${h.title}\n  ${h.url}\n  ${h.snippet}`).join('\n')
          : '(no results)';
      }
      case 'browser_navigate': {
        const r = await browserNavigate(ctx.cfg || {}, args.url);
        return `navigated to ${r.url} — title: ${r.title || '(none)'}`;
      }
      case 'browser_text':
        return await browserText(ctx.cfg || {}) || '(empty page)';
      case 'browser_evaluate':
        return await browserEvaluate(ctx.cfg || {}, args.expression);
      case 'browser_screenshot': {
        const file = await browserScreenshot(ctx.cfg || {}, root);
        return `screenshot saved: ${file} (use describe_image to inspect it)`;
      }
      case 'describe_image': {
        if (!ctx.client) return 'ERROR: no model client available for vision';
        return await describeImage(ctx.client, args.source, args.question, root);
      }
      case 'task': {
        if (!ctx.runSubagent) return 'ERROR: sub-agents not available in this context';
        return await ctx.runSubagent(args);
      }
      default:
        if (ctx.mcp && name.startsWith('mcp__')) return await ctx.mcp.callTool(name, args);
        if (ctx.plugins && name.startsWith('plugin__')) return await runPluginTool(ctx.plugins, name, args, ctx);
        return 'ERROR: unknown tool ' + name;
    }
  } catch (e) {
    return 'ERROR: ' + (e.stdout || '') + (e.stderr || '') + e.message;
  }
}
