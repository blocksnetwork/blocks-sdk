"""
Claude Code handler.

Runs the ``claude`` CLI headless for each task and returns its answer, with the
text streamed to the consumer when a stream was negotiated. Read ./README.md
before enabling writes.

Safety model (see policy.py): no permission bypass, no Bash, read-only tools by
default, and a scratch working directory the agent creates for each task and
deletes afterwards. A request carries only a prompt; the tools, directory and
model come from the operator's environment.

Environment:
  ANTHROPIC_API_KEY            used by the claude CLI; unset, it uses its own login
  CC_EXAMPLE_WORKDIR_ROOT      scratch root (default: <tmp>/claude-code-example)
  CC_EXAMPLE_ALLOW_WRITES      "1" adds Write and Edit inside the scratch directory
  CC_EXAMPLE_READ_DIR          a directory Claude may read (not with writes)
  CC_EXAMPLE_MODEL             e.g. "sonnet"
  CC_EXAMPLE_MAX_BUDGET_USD    dollar cap per task
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import logging
import os
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, Optional

from blocks_network.types import StartTaskMessage, TaskContext


def _load_policy_module():
    # The runner loads this file by path, so a plain `import policy` would not find the sibling.
    spec = importlib.util.spec_from_file_location("_claude_code_policy", Path(__file__).with_name("policy.py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module  # dataclasses looks the module up by name
    spec.loader.exec_module(module)
    return module


_policy = _load_policy_module()
build_claude_args, extract_prompt, load_policy = _policy.build_claude_args, _policy.extract_prompt, _policy.load_policy

logger = logging.getLogger(__name__)


def _artifact(payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"artifacts": [{"data": json.dumps(payload), "mimeType": "application/json"}]}


def _error_artifact(error_type: str, message: str) -> Dict[str, Any]:
    return _artifact({"ok": False, "errorType": error_type, "error": message})


def handler(task: StartTaskMessage, ctx: Optional[TaskContext] = None) -> Dict[str, Any]:
    if not shutil.which("claude"):
        return _error_artifact(
            "ConfigurationError",
            "claude CLI not found on PATH. Install it with: npm install -g @anthropic-ai/claude-code",
        )
    prompt = extract_prompt(task.request_parts or [])
    if not prompt:
        return _error_artifact("InputError", "Send a text prompt.")
    try:
        policy = load_policy()
    except ValueError as exc:
        return _error_artifact("ConfigurationError", str(exc))

    root = Path(os.environ.get("CC_EXAMPLE_WORKDIR_ROOT") or Path(tempfile.gettempdir()) / "claude-code-example")
    root.mkdir(parents=True, exist_ok=True)
    cwd = tempfile.mkdtemp(prefix="task-", dir=root)
    try:
        return asyncio.run(_run_claude(build_claude_args(policy, prompt), cwd, ctx))
    except Exception as exc:
        logger.exception("Claude Code run failed")
        return _error_artifact(type(exc).__name__, str(exc))
    finally:
        shutil.rmtree(cwd, ignore_errors=True)


def _apply_event(event: Dict[str, Any], state: Dict[str, Any], stream: Any) -> None:
    etype = event.get("type")
    if etype == "stream_event":
        inner = event.get("event") or {}
        delta = inner.get("delta") or {}
        if inner.get("type") == "content_block_delta" and delta.get("type") == "text_delta":
            if delta.get("text") and stream:
                stream.write(delta["text"])
    elif etype == "assistant":
        for block in (event.get("message") or {}).get("content") or []:
            if block.get("type") != "tool_use":
                continue
            state["tool_calls"] += 1
            path = (block.get("input") or {}).get("file_path")
            if block.get("name") in ("Write", "Edit") and path:
                state["files"].add(path)
    elif etype == "result":
        state["result"] = event


def _payload(state: Dict[str, Any]) -> Dict[str, Any]:
    result = state["result"]
    payload: Dict[str, Any] = {
        "ok": not result.get("is_error", False),
        "text": result.get("result", ""),
        "filesChanged": sorted(state["files"]),
        "toolCallCount": state["tool_calls"],
    }
    for key, field in (("duration_ms", "durationMs"), ("num_turns", "numTurns"), ("total_cost_usd", "totalCostUsd")):
        if result.get(key) is not None:
            payload[field] = result[key]
    return payload


async def _run_claude(cmd: list[str], cwd: str, ctx: Optional[TaskContext]) -> Dict[str, Any]:
    # Stream only when negotiated; create_stream() would raise otherwise.
    stream = ctx.create_stream() if ctx and ctx.has_stream else None
    state: Dict[str, Any] = {"tool_calls": 0, "files": set(), "result": {}}
    try:
        # CLAUDECODE is unset so the CLI starts when this agent itself runs inside Claude Code.
        # Claude can emit very large JSON lines; raise asyncio's 64 KB reader limit to 16 MB.
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            limit=16 * 1024 * 1024,
            cwd=cwd,
            env={**os.environ, "CLAUDECODE": ""},
        )
        async for raw_line in proc.stdout:
            if ctx is not None and ctx.is_cancelled:
                proc.kill()
                await proc.wait()
                return _artifact({"ok": False, "text": "Task was cancelled.", "cancelled": True})
            try:
                event = json.loads(raw_line.strip() or "null")
            except json.JSONDecodeError:
                continue
            if isinstance(event, dict):
                _apply_event(event, state, stream)
        await proc.wait()
        return _artifact(_payload(state))
    finally:
        if stream:
            try:
                stream.end()
            except Exception:
                logger.warning("Failed to close stream", exc_info=True)
