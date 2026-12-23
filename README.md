# mochibuff

A tiny, dependency-free, Claude Code-style terminal coding agent that works with **any OpenAI-compatible API** — bring your own key, your own endpoint, your own model.

Started 2026-12-23. Inspired by [Codebuff / Freebuff](https://github.com/CodebuffAI/freebuff) (Apache-2.0) and its multi-agent ideas; this is a clean-room, single-file-feel reimplementation focused on the terminal UX, not a fork. No ads, no account, no hosted service — just a CLI.

## Why

- **BYOK / any endpoint**: OpenAI, OpenRouter, DeepSeek, local llama.cpp / Ollama OpenAI-compat servers, or any provider that speaks `/v1/chat/completions` with tool calling.
- **Claude Code-like operation**: REPL with slash commands, tool-call display (`⏺ read_file(...)`), diff preview before edits, and permission prompts for anything that mutates your workspace.
- **Zero dependencies**: plain Node.js ≥ 18. `npm install` installs nothing.
- **Small enough to read**: the whole agent is ~400 lines.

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
status bar, spinner) and degrades to plain text when stdout is not a TTY,
which keeps it usable in Termux, SSH, and pipes alike.

## Demo (mock mode, real tools)

```text
$ node bin/mochibuff.js --mock "list files"
╭──────────────────────────────────────────────────────────────────────────────╮
│  mochibuff · tiny coding agent for any OpenAI-compatible API
│  model: mock   cwd: /home/you/mochibuff
╰──────────────────────────────────────────────────────────────────────────────╯
  /help commands · /model · /diff · /clear · /exit · mutating tools ask first

┃ list files
⏺ list_files({})
  ⎿ .gitignore
Mock run OK. I listed the workspace via the list_files tool and got:
.gitignore
LICENSE
NOTICE
README.md
bin/mochibuff.js
package.json
src/agent.js
src/tools.js
src/ui.js
test/agent.test.js
────────────────────────────────────────────────────────────────────────────────
 mock · 1 tool steps · ctrl+c to interrupt
```

## Slash commands

| Command | What |
| --- | --- |
| `/help` | list commands |
| `/model` | show current model + endpoint |
| `/clear` | clear conversation history |
| `/diff` | `git diff` of the workspace |
| `/init` | ask the agent to write a `MOCHIBUFF.md` project guide |
| `/exit` | quit |

## Tools the model can call

`read_file`, `write_file`, `edit_file` (exact replace), `list_files`, `grep`, `bash`.
Mutating tools (`write_file`, `edit_file`, `bash`) show a diff / command and ask
`Allow? [y/N/always]` first, unless `--yes`. Paths are jailed to the workspace.

## Configuration

| Env | Default |
| --- | --- |
| `MOCHIBUFF_API_KEY` (or `OPENAI_API_KEY`) | — required unless `--mock` |
| `MOCHIBUFF_BASE_URL` | `https://api.openai.com/v1` |
| `MOCHIBUFF_MODEL` | `gpt-4o-mini` |

## Tests

```bash
npm test   # node --test, 4 tests: mock end-to-end, edit tools, path jail, permission denial
```

## Roadmap

- Streaming responses
- Sub-agents (file-picker / reviewer), Codebuff-style
- MCP client support
- Session resume

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
