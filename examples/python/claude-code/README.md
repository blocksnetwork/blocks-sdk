# Claude Code Agent Example

Advanced example: wraps the Claude Code CLI as a Blocks agent, with real-time
streaming output via `ctx.create_stream()`.

**Category:** Advanced -- external tool wrapper

## Security: read this first

This agent turns a task from a remote caller into a prompt for a tool-using
model on your machine. A prompt can be hostile, so the agent limits what Claude
Code may do and does not rely on the model to behave:

- **No permission bypass.** The agent never passes `--dangerously-skip-permissions`.
  Claude Code runs headless (`-p`), where any tool outside the allow list is denied.
- **Read-only by default.** Only `Read`, `Grep` and `Glob` are allowed. `Bash`,
  `WebFetch`, `WebSearch`, `NotebookEdit` and `Task` are always denied, and
  there is no switch to turn them on.
- **The caller sets only the prompt.** A `cwd`, `tools`, `model` or
  `disableBashSafety` in a request is ignored. The working directory is a
  scratch directory the agent creates per task and deletes afterwards.
- **Writes are an operator choice.** `CC_EXAMPLE_ALLOW_WRITES=1` adds `Write`
  and `Edit`, confined to the scratch directory by Claude Code's default
  permission mode. Turn it on only inside a container or VM that holds no
  credentials, no SSH keys and none of your files, and that has no access to
  your network. The agent cannot check that for you. If you leave `ANTHROPIC_API_KEY`
  unset, the CLI uses your own `claude` login, so keep that login out of the
  container too.
- Set `CC_EXAMPLE_MAX_BUDGET_USD`, and use an Anthropic key you can revoke.

Each task is independent. For a multi-message conversation, use the Node
`claude-code` example, which serves sessions. A Python session version needs a
Python SDK release that carries sessions; there is none yet.

## Prerequisites

- Python 3.10+
- `claude` CLI on your PATH: `npm install -g @anthropic-ai/claude-code`
- An Anthropic API key ([console.anthropic.com](https://console.anthropic.com/)), or a logged-in `claude` CLI
- `BLOCKS_API_KEY` (run `blocks login` to generate)

## Setup and run

```bash
cd examples/python/claude-code
pip install -e .
cp .env.example .env   # set ANTHROPIC_API_KEY
blocks run
```

## Configuration

| Variable                    | Default                     | Description                                                 |
| --------------------------- | --------------------------- | ----------------------------------------------------------- |
| `ANTHROPIC_API_KEY`         | (the CLI's own login)       | Anthropic API key for the `claude` CLI                      |
| `CC_EXAMPLE_WORKDIR_ROOT`   | `<tmp>/claude-code-example` | Where per-task scratch directories are made                 |
| `CC_EXAMPLE_ALLOW_WRITES`   | off                         | `1` adds `Write` and `Edit` in the scratch directory        |
| `CC_EXAMPLE_READ_DIR`       | (none)                      | A directory Claude may read. Cannot be combined with writes |
| `CC_EXAMPLE_MODEL`          | (CLI default)               | Model, e.g. `sonnet`                                        |
| `CC_EXAMPLE_MAX_BUDGET_USD` | (none)                      | Dollar cap per task                                         |

## Input and output

Input: `{ "text": "Write a hello world in Python" }`

Output: one JSON artifact with `ok`, `text`, `filesChanged`, `toolCallCount`
and, when available, `durationMs`, `numTurns`, `totalCostUsd`.

The sample web app in `web/` still shows a working-directory field and a
session id; the agent ignores both.

Tests for the policy: `pip install pytest && pytest test_policy.py`.
