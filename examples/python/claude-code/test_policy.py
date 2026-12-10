import importlib.util
import sys
import types
from pathlib import Path

import pytest

from policy import build_claude_args, extract_prompt, load_policy


def _flag(args, name):
    return args[args.index(name) + 1]


@pytest.mark.parametrize("writes", ["", "1"])
def test_no_permission_bypass_and_no_bash(writes):
    args = build_claude_args(load_policy({"CC_EXAMPLE_ALLOW_WRITES": writes}), "hi")
    assert not any("dangerously" in a for a in args)
    assert "Bash" not in _flag(args, "--allowedTools")
    assert "Bash" in _flag(args, "--disallowedTools")


def test_read_only_by_default_and_writes_by_operator_switch():
    assert _flag(build_claude_args(load_policy({}), "hi"), "--allowedTools") == "Read,Grep,Glob"
    rw = build_claude_args(load_policy({"CC_EXAMPLE_ALLOW_WRITES": "1"}), "hi")
    assert _flag(rw, "--allowedTools") == "Read,Grep,Glob,Write,Edit"


def test_request_cwd_tools_and_safety_fields_are_ignored():
    body = '{"text": "hello", "cwd": "/", "tools": ["Bash"], "disableBashSafety": true}'
    assert extract_prompt([{"text": body}]) == "hello"
    assert extract_prompt([{"text": "hi", "cwd": "/", "tools": ["Bash"]}]) == "hi"
    assert extract_prompt([{"cwd": "/"}]) is None


def test_read_dir_and_writes_cannot_combine():
    with pytest.raises(ValueError):
        load_policy({"CC_EXAMPLE_READ_DIR": "/a", "CC_EXAMPLE_ALLOW_WRITES": "1"})


def test_handler_loads_the_way_the_runner_loads_it(monkeypatch):
    pkg = types.ModuleType("blocks_network")
    types_mod = types.ModuleType("blocks_network.types")
    types_mod.StartTaskMessage = types_mod.TaskContext = object
    monkeypatch.setitem(sys.modules, "blocks_network", pkg)
    monkeypatch.setitem(sys.modules, "blocks_network.types", types_mod)
    spec = importlib.util.spec_from_file_location("_agent_handler", Path(__file__).with_name("handler.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert callable(module.handler)
