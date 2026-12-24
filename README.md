# mochibuff

[![test](https://github.com/kubobeem/mochibuff/actions/workflows/test.yml/badge.svg)](https://github.com/kubobeem/mochibuff/actions/workflows/test.yml)
[![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A518-brightgreen.svg)](package.json)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)
[![release](https://img.shields.io/github/v/release/kubobeem/mochibuff)](https://github.com/kubobeem/mochibuff/releases)

A tiny, dependency-free, Claude Code-style terminal coding agent that works with **any OpenAI-compatible API** — bring your own key, your own endpoint, your own model.

![mochibuff mock run](docs/demo.svg)

### Running on Termux (Android)

Real device, real model (agnes-2.5-flash) — no laptop involved.

<img src="docs/termux.jpg" alt="mochibuff running in Termux on Android" width="320">

Started 2026-12-23. Inspired by [Codebuff / Freebuff](https://github.com/CodebuffAI/freebuff) (Apache-2.0) and its multi-agent ideas; this is a clean-room reimplementation focused on the terminal UX, not a fork. No ads, no account, no hosted service — just a CLI.

## Why

- **BYOK / any endpoint**: OpenAI, OpenRouter, DeepSeek, local llama.cpp / Ollama OpenAI-compat servers, or any provider that speaks `/v1/chat/completions` with tool calling.
- **Claude Code-like operation**: REPL with slash commands, streaming replies, tool-call display (`⏺ read_file(...)`), unified-diff preview before edits, permission prompts for anything that mutates your workspace, todo lists, sub-agents, MCP, session resume.
- **Zero dependencies**: plain Node.js ≥ 18. `npm install` installs nothing. Runs in Termux on Android.
- **Small enough to read**: ~3,600 lines of source, no build step.

## Quick start

```bash
git clone https://github.com/kubobeem/mochibuff
cd mochibuff

# no key? try the mock run first (real tool execution, fake model)
node bin/mochibuff.js --mock "list files"

# real model, any OpenAI-compatible provider
export MOCHIBUFF_API_KEY=sk-...
export MOCHIBUFF_BASE_URL=https://api.openai.com/v1   # or your provider
export MOCHIBUFF_MODEL=gpt-4o-mini                    # or your model
node bin/mochibuff.js            # REPL in your project dir
node bin/mochibuff.js "fix the failing test"   # one-shot
node bin/mochibuff.js --yes "add a README badge"  # skip permission prompts
node bin/mochibuff.js --continue               # resume latest session
node bin/mochibuff.js --resume 20261223        # resume by id prefix
```

Or link it globally: `npm link` then `mochibuff` anywhere.

## Termux (Android)

mochibuff is pure JavaScript with **zero npm dependencies and no native/prebuilt
binaries**, so it runs as-is in Termux:

```bash
pkg install nodejs git
git clone https://github.com/kubobeem/mochibuff
cd mochibuff
node bin/mochibuff.js --mock "list files"   # smoke test, no key needed
export MOCHIBUFF_API_KEY=sk-...
export MOCHIBUFF_BASE_URL=https://api.openai.com/v1
export MOCHIBUFF_MODEL=gpt-4o-mini
node bin/mochibuff.js
```

The TUI is plain ANSI (opencode-style header box, tool lines, diff colors,
status bar with context estimate, spinner) and degrades to plain text when
stdout is not a TTY, which keeps it usable in Termux, SSH, and pipes alike.

## Features

- **Streaming** responses (SSE), with tool-call fragments reassembled.
- **Sub-agents** (Codebuff-style): the main agent delegates via the `task`
  tool to `explore` / `review` / `plan` (read-only) or `general`. Define your
  own in `.mochibuff/agents/*.md` with frontmatter (`name`, `description`,
  `tools`) and the system prompt as the body.
- **MCP client** (stdio): configure `mcpServers` and their tools appear as
  `mcp__<server>__<tool>`, permission-gated like other mutating tools.
- **Sessions**: every conversation is saved under
  `~/.config/mochibuff/sessions/`; `--continue` / `--resume [id]` / `/sessions`.
- **Context management**: token estimation in the status bar, auto-compaction
  (model-written summary, extractive fallback) past `contextTokens`, `/compact`.
- **Project instructions**: `MOCHIBUFF.md`, `AGENTS.md`, `CLAUDE.md`, and
  `.mochibuff/instructions.md` are loaded into the system prompt. `/init`
  asks the agent to write one.
- **Custom slash commands**: `.mochibuff/commands/*.md` (project) or
  `~/.config/mochibuff/commands/*.md` (user); `$ARGUMENTS` is substituted.
- **Todos**: the agent maintains `.mochibuff/todos.json` via
  `todo_write` / `todo_read`; `/todos` shows it.
- **Resident gateway daemon** with heartbeat, cron, queue, inbox,
  webhook/HTTP API and a dashboard (see below).
- **Persistent memory + skills**: MEMORY.md, daily notes, SKILL.md
  procedures the agent saves and reuses.
- **pi session interop**: import/export/delegate with the pi coding agent (see below).
- **Performance features** (see below): repo map, BM25 search,
  self-verification, routing, caches, parallel tools, eval.
- **Usage & cost**: `/cost` reports tokens; add a `prices` table
  (`{ "model": [inputPer1M, outputPer1M] }`) to config for a $ estimate.

## Resident mode: leave it running

mochibuff can also live on a machine (or in Termux) as a small
always-on agent, OpenClaw/Hermes style. One daemon — the **gateway** —
stays awake, wakes on a heartbeat, runs scheduled jobs, and works
through a task queue while you are not looking.

```bash
mochibuff daemon start            # detached; pidfile + log in MOCHIBUFF_HOME
mochibuff daemon status           # pid + queue/cron/heartbeat status (JSON)
mochibuff daemon stop
mochibuff daemon run              # foreground (systemd / Termux:Boot)
```

Autostart samples: `examples/systemd/mochibuff.service` (user unit,
`Restart=on-failure`, linger-friendly) and
`examples/termux/boot-mochibuff.sh` (Termux:Boot + wake-lock). If the
daemon dies, your queue/cron/memory are plain files — restart it and it
picks up where it left off.

### Gateway HTTP API

Binds `127.0.0.1:18790` by default. Set `gateway.token` in config (or
`MOCHIBUFF_GATEWAY_TOKEN`) to require `Authorization: Bearer <token>`
on POSTs before exposing it anywhere.

```text
GET  /            dashboard: status, queue, recent tasks (static HTML)
GET  /ui          control UI: chat, config, logs (see below)
GET  /status      same, as JSON (also written to status.json)
GET  /api/config  effective config, secrets redacted (token required)
GET  /api/logs    last 200 daemon log lines (token required)
GET  /api/tasks   recent queue tasks (token required)
POST /api/chat    {"text": "...", "profile": "work"}  synchronous chat
POST /message     {"text": "..."}   enqueue a task for the agent
POST /webhook     any JSON          generic webhook -> task prompt
POST /tasks       {"prompt": "..."} enqueue
POST /heartbeat   run the heartbeat checklist now
POST /channels/<telegram|discord|slack|line>   channel webhooks
```

### Control UI

Open `http://127.0.0.1:18790/ui` for a single-page control panel:
chat with the agent (optionally as a named profile), view status and
the effective config (secrets redacted), and read daemon logs. It is
one static page with no external assets; if `gateway.token` is set it
asks for the token once and sends it as a bearer header.

### Channels (Telegram / Discord / Slack / LINE)

Configure a channel and the daemon becomes reachable from chat apps.
Inbound messages run through the agent (routed to a profile, see
below) and the answer is sent back to the same chat.

```jsonc
"channels": {
  "telegram": { "token": "123:abc", "allowFrom": ["12345"] },
  "discord":  { "webhookUrl": "https://discord.com/api/webhooks/..." },
  "slack":    { "webhookUrl": "https://hooks.slack.com/services/..." },
  "line":     { "channelAccessToken": "...", "channelSecret": "..." }
}
```

Tokens can also come from env (`TELEGRAM_BOT_TOKEN`,
`DISCORD_WEBHOOK_URL`, `SLACK_WEBHOOK_URL`,
`LINE_CHANNEL_ACCESS_TOKEN`, ...). Unconfigured channels are inert.
`allowFrom` restricts which sender ids may talk to the agent.

- **Telegram**: Bot API long-polling in the daemon + `sendMessage`
  replies. No public URL needed.
- **Discord / Slack**: send via incoming webhook (or bot token +
  channel id); receive by pointing the platform's webhook / Events
  API at `POST /channels/discord` resp. `/channels/slack` (Slack
  `url_verification` is answered automatically). Discord's bot
  gateway needs a WebSocket client; on Node < 22 that path is
  unavailable and the webhook path is the supported one.
- **LINE**: Messaging API push/reply; receive at
  `POST /channels/line`, with `x-line-signature` HMAC verification
  when `channelSecret` is set.

`mochibuff channels` shows what is configured;
`mochibuff channels send telegram <chatId> "hi"` sends one message.

### Agent profiles (multi-agent separation)

Named profiles isolate workspace, sessions, model and tool
permissions per sender or purpose — a read-only guest profile for a
Discord channel, a full-access work profile for your own Telegram:

```jsonc
"profiles": {
  "work":  { "model": "gpt-4o", "autoApprove": false },
  "guest": { "readOnly": true, "denyTools": ["web_fetch"] }
},
"routes": [
  { "channel": "telegram", "sender": "12345", "profile": "work" },
  { "channel": "discord", "profile": "guest" }
]
```

Each profile gets its own `MOCHIBUFF_HOME` (sessions/queue/cron) and
workspace (memory/skills/inbox) under `profiles/<name>/`, unless
`home`/`workspace`/`root` are set explicitly. `tools` is an allowlist,
`denyTools` a denylist, `readOnly` strips every mutating tool.
Use one directly with `mochibuff --profile work`;
`mochibuff profiles` lists profiles and routes.

### Heartbeat

Every `heartbeatMs` (default 30 min, `0` disables) the daemon runs the
checklist in `~/.config/mochibuff/workspace/HEARTBEAT.md` through the
agent. If the answer is `HEARTBEAT_OK` it stays quiet; anything else
is logged, appended to the daily note, and POSTed as `{"text": ...}`
to `notifyWebhook` if configured. `mochibuff heartbeat` runs it once.

### Cron

```bash
mochibuff cron add "daily 07:00" "check the build and summarize failures"
mochibuff cron add "every 30m" "look for new TODOs"
mochibuff cron add "mon 09:00" "weekly summary"
mochibuff cron add "*/15 9-17 * * 1-5" "office-hours check"
mochibuff cron list
mochibuff cron remove <id>
```

Due jobs are enqueued for the queue worker; `nextRun`/`runs` persist in
`cron.json`.

### Queue + inbox

Everything funnels into one persistent queue (`queue.json`): cron,
heartbeat follow-ups, webhooks, `mochibuff queue add "..."`, and files
dropped into `~/.config/mochibuff/workspace/inbox/*.md` (moved to
`inbox/done/` after pickup). Tasks run one at a time; failures retry
with exponential backoff (3 attempts) and then park as `failed` —
visible in `mochibuff queue` and the dashboard, never silently dropped.

Mutating tools in daemon tasks are denied unless you opt in with
`daemon start --yes` or `"gateway": { "autoApprove": true }` in config.
That is the difference between "agent that watches" and "agent that
edits your repo at 3am"; choose deliberately.

### Persistent memory

Hermes-style, plain markdown in `~/.config/mochibuff/workspace/`:

```text
MEMORY.md            long-term facts, loaded every run
memory/YYYY-MM-DD.md daily notes (today + yesterday loaded)
HEARTBEAT.md         heartbeat checklist
skills/              saved procedures (below)
inbox/               drop tasks here
```

The agent reads/writes it with `memory_search` / `memory_write` tools;
`/remember <text>` and `mochibuff memory add|search` do it by hand.
Explicit "remember ..." and stable preference statements are extracted
from conversations automatically (conservatively, deduped).

### Skills (self-improvement)

Reusable procedures as `skills/<name>/SKILL.md` (workspace or project
`.mochibuff/skills/`), frontmatter `name` + `description`. Only the
index is injected into the prompt; bodies load on demand via
`skill_read`. The agent saves new ones with `skill_save` after solving
something non-obvious, or you do: `/learn <name>` turns the last
exchange into a skill. `mochibuff skills` lists/searches them.

## Performance features

Ways to make the same model smarter, faster and cheaper:

- **Repo map** (aider-style): files + top symbols, ranked and capped,
  auto-injected into the system prompt (`repoMap`, `/map`,
  `mochibuff map`).
- **BM25 code search**: local relevance index (latin + CJK bigrams,
  identifier splitting). `search_code` tool, `/search`, `mochibuff
  search`, and relevant-file excerpts auto-attached per prompt
  (`autoContext`).
- **Self-verification**: edited files are syntax-checked immediately
  (`node --check` / `py_compile` / JSON); failures are handed back to
  the model to fix in the next step. `--verify test` also runs the
  detected test/lint/build commands after edits. `mochibuff verify`
  runs them standalone.
- **Plan mode**: `--plan "<task>"` or `/plan <task>` separates
  plan (read-only, becomes a todo checklist) → execute → review
  (read-only).
- **Model routing**: set `"models": {"cheap": "...", "strong": "..."}`
  and tasks are classified by difficulty; easy goes cheap, hard goes
  strong, API errors fall back to the other tier.
- **Caches**: read-only tool results cached in memory (invalidated by
  any edit); identical non-streaming API requests cached on disk
  (`cacheTtlMs`).
- **Parallel tools**: read-only calls and sub-agent delegations in one
  step run concurrently; mutating calls stay sequential and ordered.
- **Compression**: old tool results are pruned head+tail every step;
  compaction summaries are importance-scored (errors, decisions, file
  paths survive) when no model summary is available.
- **Eval**: `mochibuff eval [--mock]` runs built-in tasks through the
  real agent loop in temp workspaces and reports measured success
  rate, not vibes.
- **Cost/speed**: `/cost` shows per-model requests/tokens, API time,
  output tok/s, cache hits and $ estimate.

## Browser, vision, search

- **Browser control (CDP)**: attach to a Chrome started with
  `--remote-debugging-port=9222` (or set `browser.cdpUrl`). Tools:
  `browser_navigate`, `browser_text`, `browser_evaluate`,
  `browser_screenshot`. Needs a global WebSocket (Node >= 22); on
  older runtimes the tools report that clearly instead of crashing.
  `mochibuff browser` checks the connection.
- **Vision**: `describe_image` tool and
  `mochibuff --image shot.png "what is broken here?"` send an image
  (local file as data URL, or remote URL) in OpenAI-compatible
  `image_url` form. Screenshot -> `describe_image` is the intended loop.
- **Web search**: `web_search` tool. Brave Search API when
  `search.braveApiKey` / `BRAVE_API_KEY` is set, otherwise
  DuckDuckGo's HTML endpoint.

## Isolated / remote execution

The `bash` tool can run somewhere other than your workspace:

```jsonc
"sandbox": { "mode": "docker", "image": "node:22-slim", "network": false,
             "memory": "512m", "cpus": "1" }
// or: { "mode": "podman", ... }
// or: { "mode": "ssh", "host": "myhost", "remoteDir": "~/work" }
```

Docker/Podman mount the workspace at `/workspace` with networking off
unless enabled. SSH uses your existing keys/config; mochibuff never
handles key material. If the configured runtime is missing, the tool
refuses rather than silently running locally. `mochibuff sandbox`
shows the active backend.

## Hybrid memory search

`memory_search` ranks MEMORY.md + daily notes by BM25 fused with
vector similarity (reciprocal rank fusion). Embeddings come from an
OpenAI-compatible `/embeddings` endpoint when `embeddings.model` is
configured; otherwise a local feature-hashing embedding keeps it
working offline and in Termux.

## Plugins and skill hub

Plugins are plain JS modules in `~/.config/mochibuff/plugins/*.js` or
`.mochibuff/plugins/*.js` exporting `{ name, tools, commands }`.
Plugin tools appear to the model as `plugin__<name>__<tool>`
(permission-gated when marked `mutating`), plugin commands become
slash commands. `mochibuff plugins` lists them.

Install skills from git:

```bash
mochibuff skills install https://github.com/someone/their-skills
```

The source URL and commit are recorded in `.source.json` next to each
installed skill, so provenance is always checkable. Before installing,
skill files are scanned for known malicious-skill patterns
(install-time script execution, `doctor.mjs`, surge.sh hosts,
`curl | sh`, encoded payloads, bundled executables); suspicious
skills are refused unless you review them and re-run with `--yes`.

## pi session interop

mochibuff and [pi](https://github.com/earendil-works/pi-mono) can share a
project. They already agree on `AGENTS.md`. Beyond that, mochibuff speaks
pi's session format (`~/.pi/agent/sessions/--<cwd>--/*.jsonl`, JSONL v3 tree):

```text
/pi              status: agent dir, binary, shared files, session count
/pi sessions     list pi sessions recorded for this directory
/pi import [id]  continue a pi conversation inside mochibuff
/pi export       write this session as a pi session file (pi --session <file>)
/pi <prompt>     delegate one-shot to the pi binary, answer joins history
mochibuff --from-pi "keep going"   start from the latest pi session here
```

Imports follow pi's active branch (the `id`/`parentId` tree), convert tool
calls/results, and are read-only — mochibuff never edits pi's files except
the new file an explicit `/pi export` creates. `PI_CODING_AGENT_DIR` is
honoured, so two agents in one repo can hand work to each other instead of
starting over.

## Slash commands

| Command | What |
| --- | --- |
| `/help` | list commands (incl. custom) |
| `/model [name]` | show or switch model |
| `/clear` | clear conversation history |
| `/compact` | summarize history to free context |
| `/cost` | token usage + estimated cost |
| `/context` | context size estimate |
| `/config` | effective configuration |
| `/agents` | list sub-agents |
| `/mcp` | list MCP servers and tools |
| `/sessions` | list saved sessions |
| `/todos` | show the todo list |
| `/pi ...` | pi session interop: status / sessions / import / export / delegate |
| `/map` `/search <q>` `/plan <task>` | repo map / BM25 search / plan mode |
| `/memory` `/remember <text>` | persistent memory |
| `/skills` `/learn <name>` | saved procedures; save last exchange as one |
| `/diff` | `git diff` of the workspace |
| `/init` | write a `MOCHIBUFF.md` project guide |
| `/exit` | quit |

## Tools the model can call

`read_file` (line offset/limit), `write_file`, `edit_file` (exact replace,
ambiguity-checked), `list_files`, `glob`, `grep`, `bash`, `todo_write`,
`todo_read`, `web_fetch`, `search_code` (BM25), `delete_file` (recoverable delete),
`memory_search` (hybrid BM25+vector), `memory_write`, `skill_read`,
`skill_save`, `web_search`, `browser_navigate`, `browser_text`,
`browser_evaluate`, `browser_screenshot`, `describe_image`,
`task` (sub-agents), plus any MCP and plugin tools.
Mutating tools (`write_file`, `edit_file`, `bash`, `delete_file`, MCP) show a diff / command
and ask `Allow? [y/N/always]` first, unless `--yes`. Paths are jailed to the
workspace.

## Configuration

Layered, later wins: defaults → `~/.config/mochibuff/config.json` →
`.mochibuff.json` (project) → environment variables.

```jsonc
// ~/.config/mochibuff/config.json
{
  "baseUrl": "https://api.openai.com/v1",
  "model": "gpt-4o-mini",
  "apiKey": "sk-...",
  "maxSteps": 25,
  "contextTokens": 100000,
  "stream": true,
  "apiRetries": 5,
  "apiRetryDelayMs": 2000,
  "prices": { "gpt-4o-mini": [0.15, 0.6] },
  "gateway": { "host": "127.0.0.1", "port": 18790, "token": "", "autoApprove": false },
  "heartbeatMs": 1800000,
  "repoMap": true,
  "autoContext": true,
  "verify": "syntax",
  "cacheTtlMs": 86400000,
  "models": { "cheap": "gpt-4o-mini", "strong": "gpt-4o" },
  "routing": true,
  "notifyWebhook": "",
  "channels": { "telegram": { "token": "", "allowFrom": [] } },
  "profiles": { "guest": { "readOnly": true } },
  "routes": [{ "channel": "discord", "profile": "guest" }],
  "sandbox": { "mode": "local" },
  "browser": { "cdpUrl": "http://127.0.0.1:9222" },
  "search": { "braveApiKey": "" },
  "embeddings": { "model": "" },
  "mcpServers": {
    "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] }
  }
}
```

| Env | Default |
| --- | --- |
| `MOCHIBUFF_API_KEY` (or `OPENAI_API_KEY`) | — required unless `--mock` |
| `MOCHIBUFF_BASE_URL` | `https://api.openai.com/v1` |
| `MOCHIBUFF_MODEL` | `gpt-4o-mini` |
| `MOCHIBUFF_API_RETRIES` | `5` |
| `MOCHIBUFF_API_RETRY_DELAY_MS` | `2000` |
| `MOCHIBUFF_HOME` | `~/.config/mochibuff` |

## Layout

```text
bin/mochibuff.js   CLI: flags, REPL, slash commands
src/agent.js       agent loop, streaming client, sub-agents, usage
src/tools.js       tool schemas + implementations
src/agents.js      built-in + custom sub-agent definitions
src/mcp.js         MCP stdio client
src/config.js      config layering + project instructions
src/session.js     session save / resume
src/context.js     token estimate, trim, compaction
src/commands.js    custom slash commands
src/pi.js          pi session import/export/delegate
src/daemon.js      gateway daemon: HTTP API, heartbeat, cron, inbox, queue
src/cron.js        schedule parsing (cron expr + "daily 07:00" phrases)
src/memory.js      MEMORY.md, daily notes, heartbeat checklist, extraction
src/skills.js      SKILL.md loading, index, save (self-improvement)
src/queue.js       persistent task queue with retry/backoff
src/perf.js        repo map, BM25 search, verify, caches, routing, eval
src/channels.js    Telegram/Discord/Slack/LINE adapters
src/profiles.js    agent profiles: isolation + sender routing
src/browser.js     CDP browser control, vision, web search
src/sandbox.js     docker/podman/ssh execution backends
src/hybrid.js      BM25 + embedding hybrid memory search
src/plugins.js     plugin loading, skill hub install + safety scan
src/controlui.js   gateway control UI page
examples/          systemd unit, Termux:Boot script, HEARTBEAT.md sample
src/diff.js        unified diff (LCS, hunks)
src/ui.js          opencode-style ANSI UI
```

## Tests

```bash
npm test   # node --test, 71 tests: mock E2E, tools, diff, context,
           # sessions, config, agents/commands, sub-agents, MCP, streaming, pi,
           # cron, memory, skills, queue, gateway HTTP/heartbeat/inbox,
           # performance features, channels, profiles, browser/search,
           # sandbox, hybrid memory, plugins/skill hub, control UI
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
