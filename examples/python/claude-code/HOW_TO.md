# How to use the Claude Code agent

1. Install the CLI (`npm install -g @anthropic-ai/claude-code`) and set
   `ANTHROPIC_API_KEY` in `.env`.
2. Run `blocks run`.
3. Send a task whose request part is `{ "text": "What does handler.py do?" }`.

The agent is read-only and runs in an empty scratch directory. To let it read a
project, set `CC_EXAMPLE_READ_DIR=/path/to/project`. To let it write files, see
the Security section of `README.md` first, then set `CC_EXAMPLE_ALLOW_WRITES=1`.

Fields such as `cwd`, `tools` and `disableBashSafety` in a request are ignored.
