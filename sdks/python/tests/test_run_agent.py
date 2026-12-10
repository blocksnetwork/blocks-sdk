from __future__ import annotations

import inspect
import json
from pathlib import Path
from unittest.mock import patch

from scripts import run_agent


def _write_handler(path: Path) -> None:
    path.write_text(
        "def handler(task, ctx=None):\n"
        "    return {}\n",
        encoding="utf-8",
    )


def _write_card(path: Path) -> None:
    path.write_text(
        json.dumps(
            {
                "identity": {
                    "displayName": "test_agent",
                    "agentName": "test_agent",
                    "description": "test",
                    "version": "1.0.0",
                    "provider": {"organization": "Test"},
                },
                "capabilities": {"taskKinds": ["request"]},
                "tags": [{"id": "main", "name": "Main"}],
                "runtime": {
                    "handler": "./handler.py",
                    "handlerExport": "handler",
                    "concurrency": 1,
                    "expectedInstances": 1,
                },
            }
        ),
        encoding="utf-8",
    )


def test_run_from_agent_card_reads_identity_block(tmp_path, monkeypatch) -> None:
    card_path = tmp_path / "agent-card.json"
    handler_path = tmp_path / "handler.py"
    _write_card(card_path)
    _write_handler(handler_path)

    with patch("scripts.run_agent._start_and_block") as start_mock:
        run_agent._run_from_agent_card(str(card_path))

    assert start_mock.call_args.kwargs["name"] == "test_agent"
    assert start_mock.call_args.kwargs["description"] == "test"
    assert start_mock.call_args.kwargs["agent_name"] == "test_agent"


def test_run_from_agent_card_reads_tags_from_top_level(tmp_path, monkeypatch) -> None:
    card_path = tmp_path / "agent-card.json"
    handler_path = tmp_path / "handler.py"
    _write_card(card_path)
    _write_handler(handler_path)

    with patch("scripts.run_agent._start_and_block") as start_mock:
        run_agent._run_from_agent_card(str(card_path))

    assert start_mock.call_args.kwargs["tags"] == [{"id": "main", "name": "Main"}]


def test_main_invokes_run_from_agent_card(tmp_path, monkeypatch) -> None:
    card_path = tmp_path / "agent-card.json"
    handler_path = tmp_path / "handler.py"
    _write_card(card_path)
    _write_handler(handler_path)
    monkeypatch.chdir(tmp_path)

    with patch("scripts.run_agent._run_from_agent_card") as run_from_card_mock:
        run_agent.main([])

    run_from_card_mock.assert_called_once_with(str(card_path))


def test_dotenv_loads_only_cwd_env() -> None:
    """Verify that main() loads only cwd/.env, not fallback paths."""
    source = inspect.getsource(run_agent.main)
    load_dotenv_count = source.count("load_dotenv(")
    assert load_dotenv_count == 1, (
        f"Expected exactly 1 load_dotenv() call in main(), found {load_dotenv_count}. "
        "Only cwd/.env should be loaded."
    )

    # Verify no references to __file__-derived fallback paths
    assert "_script_dir" not in source, "main() should not derive paths from __file__"
    assert "_python_dir" not in source, "main() should not derive paths from __file__"
    assert "_root_dir" not in source, "main() should not derive paths from __file__"


def test_dotenv_import_error_is_swallowed(tmp_path, monkeypatch) -> None:
    """Verify that ImportError from missing python-dotenv is silently caught."""
    card_path = tmp_path / "agent-card.json"
    handler_path = tmp_path / "handler.py"
    _write_card(card_path)
    _write_handler(handler_path)
    monkeypatch.chdir(tmp_path)

    # Simulate dotenv not being installed by making the import fail
    import builtins

    real_import = builtins.__import__

    def fake_import(name: str, *args: object, **kwargs: object) -> object:
        if name == "dotenv":
            raise ImportError("No module named 'dotenv'")
        return real_import(name, *args, **kwargs)

    with patch("builtins.__import__", side_effect=fake_import):
        # main() should proceed without error even if dotenv is missing
        with patch("scripts.run_agent._run_from_agent_card") as run_mock:
            run_agent.main([])

    run_mock.assert_called_once()


def test_run_from_agent_card_passes_session_handlers(tmp_path) -> None:
    card_path = tmp_path / "agent-card.json"
    _write_card(card_path)
    (tmp_path / "handler.py").write_text(
        "def handler(task, ctx=None):\n    return {}\n"
        "def on_exchange(ctx, exchange):\n    return {}\n"
        "def on_session_close(ctx, reason):\n    pass\n",
        encoding="utf-8",
    )

    with patch("scripts.run_agent._start_and_block") as start_mock:
        run_agent._run_from_agent_card(str(card_path))

    assert sorted(start_mock.call_args.kwargs["session_handlers"]) == [
        "on_exchange",
        "on_session_close",
    ]


def test_run_from_agent_card_task_only_module_has_no_session_handlers(tmp_path) -> None:
    card_path = tmp_path / "agent-card.json"
    _write_card(card_path)
    _write_handler(tmp_path / "handler.py")

    with patch("scripts.run_agent._start_and_block") as start_mock:
        run_agent._run_from_agent_card(str(card_path))

    assert start_mock.call_args.kwargs["session_handlers"] == {}


def test_pick_session_handlers_rejects_non_callable_and_orphans() -> None:
    import types

    import pytest

    with pytest.raises(ValueError, match="must be callable"):
        run_agent.pick_session_handlers(types.SimpleNamespace(on_exchange="nope"))
    with pytest.raises(ValueError, match="without on_exchange"):
        run_agent.pick_session_handlers(types.SimpleNamespace(on_session_open=lambda ctx: None))


def test_start_and_block_forwards_session_handlers_to_options() -> None:
    def on_exchange(ctx, exchange):
        return {}

    class _Stop(Exception):
        pass

    with patch("blocks_network.agent_instance.start_agent_instance", side_effect=_Stop) as start:
        try:
            run_agent._start_and_block(
                handler_fn=lambda task, ctx=None: {},
                agent_name="a",
                name="a",
                description="",
                tags=[],
                concurrency=1,
                expected_instances=1,
                session_handlers={"on_exchange": on_exchange},
            )
        except _Stop:
            pass

    assert start.call_args.args[0].on_exchange is on_exchange


def test_shutdown_waits_for_the_session_drain_before_exiting(monkeypatch) -> None:
    import signal
    import threading
    import time
    import types

    events = []

    def stop_and_wait() -> None:
        time.sleep(0.2)
        events.append("drained")

    instance = types.SimpleNamespace(
        instance_id="AG-a-1",
        stop=lambda: events.append("stop-only"),
        stop_and_wait=stop_and_wait,
    )
    handlers = {}
    monkeypatch.setattr(signal, "signal", lambda sig, fn: handlers.setdefault(sig, fn))
    monkeypatch.setattr(run_agent.os, "_exit", lambda code: events.append("exit"))

    with patch("blocks_network.agent_instance.start_agent_instance", return_value=instance):
        runner = threading.Thread(
            target=run_agent._start_and_block,
            kwargs=dict(
                handler_fn=lambda task, ctx=None: {},
                agent_name="a",
                name="a",
                description="",
                tags=[],
                concurrency=1,
                expected_instances=1,
                session_handlers={"on_exchange": lambda ctx, exchange: {}},
            ),
        )
        runner.start()
        while signal.SIGTERM not in handlers:
            time.sleep(0.01)
        handlers[signal.SIGTERM](signal.SIGTERM, None)
        runner.join(5)

    assert events == ["drained", "exit"]
