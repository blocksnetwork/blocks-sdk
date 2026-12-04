"""
Tests for blocks_network.agent_instance -- core agent instance runtime behavior.

Updated for Phase 3: three-tier connection model where ALL tasks use
per-task PubNub clients.

All tests use a mocked PubNub client (no real network calls).
"""

from __future__ import annotations

import sys
import time
import threading
from unittest.mock import MagicMock, patch, call

import pytest

from blocks_network.agent_instance import start_agent_instance, _extract_owner_id
from blocks_network.agent_registry import ConnectAgentResult
from blocks_network.types import AgentInstanceOptions

from tests.conftest import minimal_card


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_chain_mock():
    """A builder-chain mock for PubNub."""
    mock = MagicMock()
    for method in (
        "channel", "channels", "message", "meta", "should_store",
        "use_post", "with_presence", "state", "file_name",
        "file_object", "file_id", "execute",
    ):
        getattr(mock, method).side_effect = lambda *a, _c=mock, **kw: _c
    mock.sync.return_value = MagicMock()
    return mock


def _make_mock_pubnub():
    """Create a fully-stubbed PubNub client."""
    pn = MagicMock()
    pn.publish.return_value = _make_chain_mock()
    pn.subscribe.return_value = _make_chain_mock()
    pn.set_state.return_value = _make_chain_mock()
    pn.unsubscribe.return_value = _make_chain_mock()
    pn.download_file.return_value = _make_chain_mock()
    pn.here_now.return_value = _make_chain_mock()

    pn._listeners = []
    pn.add_listener.side_effect = lambda l: pn._listeners.append(l)
    pn.remove_listener.side_effect = lambda l: (
        pn._listeners.remove(l) if l in pn._listeners else None
    )
    pn.set_filter_expression = MagicMock()
    pn.config = MagicMock()
    pn.config.filter_expression = None
    pn.set_token = MagicMock()
    return pn


def _simulate_start_task(
    mock_pn: MagicMock, msg: dict, meta: dict | None = None,
) -> None:
    """Simulate receiving a control message on the PubNub listener."""
    assert len(mock_pn._listeners) > 0, "No listener registered on mock PubNub"
    listener = mock_pn._listeners[0]

    if hasattr(listener, "message") and callable(listener.message):
        event = MagicMock()
        event.message = msg
        event.user_metadata = meta
        if isinstance(listener, dict):
            listener["message"](event)
        else:
            listener.message(mock_pn, event)
    elif isinstance(listener, dict) and "message" in listener:
        event = MagicMock()
        event.message = msg
        event.user_metadata = meta
        listener["message"](event)
    else:
        raise RuntimeError("Cannot dispatch message to registered listener")


def _wait_for(predicate, timeout_sec=2.0, poll_sec=0.05):
    """Spin-wait until predicate returns True or timeout expires."""
    deadline = time.monotonic() + timeout_sec
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(poll_sec)
    assert predicate(), "Timed out waiting for predicate to become True"


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


MINTED_ID = "AG-acme_echo-00000000-0000-4000-8000-000000000000"


def _connect_minting(instance_id: str = MINTED_ID):
    return patch(
        "blocks_network.agent_registry.connect_agent",
        return_value=ConnectAgentResult(
            control_channel="agent.test-id.control", instance_id=instance_id
        ),
    )


class TestStartAgentInstanceReturnsStop:
    def test_start_agent_instance_returns_stop(self) -> None:
        pn = _make_mock_pubnub()
        with _connect_minting():
            result = start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="acme_echo")
            )
        assert callable(result["stop"])
        assert result["agent_name"] == "acme_echo"
        assert result["instance_id"] == MINTED_ID
        result["stop"]()


class TestMintedInstanceId:
    def test_connects_without_an_id_and_adopts_the_minted_one(self, monkeypatch) -> None:
        monkeypatch.setenv("INSTANCE_ID", "AG-acme_echo-leaked-from-env")
        pn = _make_mock_pubnub()
        with _connect_minting() as connect:
            result = start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="acme_echo")
            )
        assert connect.call_args.args[1].instance_id is None
        assert result.instance_id == MINTED_ID
        pn.set_filter_expression.assert_called_once_with(
            f"meta.instance == '{MINTED_ID}' || meta.broadcast == \"true\""
        )
        result.stop()

    def test_gives_each_instance_its_own_inter_agent_task_client_identity(self) -> None:
        from blocks_network.task_client import TaskEventCallbacks

        ids = ["AG-acme_echo-aaaaaaaa-0000-4000-8000-000000000000", "AG-acme_echo-bbbbbbbb-0000-4000-8000-000000000000"]
        answers = iter(ConnectAgentResult(control_channel="agent.test-id.control", instance_id=i) for i in ids)
        user_ids: list = []
        with (
            patch("blocks_network.agent_registry.connect_agent", side_effect=lambda *_a, **_k: next(answers)),
            patch(
                "blocks_network.agent_instance.create_pubnub_client",
                side_effect=lambda **kw: user_ids.append(kw["user_id"]) or _make_mock_pubnub(),
            ),
        ):
            handles = [
                start_agent_instance(
                    AgentInstanceOptions(card=minimal_card(), pubnub=_make_mock_pubnub(), agent_name="acme_echo")
                )
                for _ in ids
            ]
            for handle in handles:
                handle.task_client.subscribe_to_task("task-1", "owner-1", TaskEventCallbacks())

        assert user_ids == [f"{i}-taskclient" for i in ids]
        for handle in handles:
            handle.stop()

    def test_honours_a_deprecated_instance_id_with_a_warning(self, capsys) -> None:
        pn = _make_mock_pubnub()
        own = "AG-acme_echo-own"
        with _connect_minting(own) as connect:
            result = start_agent_instance(
                AgentInstanceOptions(
                    card=minimal_card(), pubnub=pn, agent_name="acme_echo", instance_id=own
                )
            )
        assert connect.call_args.args[1].instance_id == own
        assert result.instance_id == own
        assert "instance_id_option_deprecated" in capsys.readouterr().err
        result.stop()


class TestAgentNameRequired:
    def test_agent_name_required(self) -> None:
        pn = _make_mock_pubnub()

        with pytest.raises(ValueError, match="agent_name is required"):
            start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="")
            )

    def test_leaked_agent_name_env_does_not_override_options(self, monkeypatch) -> None:
        """Leaked AGENT_NAME env var must not affect options.agent_name."""
        monkeypatch.setenv("AGENT_NAME", "leaked_name")
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="correct_name")
        )
        assert result["agent_name"] == "correct_name"
        result["stop"]()

    def test_leaked_agent_name_env_does_not_provide_fallback(self, monkeypatch) -> None:
        """Leaked AGENT_NAME env var must not serve as a fallback."""
        monkeypatch.setenv("AGENT_NAME", "leaked_name")
        pn = _make_mock_pubnub()
        with pytest.raises(ValueError, match="agent_name is required"):
            start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="")
            )


class TestCardRequired:
    """``card`` is a required AgentInstanceOptions field.

    Parity with Node: ``blocks-sdk/sdks/node/src/runtime/agent-instance.ts:108``
    declares ``card: AgentCard`` (non-optional), enforced at the type level.
    Python has no compile-time type check, so the parity lives at two
    levels:

    1. The dataclass has no default for ``card`` (see
       ``blocks_network/types.py``) — constructing ``AgentInstanceOptions()``
       without a card raises ``TypeError``.
    2. ``start_agent_instance`` (``blocks_network/agent_instance.py``)
       re-validates at entry and raises a ``ValueError`` whose message
       clearly names the missing field.
    """

    def test_agent_instance_options_without_card_raises_type_error(self) -> None:
        """Constructing AgentInstanceOptions with no card is a TypeError."""
        with pytest.raises(TypeError):
            AgentInstanceOptions()  # type: ignore[call-arg]

    def test_start_agent_instance_rejects_empty_card_dict(self) -> None:
        """Even if a caller forces ``card={}`` past the dataclass, the
        runtime check rejects the start."""
        pn = _make_mock_pubnub()
        with pytest.raises(ValueError, match="card is required"):
            start_agent_instance(
                AgentInstanceOptions(card={}, pubnub=pn, agent_name="acme_echo")
            )

    def test_start_agent_instance_rejects_non_dict_card(self) -> None:
        """Wrong-typed card is rejected with the same fail-fast message."""
        pn = _make_mock_pubnub()
        with pytest.raises(ValueError, match="card is required"):
            start_agent_instance(
                AgentInstanceOptions(
                    card="not-a-dict",  # type: ignore[arg-type]
                    pubnub=pn,
                    agent_name="acme_echo",
                )
            )

    def test_start_agent_instance_rejects_none_options(self) -> None:
        """Calling with ``options=None`` must not silently default the card."""
        with pytest.raises(ValueError, match="options is required"):
            start_agent_instance(None)


class TestCardRequiredParityWithNode:
    """Cross-SDK parity: Python's runtime error shape matches Node's
    type-level contract.

    Node's equivalent assertion lives at
    ``blocks-sdk/sdks/node/tests/consumer-simplify-phase-b.test.ts:302``
    ("card is required on AgentInstanceOptions (type level)"), which
    compiles only because ``AgentInstanceOptions.card: AgentCard`` has
    no ``?`` in ``blocks-sdk/sdks/node/src/runtime/agent-instance.ts:108``.

    The parity invariant this test pins: in both SDKs, a caller cannot
    start an agent instance without supplying a card. In Node the check
    is at compile time; in Python it is at dataclass construction and
    at ``start_agent_instance`` entry. The user-visible failure mode
    (a clear error naming ``card``) is the same.
    """

    def test_python_runtime_check_names_card_field(self) -> None:
        """The runtime error must name the ``card`` field so users can
        fix it without reading the stack trace."""
        pn = _make_mock_pubnub()
        with pytest.raises(ValueError) as exc_info:
            start_agent_instance(
                AgentInstanceOptions(card={}, pubnub=pn, agent_name="acme_echo")
            )
        msg = str(exc_info.value)
        assert "card" in msg
        assert "required" in msg

    def test_python_matches_node_card_shape(self) -> None:
        """A card built in the shape used by Node's parity test
        (``consumer-simplify-phase-b.test.ts:302``) starts successfully
        in Python with no additional translation."""
        pn = _make_mock_pubnub()
        # Same minimum-viable card shape used in the Node parity test.
        node_shaped_card = {
            "identity": {
                "agentName": "test",
                "displayName": "Test",
                "description": "Test",
                "version": "1.0.0",
                "provider": {"organization": "test-org"},
            },
            "capabilities": {"taskKinds": ["request"]},
            "tags": [],
            "streams": {"_default": {"direction": "outbound", "format": "bytes"}},
        }
        result = start_agent_instance(
            AgentInstanceOptions(
                card=node_shaped_card,
                pubnub=pn,
                agent_name="test",
            )
        )
        try:
            assert result["agent_name"] == "test"
        finally:
            result["stop"]()


class TestBlocksApiKeyRequired:
    def test_raises_without_blocks_api_key(self, monkeypatch) -> None:
        """start_agent_instance() fails fast when BLOCKS_API_KEY is not set."""
        pn = _make_mock_pubnub()
        monkeypatch.delenv("BLOCKS_API_KEY", raising=False)

        with pytest.raises(RuntimeError, match=r"BLOCKS_API_KEY is required\..*'blocks run'"):
            start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="acme_echo")
            )


class TestCapacityNack:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_capacity_nack(self, mock_create) -> None:
        """When at capacity, a new StartTask publishes terminal/failed."""
        pn = _make_mock_pubnub()
        mock_per_task = _make_mock_pubnub()
        mock_create.return_value = mock_per_task

        publish_records = []

        def _tracking_publish():
            chain = MagicMock()
            record = {}
            chain.channel = lambda ch: (record.__setitem__("channel", ch), chain)[1]
            chain.message = lambda msg: (record.__setitem__("message", msg), chain)[1]
            chain.meta = lambda m: (record.__setitem__("meta", m), chain)[1]
            chain.should_store = lambda v: chain
            chain.use_post = lambda v: chain
            chain.sync = lambda: (publish_records.append(dict(record)), MagicMock())[1]
            return chain

        pn.publish = _tracking_publish

        blocker = threading.Event()

        def blocking_handler(task, ctx):
            blocker.wait(timeout=5)

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=blocking_handler,

                concurrency=1,
            )
        )
        time.sleep(0.2)

        # Start first task (fills capacity)
        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        }, {"instance": result["instance_id"]})
        time.sleep(0.3)

        # Start second task (should NACK -- targeted, not broadcast)
        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t2",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        }, {"instance": result["instance_id"]})
        time.sleep(0.3)

        nack = [r for r in publish_records
                if isinstance(r.get("message"), dict) and
                r["message"].get("error") == "agent_at_capacity"]
        assert len(nack) >= 1

        blocker.set()
        time.sleep(0.3)
        result["stop"]()

    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_broadcast_at_capacity_ignored(self, mock_create) -> None:
        """Broadcast messages at capacity are silently ignored."""
        pn = _make_mock_pubnub()
        mock_create.return_value = _make_mock_pubnub()

        blocker = threading.Event()

        def blocking_handler(task, ctx):
            blocker.wait(timeout=5)

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=blocking_handler,

                concurrency=1,
            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        }, {"instance": result["instance_id"]})
        time.sleep(0.3)

        # Broadcast at capacity -- should be silently ignored
        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t2",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        }, {"broadcast": "true"})

        blocker.set()
        time.sleep(0.3)
        result["stop"]()


class TestCooperativeCancellation:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_cancel_sets_event_and_handler_returns_canceled(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_per_task = _make_mock_pubnub()
        mock_create.return_value = mock_per_task

        publish_records = []

        def _tracking_publish():
            chain = MagicMock()
            record = {}
            chain.channel = lambda ch: (record.__setitem__("channel", ch), chain)[1]
            chain.message = lambda msg: (record.__setitem__("message", msg), chain)[1]
            chain.meta = lambda m: (record.__setitem__("meta", m), chain)[1]
            chain.should_store = lambda v: chain
            chain.use_post = lambda v: chain
            chain.sync = lambda: (publish_records.append(dict(record)), MagicMock())[1]
            return chain

        mock_per_task.publish = _tracking_publish

        cancel_seen = threading.Event()

        def handler(task, ctx):
            ctx.cancel_event.wait(timeout=5)
            cancel_seen.set()

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

                concurrency=4,
            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        })
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "CancelTask", "taskId": "t1",
        })

        assert cancel_seen.wait(timeout=3)
        time.sleep(0.3)

        terminals = [r for r in publish_records
                     if isinstance(r.get("message"), dict) and
                     r["message"].get("type") == "terminal"]
        assert len(terminals) >= 1
        assert terminals[-1]["message"]["state"] == "canceled"

        result["stop"]()


class TestNoObsChannelPublish:
    def test_no_obs_channel_publish(self) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",

            )
        )
        time.sleep(0.2)
        result["stop"]()
        # No calls to obs.* channels


class TestPublishMetaIncludesAgentName:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_publish_meta_includes_agent_name(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_per_task = _make_mock_pubnub()
        mock_create.return_value = mock_per_task

        publish_records = []

        def _tracking_publish():
            chain = MagicMock()
            record = {}
            chain.channel = lambda ch: (record.__setitem__("channel", ch), chain)[1]
            chain.message = lambda msg: (record.__setitem__("message", msg), chain)[1]
            chain.meta = lambda m: (record.__setitem__("meta", m), chain)[1]
            chain.should_store = lambda v: chain
            chain.use_post = lambda v: chain
            chain.sync = lambda: (publish_records.append(dict(record)), MagicMock())[1]
            return chain

        mock_per_task.publish = _tracking_publish

        handler_done = threading.Event()

        def handler(task, ctx):
            handler_done.set()

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        })
        handler_done.wait(timeout=2)
        time.sleep(0.3)

        meta_calls = [r.get("meta") for r in publish_records if r.get("meta")]
        assert len(meta_calls) > 0
        for m in meta_calls:
            assert m.get("agentName") == "acme_echo"
            assert "taskId" in m

        result["stop"]()


class TestPresenceStateSetOnStartup:
    @patch(
        "blocks_network.agent_registry.connect_agent",
        return_value=ConnectAgentResult(control_channel="agent.test-id.control"),
    )
    def test_presence_state_set_on_startup(self, _mock_connect) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",

            )
        )
        time.sleep(0.3)
        pn.set_state.assert_called()
        result["stop"]()



class TestSubscribeToControlChannel:
    @patch(
        "blocks_network.agent_registry.connect_agent",
        return_value=ConnectAgentResult(control_channel="agent.test-id.control"),
    )
    def test_subscribe_to_control_channel(self, _mock_connect) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",

            )
        )
        time.sleep(0.3)
        pn.subscribe.assert_called()
        result["stop"]()


class TestStopFunction:
    @patch(
        "blocks_network.agent_registry.connect_agent",
        return_value=ConnectAgentResult(control_channel="agent.test-id.control"),
    )
    def test_stop_removes_listener_and_unsubscribes(self, _mock_connect) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",

            )
        )
        time.sleep(0.3)
        result["stop"]()
        pn.remove_listener.assert_called()
        pn.unsubscribe.assert_called()


class TestOwnerIdFromMessage:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_uses_owner_id_from_message(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_per_task = _make_mock_pubnub()
        mock_create.return_value = mock_per_task

        publish_records = []

        def _tracking_publish():
            chain = MagicMock()
            record = {}
            chain.channel = lambda ch: (record.__setitem__("channel", ch), chain)[1]
            chain.message = lambda msg: (record.__setitem__("message", msg), chain)[1]
            chain.meta = lambda m: (record.__setitem__("meta", m), chain)[1]
            chain.should_store = lambda v: chain
            chain.use_post = lambda v: chain
            chain.sync = lambda: (publish_records.append(dict(record)), MagicMock())[1]
            return chain

        mock_per_task.publish = _tracking_publish

        done = threading.Event()

        def handler(task, ctx):
            done.set()

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "bob",
            "taskKind": "request", "hasStream": False,
        })
        done.wait(timeout=2)
        time.sleep(0.3)

        channels = [r.get("channel", "") for r in publish_records]
        assert any("u.bob" in ch for ch in channels)

        result["stop"]()


class TestTokenManagement:
    def test_set_token_called(self) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                token="test-token",

            )
        )
        pn.set_token.assert_called_with("test-token")
        result["stop"]()

    def test_set_token_not_called_without_token(self) -> None:
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",

            )
        )
        pn.set_token.assert_not_called()
        result["stop"]()


class TestHandlerError:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_exception_publishes_terminal_failed(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_per_task = _make_mock_pubnub()
        mock_create.return_value = mock_per_task

        publish_records = []

        def _tracking_publish():
            chain = MagicMock()
            record = {}
            chain.channel = lambda ch: (record.__setitem__("channel", ch), chain)[1]
            chain.message = lambda msg: (record.__setitem__("message", msg), chain)[1]
            chain.meta = lambda m: (record.__setitem__("meta", m), chain)[1]
            chain.should_store = lambda v: chain
            chain.use_post = lambda v: chain
            chain.sync = lambda: (publish_records.append(dict(record)), MagicMock())[1]
            return chain

        mock_per_task.publish = _tracking_publish

        def handler(task, ctx):
            raise ValueError("test error")

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        })
        time.sleep(0.5)

        failed = [r for r in publish_records
                  if isinstance(r.get("message"), dict) and
                  r["message"].get("state") == "failed"]
        assert len(failed) >= 1
        assert "test error" in failed[0]["message"].get("error", "")

        result["stop"]()


class TestOnErrorCallback:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_on_error_invoked(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_create.return_value = _make_mock_pubnub()

        errors = []

        def on_error(task_id, exc):
            errors.append((task_id, str(exc)))

        def handler(task, ctx):
            raise ValueError("boom")

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,
                on_error=on_error,

            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        })
        time.sleep(0.5)

        assert len(errors) >= 1
        assert errors[0][0] == "t1"
        assert "boom" in errors[0][1]

        result["stop"]()


class TestMultipleConcurrentTasks:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_three_tasks_run_concurrently(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_create.return_value = _make_mock_pubnub()

        running = threading.Event()
        barrier = threading.Barrier(3, timeout=5)
        task_count = [0]
        count_lock = threading.Lock()

        def handler(task, ctx):
            with count_lock:
                task_count[0] += 1
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass
            running.set()

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

                concurrency=4,
            )
        )
        time.sleep(0.2)

        for i in range(3):
            _simulate_start_task(pn, {
                "type": "StartTask", "taskId": f"t{i}",
                "agentName": "acme_echo", "ownerId": "alice",
                "taskKind": "request", "hasStream": False,
            })

        assert running.wait(timeout=5)
        time.sleep(0.3)
        assert task_count[0] == 3

        result["stop"]()


class TestUnlimitedCapacity:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_concurrency_zero_accepts_tasks(self, mock_create) -> None:
        pn = _make_mock_pubnub()
        mock_create.return_value = _make_mock_pubnub()

        count = [0]
        count_lock = threading.Lock()
        all_done = threading.Event()

        def handler(task, ctx):
            with count_lock:
                count[0] += 1
                if count[0] >= 5:
                    all_done.set()

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,

                concurrency=0,
            )
        )
        time.sleep(0.2)

        for i in range(5):
            _simulate_start_task(pn, {
                "type": "StartTask", "taskId": f"t{i}",
                "agentName": "acme_echo", "ownerId": "alice",
                "taskKind": "request", "hasStream": False,
            })

        assert all_done.wait(timeout=5)
        result["stop"]()


class TestExtractOwnerId:
    def test_owner_id_takes_priority(self) -> None:
        assert _extract_owner_id("alice") == "alice"

    def test_caller_claims_sub(self) -> None:
        assert _extract_owner_id(None, {"sub": "bob"}) == "bob"

    def test_fallback_anonymous(self) -> None:
        assert _extract_owner_id() == "anonymous"


class TestFatalConnectShutsDown:
    def test_agent_auth_fatal_error_terminates_process(self, monkeypatch) -> None:
        from blocks_network.agent_auth import AgentAuthFatalError

        # Sentinel that stands in for the real process teardown: the fake
        # os._exit records the code, signals the test, then raises so the
        # connect thread unwinds immediately instead of falling through into
        # the finally: block (subscribe + presence) as it would if the fake
        # simply returned. Deterministic — the test waits on the Event rather
        # than sleeping a fixed interval.
        class _ExitSentinel(BaseException):
            pass

        exit_calls: list[int] = []
        exited = threading.Event()

        def _fake_exit(code: int) -> None:
            exit_calls.append(code)
            exited.set()
            raise _ExitSentinel()

        monkeypatch.setattr(
            "blocks_network.agent_instance.os._exit", _fake_exit
        )

        def _raise_fatal(*_args, **_kwargs):
            raise AgentAuthFatalError(
                "Agent forced offline by an administrator. "
                "It must be re-enabled before it can reconnect."
            )

        monkeypatch.setattr(
            "blocks_network.agent_registry.connect_agent", _raise_fatal
        )

        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
            )
        )
        assert exited.wait(timeout=5.0), "connect thread never called os._exit(1)"
        assert exit_calls == [1]
        result["stop"]()


class TestRateLimitedConnectRetries:
    def test_retries_after_retry_after_without_exiting(self, monkeypatch) -> None:
        from blocks_network import RateLimitedError, _rate_limit, agent_instance

        exits: list[int] = []
        monkeypatch.setattr(agent_instance.os, "_exit", exits.append)
        delays: list[float] = []

        def record_delay(attempt, retry_after):
            delays.append(_rate_limit.connect_retry_delay_s(attempt, retry_after, lambda: 0.0))
            return 0.01

        monkeypatch.setattr(agent_instance, "connect_retry_delay_s", record_delay)
        answers = [
            RateLimitedError("rate limited", 7.0),
            ConnectAgentResult(control_channel="agent.test-id.control", instance_id=MINTED_ID),
        ]

        def connect(*_args, **_kwargs):
            answer = answers.pop(0)
            if isinstance(answer, BaseException):
                raise answer
            return answer

        monkeypatch.setattr("blocks_network.agent_registry.connect_agent", connect)
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="acme_echo")
        )
        _wait_for(lambda: pn.subscribe.called)
        result["stop"]()

        assert delays == [7.0]
        assert answers == []
        assert exits == []
        assert result.instance_id == MINTED_ID
        pn.set_filter_expression.assert_called_once_with(
            f"meta.instance == '{MINTED_ID}' || meta.broadcast == \"true\""
        )

    def test_subscribes_nothing_when_stopped_while_a_retried_connect_is_in_flight(
        self, monkeypatch
    ) -> None:
        from blocks_network import RateLimitedError, agent_instance

        monkeypatch.setattr(agent_instance, "connect_retry_delay_s", lambda *_: 0.01)
        retry_started = threading.Event()
        release = threading.Event()
        calls: list[int] = []

        def connect(*_args, **_kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise RateLimitedError("rate limited", 1.0)
            retry_started.set()
            release.wait(3)
            return ConnectAgentResult(control_channel="agent.test-id.control", instance_id=MINTED_ID)

        monkeypatch.setattr("blocks_network.agent_registry.connect_agent", connect)
        pn = _make_mock_pubnub()
        result = start_agent_instance(
            AgentInstanceOptions(card=minimal_card(), pubnub=pn, agent_name="acme_echo")
        )
        assert retry_started.wait(3)
        result.stop()
        release.set()
        time.sleep(0.2)

        pn.subscribe.assert_not_called()
        assert result.instance_id == ""

    def test_exposes_the_control_client_it_builds_once_a_delayed_connect_succeeds(
        self, monkeypatch
    ) -> None:
        from blocks_network import RateLimitedError, agent_instance
        from blocks_network.agent_registry import AgentEntry
        from blocks_network.cdm_config import CdmApiConfig, CdmConfig, CdmKeyset

        monkeypatch.setattr(agent_instance, "connect_retry_delay_s", lambda *_: 0.05)
        monkeypatch.setattr(
            agent_instance,
            "fetch_cdm_config",
            lambda url=None: CdmConfig(
                playground=CdmKeyset(publish_key="pub-pg", subscribe_key="sub-pg"),
                network=CdmKeyset(publish_key="pub-nw", subscribe_key="sub-nw"),
                api=CdmApiConfig(base_url="http://backend.test"),
            ),
        )
        monkeypatch.setattr(
            agent_instance,
            "get_agent",
            lambda *_a, **_k: AgentEntry(agent_name="acme_echo", name="acme_echo", listing="public", billing_mode="free"),
        )
        created: list = []

        def create(**kwargs):
            pn = _make_mock_pubnub()
            created.append((kwargs.get("user_id"), pn))
            return pn

        monkeypatch.setattr(agent_instance, "create_pubnub_client", create)
        answers = [
            RateLimitedError("rate limited", 1.0),
            ConnectAgentResult(control_channel="agent.test-id.control", instance_id=MINTED_ID),
        ]

        def connect(*_args, **_kwargs):
            answer = answers.pop(0)
            if isinstance(answer, BaseException):
                raise answer
            return answer

        monkeypatch.setattr("blocks_network.agent_registry.connect_agent", connect)
        result = start_agent_instance(AgentInstanceOptions(card=minimal_card(), agent_name="acme_echo"))
        assert result.pubnub is None

        _wait_for(lambda: any(user_id == MINTED_ID for user_id, _ in created))
        control = next(pn for user_id, pn in created if user_id == MINTED_ID)
        assert result.pubnub is control
        result.stop()

    def test_does_not_exit_for_a_fatal_connect_reply_that_lands_after_stop(
        self, monkeypatch
    ) -> None:
        from blocks_network import RateLimitedError, agent_instance
        from blocks_network.agent_auth import AgentAuthFatalError

        exits: list[int] = []
        monkeypatch.setattr(agent_instance.os, "_exit", exits.append)
        monkeypatch.setattr(agent_instance, "connect_retry_delay_s", lambda *_: 0.01)
        retry_started = threading.Event()
        release = threading.Event()
        finished = threading.Event()
        calls: list[int] = []

        def connect(*_args, **_kwargs):
            calls.append(1)
            if len(calls) == 1:
                raise RateLimitedError("rate limited", 1.0)
            retry_started.set()
            release.wait(3)
            finished.set()
            raise AgentAuthFatalError("API key invalid or revoked")

        monkeypatch.setattr("blocks_network.agent_registry.connect_agent", connect)
        result = start_agent_instance(
            AgentInstanceOptions(card=minimal_card(), pubnub=_make_mock_pubnub(), agent_name="acme_echo")
        )
        assert retry_started.wait(3)
        result.stop()
        release.set()
        assert finished.wait(3)
        time.sleep(0.2)

        assert exits == []

    def test_returns_after_the_wait_deadline_when_the_first_connect_hangs(
        self, monkeypatch
    ) -> None:
        from blocks_network import agent_instance

        monkeypatch.setattr(agent_instance, "_FIRST_CONNECT_WAIT_S", 0.2)
        release = threading.Event()

        def connect(*_args, **_kwargs):
            release.wait()
            raise RuntimeError("unreachable")

        monkeypatch.setattr("blocks_network.agent_registry.connect_agent", connect)
        try:
            result = start_agent_instance(
                AgentInstanceOptions(card=minimal_card(), pubnub=_make_mock_pubnub(), agent_name="acme_echo")
            )
            assert result.instance_id == ""
            result.stop()
        finally:
            release.set()


class TestFatalDuringTaskHandlingShutsDown:
    @patch("blocks_network.agent_instance.create_pubnub_client")
    def test_handler_fatal_auth_error_terminates_process(
        self, mock_create, monkeypatch
    ) -> None:
        """A fatal auth error inside a task handler must terminate the process.

        E.g. an RPC or file-upload 401-refresh surfacing AGENT_FORCED_OFFLINE
        must end the process, not be swallowed as an ordinary task failure.
        """
        from blocks_network.agent_auth import AgentAuthFatalError

        exit_calls: list[int] = []
        exited = threading.Event()

        def _fake_exit(code: int) -> None:
            exit_calls.append(code)
            exited.set()

        monkeypatch.setattr(
            "blocks_network.agent_instance.os._exit", _fake_exit
        )

        pn = _make_mock_pubnub()
        mock_create.return_value = _make_mock_pubnub()

        def handler(task, ctx):
            raise AgentAuthFatalError(
                "Agent forced offline by an administrator."
            )

        result = start_agent_instance(
            AgentInstanceOptions(
                card=minimal_card(),
                pubnub=pn,
                agent_name="acme_echo",
                handler=handler,
            )
        )
        time.sleep(0.2)

        _simulate_start_task(pn, {
            "type": "StartTask", "taskId": "t1",
            "agentName": "acme_echo", "ownerId": "alice",
            "taskKind": "request", "hasStream": False,
        }, {"instance": result["instance_id"]})

        assert exited.wait(timeout=5.0), "handler never triggered os._exit(1)"
        assert exit_calls == [1]
        result["stop"]()
