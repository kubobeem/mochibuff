# mochibuff

A tiny, dependency-free, Claude Code-style terminal coding agent that works with **any OpenAI-compatible API** — bring your own key, your own endpoint, your own model.

Started 2026-12-23. Inspired by [Codebuff / Freebuff](https://github.com/CodebuffAI/freebuff) (Apache-2.0) and its multi-agent ideas; this is a clean-room reimplementation focused on the terminal UX, not a fork. No ads, no account, no hosted service — just a CLI.

## Why

- **BYOK / any endpoint**: OpenAI, OpenRouter, DeepSeek, local llama.cpp / Ollama OpenAI-compat servers, or any provider that speaks `/v1/chat/completions` with tool calling.
- **Claude Code-like operation**: REPL with slash commands, streaming replies, tool-call display (`⏺ read_file(...)`), unified-diff preview before edits, permission prompts for anything that mutates your workspace, todo lists, sub-agents, MCP, session resume.
- **Zero dependencies**: plain Node.js ≥ 18. `npm install` installs nothing. Runs in Termux on Android.
- **Small enough to read**: ~2,600 lines of source, no build step.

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
- **pi coexistence** (see below).
- **Strange features** (see below). They work. Do not ask why.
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
GET  /status      same, as JSON (also written to status.json)
POST /message     {"text": "..."}   enqueue a task for the agent
POST /webhook     any JSON          generic webhook -> task prompt
POST /tasks       {"prompt": "..."} enqueue
POST /heartbeat   run the heartbeat checklist now
```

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

## Strange features

Things that live in the workspace alongside the memory and skills.
All of them work; none of them are load-bearing. Probably.

```text
mochibuff omikuji            today's fortune, seeded by date + git HEAD
                             (干支・六曜・lucky file/command included)
mochibuff haiku [text]       5-7-5 from text (default: recent commit messages)
mochibuff pet                the thing living in your terminal. It grows
                             with use, evolves, and gets lonely if ignored
mochibuff grave              deleted files rest here with epitaphs;
  grave bury <file>          the delete_file tool buries instead of unlinking
  grave resurrect <id>       bring one back
mochibuff capsule seal <YYYY-MM-DD> "<text>"   sealed until the date
  capsule list | open <id>   (AES-256-GCM; set MOCHIBUFF_CAPSULE_PASSPHRASE
                             to derive the key from a passphrase instead of
                             the workspace key file — then it is mathematics,
                             not just a promise)
mochibuff pomo 25 [label]    focus timer + BGM suggestion; the daemon
                             notices when it finishes and tells you
mochibuff dream              re-read past sessions, write a dream diary
                             (the daemon does this daily while idle;
                             dreamMs in config, 0 = never)
mochibuff nag                unsolicited refactor proposals in
                             suggestions/ — proposals only, never applied
                             (daemon: opt-in via nagMs)
mochibuff letter send <inbox-dir> "<text>"    write to another agent;
                             a copy is kept in letters/sent/
```

`SOUL.md` (workspace or project root) is loaded into the system prompt,
and the tone hint drifts with how much — and how late — you use
mochibuff. The pet knows. Slash versions: `/omikuji` `/calendar`
`/haiku` `/pet` `/pomo` `/dream` `/nag`.

## pi coexistence

mochibuff and [pi](https://github.com/earendil-works/pi-mono) can share a
project. They already agree on `AGENTS.md`. Beyond that, mochibuff speaks
pi's session format (`~/.pi/agent/sessions/--<cwd>--/*.jsonl`, JSONL v3 tree):

```text
/pi              status: agent dir, binary, shared files, session count (and π)
/pi sessions     list pi sessions recorded for this directory
/pi import [id]  continue a pi conversation inside mochibuff
/pi export       write this session as a pi session file (pi --session <file>)
/pi <prompt>     delegate one-shot to the pi binary, answer joins history
mochibuff --from-pi "keep going"   start from the latest pi session here
```

Imports follow pi's active branch (the `id`/`parentId` tree), convert tool
calls/results, and are read-only — mochibuff never edits pi's files except
the new file an explicit `/pi export` creates. `PI_CODING_AGENT_DIR` is
honoured. Why? Because two agents in one repo should hand work to each
other instead of starting over. Also π.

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
| `/pi ...` | pi coexistence: status / sessions / import / export / delegate |
| `/omikuji` `/calendar` `/haiku` | fortune / calendar / 5-7-5 |
| `/pet` `/pomo` `/dream` `/nag` | see Strange features |
| `/map` `/search <q>` `/plan <task>` | repo map / BM25 search / plan mode |
| `/memory` `/remember <text>` | persistent memory |
| `/skills` `/learn <name>` | saved procedures; save last exchange as one |
| `/diff` | `git diff` of the workspace |
| `/init` | write a `MOCHIBUFF.md` project guide |
| `/exit` | quit |

## Tools the model can call

`read_file` (line offset/limit), `write_file`, `edit_file` (exact replace,
ambiguity-checked), `list_files`, `glob`, `grep`, `bash`, `todo_write`,
`todo_read`, `web_fetch`, `search_code` (BM25), `delete_file` (buries in the graveyard, see
Strange features), `memory_search`, `memory_write`, `skill_read`,
`skill_save`, `task` (sub-agents), plus any MCP tools.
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
  "prices": { "gpt-4o-mini": [0.15, 0.6] },
  "gateway": { "host": "127.0.0.1", "port": 18790, "token": "", "autoApprove": false },
  "heartbeatMs": 1800000,
  "dreamMs": 86400000,
  "nagMs": 0,
  "repoMap": true,
  "autoContext": true,
  "verify": "syntax",
  "cacheTtlMs": 86400000,
  "models": { "cheap": "gpt-4o-mini", "strong": "gpt-4o" },
  "routing": true,
  "notifyWebhook": "",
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
src/pi.js          pi coexistence (session import/export/delegate)
src/daemon.js      gateway daemon: HTTP API, heartbeat, cron, inbox, queue
src/cron.js        schedule parsing (cron expr + "daily 07:00" phrases)
src/memory.js      MEMORY.md, daily notes, heartbeat checklist, extraction
src/skills.js      SKILL.md loading, index, save (self-improvement)
src/queue.js       persistent task queue with retry/backoff
src/perf.js        repo map, BM25 search, verify, caches, routing, eval
src/weird.js       strange features (omikuji, pet, graveyard, capsules,
                   pomodoro, soul/mood, dreaming, nagging, letters)
examples/          systemd unit, Termux:Boot script, HEARTBEAT.md sample
src/diff.js        unified diff (LCS, hunks)
src/ui.js          opencode-style ANSI UI
```

## Tests

```bash
npm test   # node --test, 58 tests: mock E2E, tools, diff, context,
           # sessions, config, agents/commands, sub-agents, MCP, streaming, pi,
           # cron, memory, skills, queue, gateway HTTP/heartbeat/inbox,
           # strange + performance features
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
