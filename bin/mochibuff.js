#!/usr/bin/env node
import readline from 'node:readline/promises';
import { stdin, stdout, argv, env, cwd } from 'node:process';
import { execSync } from 'node:child_process';
import { MockClient, OpenAIClient, runAgent, Usage, messagesTokens } from '../src/agent.js';
import { loadConfig, loadInstructions } from '../src/config.js';
import { newSessionId, saveSession, loadSession, listSessions } from '../src/session.js';
import { compactHistory } from '../src/context.js';
import { loadAgents } from '../src/agents.js';
import { loadCustomCommands, expandCommand } from '../src/commands.js';
import { McpHub } from '../src/mcp.js';
import { detectPi, listPiSessions, importPiSession, exportToPi, runPi, PI } from '../src/pi.js';
import * as ui from '../src/ui.js';

const args = argv.slice(2);
const flag = name => args.includes(name);
const flagValue = name => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const yes = flag('--yes') || flag('-y');
const mock = flag('--mock');
const resumeId = flagValue('--resume');
const continueLast = flag('--continue') || flag('-c');
const fromPi = flag('--from-pi');
const modelArg = flagValue('--model');
const prompt = args.filter((a, i) =>
  !a.startsWith('-') && args[i - 1] !== '--resume' && args[i - 1] !== '--model').join(' ');
const root = cwd();

if (flag('--help') || flag('-h')) {
  console.log(`mochibuff — tiny Claude Code-style coding agent for any OpenAI-compatible API

Usage:
  mochibuff [prompt]            one-shot, or REPL without a prompt
  mochibuff --mock "list"       fake model, real tools (no key needed)
  mochibuff --resume [id]       resume a saved session (latest if no id)
  mochibuff --continue          resume the latest session
  mochibuff --model <name>      override model for this run
  mochibuff --from-pi           start from the latest pi session in this dir
  mochibuff --yes <prompt>      skip permission prompts

Config: ~/.config/mochibuff/config.json, .mochibuff.json, or env
  MOCHIBUFF_API_KEY / MOCHIBUFF_BASE_URL / MOCHIBUFF_MODEL`);
  process.exit(0);
}
if (flag('--version') || flag('-v')) { console.log('mochibuff 0.2.1'); process.exit(0); }

const cfg = await loadConfig({ root });
if (modelArg) cfg.model = modelArg;
const instructions = await loadInstructions(root);
const agents = await loadAgents(root);
const customCommands = await loadCustomCommands(root);
const mcp = await new McpHub(cfg.mcpServers).start();
const usage = new Usage();

let alwaysYes = yes;
const rl = readline.createInterface({ input: stdin, output: stdout });
async function confirm(name, a) {
  if (alwaysYes) return true;
  const ans = await rl.question(`Allow ${name}? [y/N/always] `);
  if (ans.trim().toLowerCase() === 'always') { alwaysYes = true; return true; }
  return /^y(es)?$/i.test(ans.trim());
}

function makeClient() {
  if (mock) return new MockClient();
  if (!cfg.apiKey) {
    console.error('No API key. Set MOCHIBUFF_API_KEY (any OpenAI-compatible provider), put apiKey in ~/.config/mochibuff/config.json, or run with --mock.');
    process.exit(2);
  }
  return new OpenAIClient(cfg);
}
const modelName = () => (mock ? 'mock' : cfg.model);

let history = [];
let session = { id: newSessionId(), cwd: root, model: modelName(), messages: [] };
if (resumeId !== null || continueLast) {
  const loaded = await loadSession(resumeId || null);
  if (loaded) {
    session = loaded;
    history = (loaded.messages || []).filter(m => m.role !== 'system');
    console.log(ui.dim(`resumed session ${loaded.id} (${history.length} messages)`));
  } else {
    console.log(ui.dim('no saved session found, starting fresh'));
  }
}

async function persist() {
  session.messages = history;
  session.model = modelName();
  try { await saveSession(session); } catch { /* read-only home etc. */ }
}

const HELP = `/help            this list
/model [name]    show or switch model
/clear           clear conversation history
/compact         summarize history to free context
/cost            token usage and estimated cost
/context         context size estimate
/config          show effective configuration
/agents          list sub-agents (built-in + .mochibuff/agents/)
/mcp             list MCP servers and tools
/sessions        list saved sessions
/todos           show the todo list
/pi              pi coexistence status (π)
/pi sessions     list pi sessions for this directory
/pi import [id]  import a pi session into this conversation
/pi export       export this session as a pi session file
/pi <prompt>     delegate one-shot to the pi binary
/diff            git diff of the workspace
/init            write a MOCHIBUFF.md project guide
/exit            quit
Custom commands from .mochibuff/commands/*.md also work as /<name>.
Anything else is sent to the agent. Mutating tools ask permission
(diff shown first); --yes skips.`;

async function handle(line) {
  line = line.trim();
  if (!line) return true;
  const [cmd, ...rest] = line.split(/\s+/);
  const argText = rest.join(' ');
  switch (cmd) {
    case '/exit': case '/quit': return false;
    case '/help': {
      console.log(HELP);
      const names = Object.keys(customCommands);
      if (names.length) {
        console.log('\nCustom commands:');
        for (const n of names) console.log(`/${n}  ${customCommands[n].description}`);
      }
      return true;
    }
    case '/model':
      if (argText) { cfg.model = argText; console.log(`model -> ${cfg.model}`); }
      else console.log(`${modelName()} @ ${cfg.baseUrl}`);
      return true;
    case '/clear': history = []; console.log('cleared'); await persist(); return true;
    case '/compact': {
      const result = await compactHistory(
        [{ role: 'system', content: '' }, ...history], mock ? null : makeClient());
      if (result.compacted) {
        history = result.messages.filter(m => m.role !== 'system');
        console.log(`compacted: ~${result.before} -> ~${messagesTokens(result.messages)} tokens`);
        await persist();
      } else console.log('nothing to compact yet');
      return true;
    }
    case '/cost': {
      const cost = usage.cost(cfg.prices, cfg.model);
      console.log(`requests ${usage.requests} · prompt ${usage.prompt} tok · completion ${usage.completion} tok` +
        (cost != null ? ` · ~$${cost.toFixed(4)}` : ' · (set prices in config for $ estimate)'));
      return true;
    }
    case '/context':
      console.log(`history ~${messagesTokens(history)} tokens (auto-compact at ${cfg.contextTokens})`);
      return true;
    case '/config': {
      const { apiKey, ...shown } = cfg;
      console.log(JSON.stringify({ ...shown, apiKey: apiKey ? '(set)' : '(unset)' }, null, 2));
      return true;
    }
    case '/agents':
      for (const a of Object.values(agents)) {
        console.log(`${a.name}${a.custom ? ' (custom)' : ''} — ${a.description}`);
      }
      return true;
    case '/mcp': console.log(mcp.describe()); return true;
    case '/sessions': {
      const list = await listSessions();
      if (!list.length) console.log('(no saved sessions)');
      for (const s of list.slice(0, 20)) {
        console.log(`${s.id}  ${s.updatedAt?.slice(0, 16) || ''}  ${s.turns} turns  ${s.title}`);
      }
      return true;
    }
    case '/todos': {
      const { runTool } = await import('../src/tools.js');
      console.log(await runTool('todo_read', {}, root));
      return true;
    }
    case '/pi': {
      const [sub, ...piRest] = rest;
      if (!sub) {
        const info = await detectPi(root);
        const sessions = await listPiSessions(root);
        console.log(`π ${PI}`);
        console.log(`pi agent dir: ${info.agentDir} (${info.agentDirExists ? 'found' : 'not found'})`);
        console.log(`pi binary: ${info.binary || '(not on PATH)'}`);
        console.log(`project .pi/settings.json: ${info.projectSettings ? 'yes' : 'no'} · AGENTS.md shared: ${info.agentsMd ? 'yes' : 'no'}`);
        console.log(`pi sessions here: ${sessions.length} — /pi sessions, /pi import, /pi export, /pi <prompt>`);
        return true;
      }
      if (sub === 'sessions') {
        const sessions = await listPiSessions(root);
        if (!sessions.length) console.log('(no pi sessions for this directory)');
        for (const s of sessions.slice(0, 20)) {
          console.log(`${s.id}  ${s.timestamp?.slice(0, 16) || ''}  ${s.turns} turns  ${s.title}`);
        }
        return true;
      }
      if (sub === 'import') {
        const imported = await importPiSession(root, piRest[0]);
        if (!imported) { console.log('no matching pi session'); return true; }
        history = imported.messages;
        await persist();
        console.log(`imported pi session ${imported.id} (${history.length} messages)`);
        return true;
      }
      if (sub === 'export') {
        const { file, id } = await exportToPi(root, history);
        console.log(`exported to pi session ${id}\n${file}\nresume with: pi --session ${file}`);
        return true;
      }
      const info = await detectPi(root);
      if (!info.binary) { console.log('pi binary not on PATH — install @earendil-works/pi-coding-agent to delegate'); return true; }
      ui.notice(`delegating to pi: ${argText}`);
      try {
        const answer = await runPi(argText, { root, binary: info.binary });
        console.log(answer);
        history.push({ role: 'user', content: `[delegated to pi] ${argText}` },
          { role: 'assistant', content: answer });
        await persist();
      } catch (e) { console.log('pi failed: ' + e.message); }
      return true;
    }
    case '/diff':
      try { console.log(execSync('git diff', { cwd: root }).toString() || '(no diff)'); }
      catch { console.log('git diff failed (not a git repo?)'); }
      return true;
    case '/init':
      line = 'Inspect this repo and write a concise MOCHIBUFF.md describing structure, build and test commands.';
      break;
    default:
      if (cmd.startsWith('/') && customCommands[cmd.slice(1)]) {
        line = expandCommand(customCommands[cmd.slice(1)], argText);
      } else if (cmd.startsWith('/')) {
        console.log(`unknown command ${cmd} — /help lists commands`);
        return true;
      }
  }

  ui.userEcho(line);
  let steps = 0;
  const spin = new ui.Spinner();
  spin.start();
  let streaming = false;
  const log = e => {
    if (e.type === 'delta') {
      if (!streaming) { spin.stop(); streaming = true; }
      stdout.write(e.text);
      return;
    }
    spin.stop();
    if (e.type === 'delta-end') { if (streaming) stdout.write('\n'); streaming = false; }
    else if (e.type === 'tool') { steps++; ui.toolLine((e.subagent ? `[${e.subagent}] ` : '') + e.name, e.args); }
    else if (e.type === 'diff') ui.diffBlock(e.text);
    else if (e.type === 'result') ui.toolResult(e.text);
    else if (e.type === 'answer') console.log(e.text);
    else if (e.type === 'todos') ui.todoList(e.todos);
    else if (e.type === 'subagent') ui.subagentLine(e.name, e.description);
    else if (e.type === 'compact') ui.notice(`context compacted ~${e.before} -> ~${e.after} tokens`);
  };
  let messages;
  try {
    ({ messages } = await runAgent({
      client: makeClient(), root, prompt: line, history, confirm, log,
      instructions, agents, mcp, usage,
      maxSteps: cfg.maxSteps, contextTokens: cfg.contextTokens,
    }));
  } finally { spin.stop(); }
  history = messages.filter(m => m.role !== 'system');
  await persist();
  ui.statusBar({ model: modelName(), steps, tokens: messagesTokens(messages), contextTokens: cfg.contextTokens });
  return true;
}

if (fromPi && !history.length) {
  const imported = await importPiSession(root);
  if (imported) {
    history = imported.messages;
    console.log(ui.dim(`imported pi session ${imported.id} (${history.length} messages)`));
  } else console.log(ui.dim('no pi session found for this directory'));
}
ui.banner({ model: modelName(), cwd: root });
try {
  if (prompt) await handle(prompt);
  else {
    stdout.write('\n> ');
    for await (const line of rl) {
      if (!(await handle(line))) break;
      stdout.write('\n> ');
    }
  }
} catch (e) {
  console.error('error:', e.message);
  process.exitCode = 1;
} finally {
  mcp.stop();
  rl.close();
}
