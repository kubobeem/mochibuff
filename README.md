# mochibuff

A tiny, dependency-free, Claude Code-style terminal coding agent that works with **any OpenAI-compatible API** — bring your own key, your own endpoint, your own model.

Started 2026-12-23. Inspired by [Codebuff / Freebuff](https://github.com/CodebuffAI/freebuff) (Apache-2.0) and its multi-agent ideas; this is a clean-room reimplementation focused on the terminal UX, not a fork. No ads, no account, no hosted service — just a CLI.

## Why

- **BYOK / any endpoint**: OpenAI, OpenRouter, DeepSeek, local llama.cpp / Ollama OpenAI-compat servers, or any provider that speaks `/v1/chat/completions` with tool calling.
- **Claude Code-like operation**: REPL with slash commands, streaming replies, tool-call display (`⏺ read_file(...)`), unified-diff preview before edits, permission prompts for anything that mutates your workspace, todo lists, sub-agents, MCP, session resume.
- **Zero dependencies**: plain Node.js ≥ 18. `npm install` installs nothing. Runs in Termux on Android.
- **Small enough to read**: ~1,200 lines of source, no build step.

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
- **pi coexistence** (see below).
- **Usage & cost**: `/cost` reports tokens; add a `prices` table
  (`{ "model": [inputPer1M, outputPer1M] }`) to config for a $ estimate.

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
| `/diff` | `git diff` of the workspace |
| `/init` | write a `MOCHIBUFF.md` project guide |
| `/exit` | quit |

## Tools the model can call

`read_file` (line offset/limit), `write_file`, `edit_file` (exact replace,
ambiguity-checked), `list_files`, `glob`, `grep`, `bash`, `todo_write`,
`todo_read`, `web_fetch`, `task` (sub-agents), plus any MCP tools.
Mutating tools (`write_file`, `edit_file`, `bash`, MCP) show a diff / command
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
src/diff.js        unified diff (LCS, hunks)
src/ui.js          opencode-style ANSI UI
```

## Tests

```bash
npm test   # node --test, 25 tests: mock E2E, tools, diff, context,
           # sessions, config, agents/commands, sub-agents, MCP, streaming, pi
```

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
