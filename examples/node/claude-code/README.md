# Claude Code Agent (Node.js)

Advanced example: wraps the Claude Code CLI as a Blocks agent. In a session,
each message resumes the same Claude Code conversation.

**Category:** Advanced -- external tool wrapper

> **Experimental.** Sessions are a preview in the Node SDK and may change
> before general availability.

## Security: read this first

This agent turns a message from a remote caller into a prompt for a tool-using
model on your machine. A prompt can be hostile, so the agent limits what Claude
Code may do and does not rely on the model to behave:

- **No permission bypass.** The agent never passes `--dangerously-skip-permissions`.
  Claude Code runs headless (`-p`), where any tool outside the allow list is
  denied.
- **Read-only by default.** Only `Read`, `Grep` and `Glob` are allowed.
  `Bash`, `WebFetch`, `WebSearch`, `NotebookEdit` and `Task` are always denied,
  and there is no switch to turn them on.
- **The caller sets only the prompt.** A `cwd`, `tools` or `model` in a message
  is ignored. The working directory is a scratch directory the agent creates
  per session (or per task) and deletes when it ends.
- **Writes are an operator choice.** `CC_EXAMPLE_ALLOW_WRITES=1` adds `Write` and
  `Edit`, confined to the scratch directory by Claude Code's default
  permission mode. Turn it on only inside a container or VM that holds no
  credentials, no SSH keys and none of your files, and that has no access to
  your network. The agent cannot check that for you. If you leave `ANTHROPIC_API_KEY`
  unset, the CLI uses your own `claude` login, so keep that login out of the
  container too.
- Do not set `ANTHROPIC_API_KEY` to a key you cannot afford to leak, and set
  `CC_EXAMPLE_MAX_BUDGET_USD`.

## Prerequisites

- **Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later**
- **`claude` CLI** on your PATH: `npm install -g @anthropic-ai/claude-code`
- **Anthropic API key** from <https://console.anthropic.com/>, or a logged-in `claude` CLI
- **`BLOCKS_API_KEY`** (run `blocks login --write-env`)

## Setup

```bash
cd examples/node/claude-code
npm install
cp .env.example .env
# Edit .env: set ANTHROPIC_API_KEY, or leave it unset to use your claude login
```

## Run

```bash
blocks register
npm run start:sessions   # serves sessions and tasks
npm run consumer:session # in another terminal: opens a session, sends two messages
```

`blocks run` serves tasks only.

## Configuration

| Variable                    | Default                      | Description                                                  |
| --------------------------- | ---------------------------- | ------------------------------------------------------------ |
| `ANTHROPIC_API_KEY`         | (the CLI's own login)        | Anthropic API key for the `claude` CLI                       |
| `CC_EXAMPLE_WORKDIR_ROOT`   | `<tmp>/claude-code-example`  | Where per-session scratch directories are made               |
| `CC_EXAMPLE_ALLOW_WRITES`   | off                          | `1` adds `Write` and `Edit` in the scratch directory         |
| `CC_EXAMPLE_READ_DIR`       | (none)                       | A directory Claude may read. Cannot be combined with writes  |
| `CC_EXAMPLE_MODEL`          | (CLI default)                | Model, e.g. `sonnet`                                         |
| `CC_EXAMPLE_MAX_BUDGET_USD` | (none)                       | Dollar cap per run                                           |

## How it works

1. `onSessionOpen` creates `<root>/<sessionId>`. The id is checked against
   `[A-Za-z0-9_-]` and the resolved path must stay under the root.
2. Each exchange takes the prompt from the message and runs
   `claude -p --output-format stream-json` with `--resume` on the Claude Code
   conversation of this session. The resume id is kept in memory only.
3. The reply is a JSON artifact: the text, tool-call count, files changed and
   cost.
4. `onSessionClose` deletes the directory.

Tests for the policy: `npm test`.
