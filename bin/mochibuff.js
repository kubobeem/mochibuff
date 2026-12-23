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
import { ensureWorkspace, loadMemory, remember, searchMemory, learnFromConversation, workspaceDir } from '../src/memory.js';
import { loadSkills, skillIndex, matchSkills } from '../src/skills.js';
import { addCronJob, loadCronJobs, removeCronJob } from '../src/cron.js';
import { loadQueue, enqueue } from '../src/queue.js';
import { Gateway, startDetached, stopDaemon, daemonPid, logFile } from '../src/daemon.js';
import {
  omikuji, formatOmikuji, calendarInfo, haiku, loadPet, feedPet, formatPet,
  buryFile, listGraves, resurrect, sealCapsule, listCapsules, openCapsule,
  startPomo, pomoStatus, stopPomo, loadSoul, moodHint, dream, nag,
  sendLetter, listSentLetters,
} from '../src/weird.js';
import {
  buildRepoMap, searchCode, relevantContext, runVerify, detectVerifyCommands,
  ResponseCache, cachedClient, RouterClient, runEval, formatEval,
} from '../src/perf.js';
import { enabledChannels, sendChannelMessage, channelConfig } from '../src/channels.js';
import { listProfiles, getProfile, profileConfig, profileAllowedTools, profileDenyTools } from '../src/profiles.js';
import { loadPlugins, pluginToolSchemas, pluginMutatingNames, installSkillsFromGit, scanSkillText } from '../src/plugins.js';
import { sandboxStatus } from '../src/sandbox.js';
import { listBrowserTargets } from '../src/browser.js';
import { toolSchemas } from '../src/tools.js';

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
const verifyArg = flagValue('--verify'); // off|syntax|test
const planMode = flag('--plan');
const profileArg = flagValue('--profile');
const imageArg = flagValue('--image');
const prompt = args.filter((a, i) =>
  !a.startsWith('-') && !['--resume', '--model', '--verify', '--profile', '--image'].includes(args[i - 1])).join(' ');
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
  mochibuff daemon start|stop|status|run   resident gateway (HTTP API,
                                heartbeat, cron, inbox, queue worker)
  mochibuff cron add "daily 07:00" "<prompt>" | list | remove <id>
  mochibuff heartbeat           run the HEARTBEAT.md checklist once
  mochibuff memory [add|search] persistent memory (MEMORY.md + daily notes)
  mochibuff skills [show <name>|<query>]    saved skill procedures
  mochibuff queue [add "<prompt>"]          daemon task queue
  mochibuff map | search "<query>"   repo map / BM25 code search
  mochibuff verify              run detected test/lint/build commands
  mochibuff eval [--mock]       measured success rate on built-in tasks
  mochibuff --plan "<task>"     plan -> execute -> review separation
  mochibuff --verify test|syntax|off   self-check after edits (default syntax)
  mochibuff --profile <name>    run as a named agent profile (isolated
                                workspace/session/model/tool permissions)
  mochibuff --image <file|url> "<question>"   vision question
  mochibuff channels            list configured channels (telegram/
                                discord/slack/line); send <ch> <target> <text>
  mochibuff profiles            list agent profiles and routes
  mochibuff plugins             list loaded plugins
  mochibuff skills install <git-url> [--yes]   install skills from git
                                (suspicious skills refused without --yes)
  mochibuff sandbox             show execution backend (local/docker/ssh)
  mochibuff browser             check Chrome DevTools Protocol connection

Config: ~/.config/mochibuff/config.json, .mochibuff.json, or env
  MOCHIBUFF_API_KEY / MOCHIBUFF_BASE_URL / MOCHIBUFF_MODEL`);
  process.exit(0);
}
if (flag('--version') || flag('-v')) { console.log('mochibuff 0.6.0'); process.exit(0); }


// Client construction: optional cheap/strong routing with fallback,
// wrapped in the on-disk response cache.
function buildClient(c) {
  const cache = c.cacheTtlMs > 0 ? new ResponseCache(process.env, { ttlMs: c.cacheTtlMs }) : null;
  if (c.routing && (c.models?.cheap || c.models?.strong) && !modelArg) {
    const mk = model => model ? new OpenAIClient({ ...c, model }) : null;
    return cachedClient(new RouterClient({
      cheap: mk(c.models.cheap), strong: mk(c.models.strong),
    }), cache);
  }
  return cachedClient(new OpenAIClient(c), cache);
}

// ---- resident-agent subcommands (daemon / cron / memory / skills / queue)
const SUBCOMMANDS = ['daemon', 'gateway', 'cron', 'memory', 'skills', 'queue', 'heartbeat',
  'omikuji', 'calendar', 'haiku', 'pet', 'grave', 'capsule', 'pomo', 'dream', 'nag', 'letter',
  'map', 'search', 'verify', 'eval', 'channels', 'profiles', 'plugins', 'sandbox', 'browser'];
if (SUBCOMMANDS.includes(args[0])) {
  const [sub, action, ...rest] = args;
  const subCfg = await loadConfig({ root });
  if (modelArg) subCfg.model = modelArg;
  const makeSubClient = () => {
    if (mock) return new MockClient();
    if (!subCfg.apiKey) {
      console.error('No API key. Set MOCHIBUFF_API_KEY or run with --mock.');
      process.exit(2);
    }
    return buildClient(subCfg);
  };
  // One agent run for daemon/heartbeat work: memory + skills injected,
  // mutating tools only with --yes or gateway.autoApprove in config.
  const runTask = async (taskPrompt, source, meta = {}) => {
    const pc = profileConfig(subCfg, meta.profile || profileArg || 'default');
    const taskRoot = pc.root || root;
    const taskCfg = { ...subCfg, model: pc.model, baseUrl: pc.baseUrl };
    const [instructions, agents, memory, skills, pluginLoad] = await Promise.all([
      loadInstructions(taskRoot), loadAgents(taskRoot), loadMemory(pc.env),
      loadSkills(taskRoot, pc.env), loadPlugins(taskRoot, pc.env)]);
    const mcpHub = await new McpHub(subCfg.mcpServers).start();
    try {
      const auto = yes || pc.autoApprove;
      const repoMap = subCfg.repoMap ? (await buildRepoMap(taskRoot).catch(() => null))?.text : '';
      const relevant = subCfg.autoContext ? await relevantContext(taskRoot, taskPrompt).catch(() => '') : '';
      const client = mock ? new MockClient() : buildClient(taskCfg);
      if (!mock && !taskCfg.apiKey) throw new Error('No API key. Set MOCHIBUFF_API_KEY or run with --mock.');
      const { answer, messages } = await runAgent({
        client, root: taskRoot, prompt: taskPrompt,
        confirm: async () => !!auto,
        instructions: [instructions, pc.system, await loadSoul(taskRoot), await moodHint(pc.env), memory, skillIndex(skills), repoMap, relevant].filter(Boolean).join('\n\n'),
        agents, mcp: mcpHub, maxSteps: subCfg.maxSteps, contextTokens: subCfg.contextTokens,
        verify: verifyArg || subCfg.verify,
        cfg: taskCfg, env: pc.env, plugins: pluginLoad.plugins,
        pluginSchemas: pluginToolSchemas(pluginLoad.plugins),
        pluginMutating: pluginMutatingNames(pluginLoad.plugins),
        allowedTools: profileAllowedTools(pc.profile, toolSchemas.map(t => t.function.name)),
        denyTools: profileDenyTools(pc.profile),
      });
      await learnFromConversation(messages, pc.env).catch(() => {});
      return answer;
    } finally { mcpHub.stop(); }
  };

  if (sub === 'daemon' || sub === 'gateway') {
    if (action === 'start') {
      const extra = args.slice(2).filter(a => a === '--mock' || a === '--yes' || a === '-y');
      const { pid, already } = await startDetached({ root, extraArgs: extra });
      console.log(already ? `gateway already running (pid ${pid})` : `gateway started (pid ${pid})`);
      console.log(`dashboard http://${subCfg.gateway.host}:${subCfg.gateway.port}/ · log ${logFile()}`);
    } else if (action === 'stop') {
      console.log(await stopDaemon() ? 'gateway stopped' : 'gateway not running');
    } else if (action === 'status') {
      const pid = await daemonPid();
      if (!pid) { console.log('gateway not running'); }
      else {
        console.log(`gateway running (pid ${pid})`);
        try {
          const res = await fetch(`http://${subCfg.gateway.host}:${subCfg.gateway.port}/status`);
          console.log(JSON.stringify(await res.json(), null, 2));
        } catch { console.log('(status endpoint unreachable)'); }
      }
    } else if (action === 'run' || !action) {
      const gw = new Gateway({
        root, runTask, cfg: { ...subCfg, model: mock ? 'mock' : subCfg.model },
        log: line => console.log(line),
      });
      const shutdown = async () => { await gw.stop(); process.exit(0); };
      process.on('SIGTERM', shutdown);
      process.on('SIGINT', shutdown);
      await gw.start();
      console.log(`mochibuff gateway on http://${gw.cfg.host}:${gw.cfg.port}/ — Ctrl-C to stop`);
      await new Promise(() => {}); // stay resident
    } else {
      console.error('usage: mochibuff daemon start|stop|status|run [--mock] [--yes]');
      process.exit(2);
    }
  } else if (sub === 'heartbeat') {
    const gw = new Gateway({ root, runTask, cfg: subCfg, log: line => console.log(line) });
    await ensureWorkspace();
    const result = await gw.heartbeat();
    console.log(result.result === 'ok' ? 'HEARTBEAT_OK' : result.result);
  } else if (sub === 'cron') {
    if (action === 'add') {
      // mochibuff cron add "daily 07:00" "check the build"
      const [schedule, ...promptParts] = rest;
      if (!schedule || !promptParts.length) {
        console.error('usage: mochibuff cron add "<schedule>" "<prompt>"');
        process.exit(2);
      }
      const job = await addCronJob({ schedule, prompt: promptParts.join(' ') });
      console.log(`cron ${job.id}: ${job.schedule.label} -> next ${new Date(job.nextRun).toLocaleString()}\n  ${job.prompt}`);
    } else if (action === 'list' || !action) {
      const jobs = await loadCronJobs();
      if (!jobs.length) console.log('(no cron jobs — mochibuff cron add "daily 07:00" "...")');
      for (const j of jobs) {
        console.log(`${j.id}  ${j.schedule.label}  next ${new Date(j.nextRun).toLocaleString()}  runs ${j.runs}  ${j.prompt}`);
      }
    } else if (action === 'remove' || action === 'rm') {
      console.log(await removeCronJob(rest[0] || '') ? 'removed' : 'no such job');
    } else {
      console.error('usage: mochibuff cron add|list|remove');
      process.exit(2);
    }
  } else if (sub === 'memory') {
    await ensureWorkspace();
    if (action === 'add') {
      console.log(await remember(rest.join(' ')) ? 'remembered' : 'already in memory');
    } else if (action === 'search') {
      const hits = await searchMemory(rest.join(' '));
      console.log(hits.length ? hits.map(h => `${h.file}: ${h.line}`).join('\n') : '(no hits)');
    } else {
      console.log(`workspace: ${workspaceDir()}`);
      console.log(await loadMemory() || '(memory empty)');
    }
  } else if (sub === 'skills') {
    if (action === 'install') {
      const url = rest.find(a => !a.startsWith('-'));
      if (!url) { console.error('usage: mochibuff skills install <git-url> [--yes]'); process.exit(2); }
      const result = await installSkillsFromGit(url, { yes: flag('--yes') || yes });
      for (const s of result.installed) {
        console.log(`installed skill ${s.name} -> ${s.dir}` +
          (s.findings.length ? ` (findings accepted: ${s.findings.join('; ')})` : ''));
      }
      for (const r of result.refused) {
        console.log(`REFUSED skill ${r.name}: ${r.findings.join('; ')}`);
        console.log('  review the source, then re-run with --yes to install anyway');
      }
      if (result.refused.length) process.exitCode = 1;
      process.exit(process.exitCode || 0);
    }
    const skills = await loadSkills(root);
    if (action === 'show') {
      const hit = skills.find(s => s.name === rest[0]);
      console.log(hit ? `# ${hit.name}\n${hit.description}\n\n${hit.body}` : 'no such skill');
    } else if (action) {
      const hits = matchSkills(skills, [action, ...rest].join(' '));
      console.log(hits.length ? hits.map(s => `${s.name} — ${s.description}`).join('\n') : '(no matching skills)');
    } else {
      console.log(skills.length
        ? skills.map(s => `${s.name} (${s.source}) — ${s.description}`).join('\n')
        : '(no skills yet — the agent saves them with skill_save, or drop SKILL.md files in the workspace skills/)');
    }
  } else if (sub === 'queue') {
    if (action === 'add') {
      const task = await enqueue(rest.join(' '), { source: 'cli' });
      console.log(`queued ${task.id} (daemon will pick it up)`);
    } else {
      const tasks = await loadQueue();
      if (!tasks.length) console.log('(queue empty)');
      for (const t of tasks.slice(-20)) {
        console.log(`${t.id}  ${t.status}  ${t.source}  attempts ${t.attempts}  ${t.prompt.slice(0, 70)}`);
      }
    }
  } else if (sub === 'omikuji' || sub === 'calendar') {
    let head = '';
    try { head = execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...(env.SHELL ? { shell: env.SHELL } : {}) }).toString().trim(); } catch { /* no git */ }
    const { readdirSync } = await import('node:fs');
    const files = readdirSync(root).filter(f => !f.startsWith('.'));
    console.log(formatOmikuji(omikuji({ seedText: head, files })));
  } else if (sub === 'haiku') {
    let text = [action, ...rest].filter(Boolean).join(' ');
    if (!text) {
      try { text = execSync('git log --oneline -20', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...(env.SHELL ? { shell: env.SHELL } : {}) }).toString(); }
      catch { text = 'もち コード 夜 ターミナル 静か 夢'; }
    }
    console.log(haiku(text));
  } else if (sub === 'pet') {
    if (action === 'feed') {
      const { pet, evolved } = await feedPet(5);
      console.log(formatPet(pet) + (evolved ? '\n進化した！' : ''));
    } else console.log(formatPet(await loadPet()));
  } else if (sub === 'grave') {
    if (action === 'bury') {
      const entry = await buryFile(root, rest[0]);
      console.log(`buried ${entry.path} (id ${entry.id})\n墓碑銘: ${entry.epitaph}`);
    } else if (action === 'resurrect') {
      const entry = await resurrect(root, rest[0] || '');
      console.log(`resurrected ${entry.path}`);
    } else {
      const graves = await listGraves();
      console.log(graves.length
        ? graves.map(g => `${g.id}  ${g.buriedAt.slice(0, 10)}  ${g.path} (${g.size}B)  「${g.epitaph}」`).join('\n')
        : '(墓地は空)');
    }
  } else if (sub === 'capsule') {
    if (action === 'seal') {
      const [date, ...text] = rest;
      const c = await sealCapsule(text.join(' '), date, process.env,
        { passphrase: env.MOCHIBUFF_CAPSULE_PASSPHRASE || '' });
      console.log(`sealed ${c.id}, opens ${c.openAt.slice(0, 10)}`);
    } else if (action === 'open') {
      console.log(await openCapsule(rest[0] || '', process.env,
        { passphrase: env.MOCHIBUFF_CAPSULE_PASSPHRASE || '' }));
    } else {
      const list = await listCapsules();
      console.log(list.length
        ? list.map(c => `${c.id}  sealed ${c.sealedAt.slice(0, 10)}  opens ${c.openAt.slice(0, 10)}${c.ready ? '  (開けられる)' : ''}${c.passphrase ? '  🔒' : ''}`).join('\n')
        : '(カプセルなし)');
    }
  } else if (sub === 'pomo') {
    if (action === 'status') {
      const p = await pomoStatus();
      console.log(p ? `${p.label}: ${p.done ? 'done' : Math.ceil(p.remainMs / 60e3) + '分残り'} (BGM: ${p.bgm})` : '(タイマーなし)');
    } else if (action === 'stop') {
      console.log(await stopPomo() ? 'stopped' : '(タイマーなし)');
    } else {
      const minutes = parseInt(action, 10) || 25;
      const p = await startPomo(minutes, rest.join(' '));
      console.log(`🍅 ${p.label} ${minutes}分、${new Date(p.endsAt).toLocaleTimeString()} まで。BGM提案: ${p.bgm}`);
    }
  } else if (sub === 'dream') {
    const d = await dream();
    console.log(d.diary + `\n(${d.file})`);
  } else if (sub === 'nag') {
    const n = await nag(root);
    console.log(n.findings.length ? n.findings.map(f => `- ${f}`).join('\n') : '特になし。きれいですね');
    console.log(`(${n.file})`);
  } else if (sub === 'letter') {
    if (action === 'send') {
      const [dir, ...text] = rest;
      const sent = await sendLetter(dir, text.join(' '));
      console.log(`letter delivered: ${sent.deliveredTo}`);
    } else {
      const sent = await listSentLetters();
      console.log(sent.length ? sent.join('\n') : '(まだ手紙を書いてない)');
    }
  } else if (sub === 'map') {
    console.log((await buildRepoMap(root, { maxChars: 20000 })).text);
  } else if (sub === 'search') {
    const hits = await searchCode(root, [action, ...rest].filter(Boolean).join(' '), 10);
    console.log(hits.length
      ? hits.map(h => `${h.path} (score ${h.score})\n  ${h.snippet}`).join('\n')
      : '(no relevant files)');
  } else if (sub === 'verify') {
    const commands = await detectVerifyCommands(root);
    if (!commands.length) console.log('(no test/lint/build commands detected)');
    const v = await runVerify(root);
    for (const r of v.results) {
      console.log(`${r.ok ? '✔' : '✘'} ${r.name} (${r.ms}ms)`);
      if (!r.ok) console.log(r.output.slice(-1500));
    }
    if (commands.length) console.log(v.ok ? 'VERIFY OK' : 'VERIFY FAILED');
    process.exitCode = v.ok ? 0 : 1;
  } else if (sub === 'eval') {
    const report = await runEval({
      mock,
      runOne: async ({ root: evalRoot, prompt: evalPrompt }) => {
        const { answer } = await runAgent({
          client: makeSubClient(), root: evalRoot, prompt: evalPrompt,
          confirm: async () => true, verify: verifyArg || subCfg.verify,
          instructions: subCfg.repoMap ? (await buildRepoMap(evalRoot).catch(() => null))?.text || '' : '',
        });
        return { answer };
      },
    });
    console.log(formatEval(report));
    process.exitCode = report.rate === 1 ? 0 : 1;
  } else if (sub === 'channels') {
    if (action === 'send') {
      const [name, target, ...text] = rest;
      await sendChannelMessage(name, subCfg, target, text.join(' '));
      console.log(`sent via ${name} to ${target}`);
    } else {
      const enabled = enabledChannels(subCfg);
      const all = channelConfig(subCfg);
      for (const name of Object.keys(all)) {
        console.log(`${name}: ${enabled.includes(name) ? 'configured' : 'not configured'}` +
          (all[name].allowFrom?.length ? ` (allowFrom: ${all[name].allowFrom.join(',')})` : ''));
      }
      console.log('receive: telegram long-polls in the daemon; discord/slack/line POST to /channels/<name>');
    }
  } else if (sub === 'profiles') {
    const list = listProfiles(subCfg);
    console.log(`default (workspace: shared, model: ${subCfg.model})`);
    for (const p of list) {
      console.log(`${p.name}: model ${p.model || subCfg.model}` +
        `${p.workspace ? ', workspace ' + p.workspace : ''}` +
        `${p.readOnly ? ', read-only' : ''}` +
        `${p.tools ? ', tools ' + p.tools.join('/') : ''}` +
        `${p.denyTools ? ', deny ' + p.denyTools.join('/') : ''}`);
    }
    for (const r of subCfg.routes || []) {
      console.log(`route: ${r.channel}${r.sender ? '/' + r.sender : ''} -> ${r.profile}`);
    }
  } else if (sub === 'plugins') {
    const { plugins, errors } = await loadPlugins(root);
    if (!plugins.length) console.log('(no plugins — drop .js files in ~/.config/mochibuff/plugins/ or .mochibuff/plugins/)');
    for (const p of plugins) {
      console.log(`${p.name} (${p.source}) — ${p.description} ` +
        `[tools: ${p.tools.map(t => t.name).join(',') || '-'}; commands: ${Object.keys(p.commands).join(',') || '-'}]`);
    }
    for (const e of errors) console.log(`error loading ${e.file}: ${e.error}`);
  } else if (sub === 'sandbox') {
    const st = await sandboxStatus(subCfg);
    console.log(`mode: ${st.mode}\navailable: ${st.available}\n${st.detail}`);
  } else if (sub === 'browser') {
    try {
      const targets = await listBrowserTargets(subCfg);
      console.log(`CDP ok: ${targets.length} page target(s)`);
      for (const t of targets) console.log(`- ${t.title || '(untitled)'} ${t.url}`);
    } catch (e) {
      console.log('CDP unavailable: ' + e.message);
      console.log('start Chrome with --remote-debugging-port=9222, or set browser.cdpUrl');
      process.exitCode = 1;
    }
  }
  process.exit(process.exitCode || 0);
}

const cfg = await loadConfig({ root });
if (modelArg) cfg.model = modelArg;
const pcMain = profileConfig(cfg, profileArg || 'default');
if (profileArg && !getProfile(cfg, profileArg)) {
  console.error(`no such profile: ${profileArg} (see: mochibuff profiles)`);
  process.exit(2);
}
if (pcMain.model) cfg.model = modelArg || pcMain.model;
if (pcMain.baseUrl) cfg.baseUrl = pcMain.baseUrl;
const mainEnv = pcMain.env;
const mainRoot = pcMain.root || root;
const pluginLoad = await loadPlugins(mainRoot, mainEnv).catch(() => ({ plugins: [], errors: [] }));
const [projectInstructions, memoryText, skills] = await Promise.all([
  loadInstructions(mainRoot), loadMemory(mainEnv).catch(() => ''), loadSkills(mainRoot, mainEnv).catch(() => [])]);
const repoMapText = cfg.repoMap
  ? (await buildRepoMap(mainRoot).catch(() => null))?.text || '' : '';
const instructions = [projectInstructions, await loadSoul(root), await moodHint(),
  memoryText, skillIndex(skills), repoMapText].filter(Boolean).join('\n\n');
const agents = await loadAgents(mainRoot);
const customCommands = await loadCustomCommands(mainRoot);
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
/memory          show persistent memory (MEMORY.md + daily notes)
/remember <text> save a fact to long-term memory
/skills          list saved skill procedures
/learn <name>    save the last exchange as a skill procedure
/pi              pi session interop status
/pi sessions     list pi sessions for this directory
/pi import [id]  import a pi session into this conversation
/pi export       export this session as a pi session file
/pi <prompt>     delegate one-shot to the pi binary
/map             repository map (files + symbols, ranked)
/search <query>  BM25 relevance search over the repo
/plan <task>     plan -> execute -> review, checklist-driven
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
    case '/cost': console.log(usage.summary(cfg.prices, cfg.model)); return true;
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
    case '/memory':
      console.log(await loadMemory() || '(memory empty)');
      return true;
    case '/remember':
      console.log(await remember(argText) ? 'remembered' : 'already in memory');
      return true;
    case '/skills': {
      const list = await loadSkills(root);
      console.log(list.length
        ? list.map(s => `${s.name} (${s.source}) — ${s.description}`).join('\n')
        : '(no skills yet)');
      return true;
    }
    case '/learn': {
      const { saveSkill } = await import('../src/skills.js');
      const name = argText || 'learned-procedure';
      const lastUser = [...history].reverse().find(m => m.role === 'user')?.content || '';
      const lastAnswer = [...history].reverse().find(m => m.role === 'assistant' && m.content)?.content || '';
      const file = await saveSkill({
        name,
        description: `Procedure learned from: ${String(lastUser).slice(0, 80)}`,
        body: `## Task\n${lastUser}\n\n## What worked\n${lastAnswer}`,
      });
      console.log(`skill saved: ${file}`);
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
    case '/omikuji': case '/calendar': {
      let head = '';
      try { head = execSync('git rev-parse HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...(env.SHELL ? { shell: env.SHELL } : {}) }).toString().trim(); } catch { /* no git */ }
      const { readdirSync } = await import('node:fs');
      console.log(formatOmikuji(omikuji({ seedText: head, files: readdirSync(root).filter(f => !f.startsWith('.')) })));
      return true;
    }
    case '/haiku': {
      let text = argText;
      if (!text) {
        try { text = execSync('git log --oneline -20', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], ...(env.SHELL ? { shell: env.SHELL } : {}) }).toString(); }
        catch { text = 'もち コード 夜'; }
      }
      console.log(haiku(text));
      return true;
    }
    case '/pet': console.log(formatPet(await loadPet())); return true;
    case '/pomo': {
      const minutes = parseInt(argText, 10);
      if (minutes) {
        const p = await startPomo(minutes);
        console.log(`🍅 ${minutes}分、${new Date(p.endsAt).toLocaleTimeString()} まで。BGM提案: ${p.bgm}`);
      } else {
        const p = await pomoStatus();
        console.log(p ? `${p.label}: ${p.done ? 'done' : Math.ceil(p.remainMs / 60e3) + '分残り'}` : '(タイマーなし — /pomo 25)');
      }
      return true;
    }
    case '/dream': { const d = await dream(); console.log(d.diary); return true; }
    case '/map': console.log((await buildRepoMap(root, { maxChars: 20000 })).text); return true;
    case '/search': {
      const hits = await searchCode(root, argText, 10);
      console.log(hits.length
        ? hits.map(h => `${h.path} (score ${h.score})\n  ${h.snippet}`).join('\n')
        : '(no relevant files)');
      return true;
    }
    case '/plan':
      if (!argText) { console.log('usage: /plan <task>'); return true; }
      return runPlanned(argText);
    case '/nag': {
      const n = await nag(root);
      console.log(n.findings.length ? n.findings.map(f => `- ${f}`).join('\n') : '特になし。きれいですね');
      return true;
    }
    case '/diff':
      try { console.log(execSync('git diff', { cwd: root, ...(env.SHELL ? { shell: env.SHELL } : {}) }).toString() || '(no diff)'); }
      catch { console.log('git diff failed (not a git repo?)'); }
      return true;
    case '/init':
      line = 'Inspect this repo and write a concise MOCHIBUFF.md describing structure, build and test commands.';
      break;
    default: {
      const pluginCmd = cmd.startsWith('/')
        ? pluginLoad.plugins.find(p => p.commands[cmd.slice(1)]) : null;
      if (pluginCmd) {
        const out = await pluginCmd.commands[cmd.slice(1)](argText,
          { root: mainRoot, env: mainEnv, cfg });
        if (out) console.log(out);
        return true;
      }
      if (cmd.startsWith('/') && customCommands[cmd.slice(1)]) {
        line = expandCommand(customCommands[cmd.slice(1)], argText);
      } else if (cmd.startsWith('/')) {
        console.log(`unknown command ${cmd} — /help lists commands`);
        return true;
      }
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
    const relevant = cfg.autoContext ? await relevantContext(mainRoot, line).catch(() => '') : '';
    ({ messages } = await runAgent({
      client: makeClient(), root: mainRoot, prompt: line, history, confirm, log,
      instructions: [instructions, pcMain.system, relevant].filter(Boolean).join('\n\n'),
      agents, mcp, usage,
      maxSteps: cfg.maxSteps, contextTokens: cfg.contextTokens,
      verify: verifyArg || cfg.verify,
      cfg, env: mainEnv, plugins: pluginLoad.plugins,
      pluginSchemas: pluginToolSchemas(pluginLoad.plugins),
      pluginMutating: pluginMutatingNames(pluginLoad.plugins),
      allowedTools: profileAllowedTools(pcMain.profile, toolSchemas.map(t => t.function.name)),
      denyTools: profileDenyTools(pcMain.profile),
    }));
  } finally { spin.stop(); }
  history = messages.filter(m => m.role !== 'system');
  await persist();
  await feedPet(1 + steps).catch(() => null);
  await learnFromConversation(history).catch(() => {});
  ui.statusBar({ model: modelName(), steps, tokens: messagesTokens(messages), contextTokens: cfg.contextTokens });
  return true;
}

// Plan mode: plan (read-only) -> execute with checklist -> review.
// Each phase is a separate agent run; the plan becomes todos.
async function runPlanned(task) {
  ui.notice('plan phase (read-only)');
  const planRun = await runAgent({
    client: makeClient(), root,
    prompt: `Plan this task. Inspect the repo first. Output a numbered checklist of concrete steps, nothing else:\n${task}`,
    history, confirm, instructions, agents, mcp, usage,
    allowedTools: agents.plan.tools, system: agents.plan.system,
    maxSteps: 15, contextTokens: cfg.contextTokens, verify: 'off',
    log: e => { if (e.type === 'tool') ui.toolLine(e.name, e.args); },
  });
  const plan = planRun.answer || '';
  console.log(plan);
  const steps = plan.split('\n').map(l => l.match(/^\s*\d+[.)]\s*(.+)/)?.[1]).filter(Boolean);
  if (steps.length) {
    const { runTool } = await import('../src/tools.js');
    await runTool('todo_write',
      { todos: steps.map(content => ({ content, status: 'pending' })) }, root);
    ui.todoList(steps.map(content => ({ content, status: 'pending' })));
  }
  ui.notice('execute phase');
  const ok = await handle(`Execute this plan step by step, updating todos as you go. Task: ${task}\nPlan:\n${plan}`);
  if (!ok) return ok;
  ui.notice('review phase (read-only)');
  const reviewRun = await runAgent({
    client: makeClient(), root,
    prompt: `Review the work just done for this task. Check the diff and run read-only checks. Report problems only, or say LGTM:\n${task}`,
    history, confirm, instructions, agents, mcp, usage,
    allowedTools: agents.review.tools, system: agents.review.system,
    maxSteps: 15, contextTokens: cfg.contextTokens, verify: 'off',
    log: e => { if (e.type === 'tool') ui.toolLine(e.name, e.args); },
  });
  console.log(reviewRun.answer || '(no review)');
  history = reviewRun.messages.filter(m => m.role !== 'system');
  await persist();
  return true;
}

if (fromPi && !history.length) {
  const imported = await importPiSession(root);
  if (imported) {
    history = imported.messages;
    console.log(ui.dim(`imported pi session ${imported.id} (${history.length} messages)`));
  } else console.log(ui.dim('no pi session found for this directory'));
}
if (imageArg) {
  const { describeImage } = await import('../src/browser.js');
  console.log(await describeImage(makeClient(), imageArg, prompt || 'Describe this image.', mainRoot));
  mcp.stop(); rl.close(); process.exit(0);
}
ui.banner({ model: modelName(), cwd: mainRoot });
try {
  if (planMode && prompt) await runPlanned(prompt);
  else if (prompt) await handle(prompt);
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
