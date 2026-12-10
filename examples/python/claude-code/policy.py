"""What the agent lets Claude Code do. Everything comes from the operator's
environment; nothing a request carries can widen it.

Claude Code runs headless (``-p``), where a tool outside ``--allowedTools`` is
denied instead of prompted for, so the agent never needs a permission bypass.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, List, Mapping, Optional, Sequence

READ_ONLY_TOOLS = ["Read", "Grep", "Glob"]
WRITE_TOOLS = ["Write", "Edit"]
# Never allowed, with or without writes. There is deliberately no switch for Bash.
ALWAYS_DENIED = ["Bash", "WebFetch", "WebSearch", "NotebookEdit", "Task"]


@dataclass(frozen=True)
class Policy:
    allow_writes: bool = False
    read_dir: Optional[str] = None
    model: Optional[str] = None
    max_budget_usd: Optional[str] = None


def load_policy(env: Optional[Mapping[str, str]] = None) -> Policy:
    env = os.environ if env is None else env
    allow_writes = env.get("CC_EXAMPLE_ALLOW_WRITES") == "1"
    read_dir = (env.get("CC_EXAMPLE_READ_DIR") or "").strip() or None
    if allow_writes and read_dir:
        raise ValueError(
            "CC_EXAMPLE_READ_DIR and CC_EXAMPLE_ALLOW_WRITES=1 cannot be combined: "
            "writes would reach the read directory."
        )
    return Policy(
        allow_writes=allow_writes,
        read_dir=str(Path(read_dir).resolve()) if read_dir else None,
        model=(env.get("CC_EXAMPLE_MODEL") or "").strip() or None,
        max_budget_usd=(env.get("CC_EXAMPLE_MAX_BUDGET_USD") or "").strip() or None,
    )


def build_claude_args(policy: Policy, prompt: str) -> List[str]:
    """The argument list for the ``claude`` CLI. Pure, so tests can pin it."""
    allowed = READ_ONLY_TOOLS + (WRITE_TOOLS if policy.allow_writes else [])
    denied = ALWAYS_DENIED + ([] if policy.allow_writes else WRITE_TOOLS)
    args = [
        "claude", "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode", "default",
        "--strict-mcp-config",
        "--allowedTools", ",".join(allowed),
        "--disallowedTools", ",".join(denied),
    ]
    if policy.read_dir:
        args += ["--add-dir", policy.read_dir]
    if policy.max_budget_usd:
        args += ["--max-budget-usd", policy.max_budget_usd]
    if policy.model:
        args += ["--model", policy.model]
    return args + ["--", prompt]


def extract_prompt(parts: Sequence[Any]) -> Optional[str]:
    """The prompt is the only thing taken from a request. ``cwd``, ``tools``,
    ``model`` and ``disableBashSafety`` fields are ignored."""
    prompt: Optional[str] = None
    for part in parts:
        if isinstance(part, str):
            prompt = part
            continue
        text = part.get("text") if isinstance(part, dict) else getattr(part, "text", None)
        if isinstance(text, str):
            prompt = _prompt_from_text(text)
    return prompt if prompt and prompt.strip() else None


def _prompt_from_text(text: str) -> str:
    try:
        parsed = json.loads(text)
    except ValueError:
        return text
    if isinstance(parsed, dict) and isinstance(parsed.get("text"), str):
        return parsed["text"]
    return text
