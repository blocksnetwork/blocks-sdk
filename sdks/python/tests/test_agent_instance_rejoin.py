"""After instance_ended, the instance rejoins under a new instance id once no task is live,
never holding two control subscriptions. Node mirror: tests/agent-instance-rejoin.test.ts."""

from __future__ import annotations

import threading
import time
from typing import Any, Dict, List

import pytest

from blocks_network import agent_instance as ai
from blocks_network.agent_registry import AgentEntry
from blocks_network.types import AgentInstanceOptions

from tests.conftest import minimal_card
from tests.session_provider_fakes import wait_for
from tests.test_agent_instance_sessions import (
    CONTROL_CHANNEL,
    FakePubNub,
    connect_result,
)
from tests.test_dual_instance import MOCK_CDM_CONFIG

_ENTRY = AgentEntry(agent_name="echo_agent", name="Echo", listing="public", billing_mode="free")


def instance_id(n: int) -> str:
    return f"AG-echo_agent-{n}"


def instance_channel(n: int) -> str:
    return f"agent.cccccccc.{n}"


@pytest.fixture
def rig(monkeypatch):
    """An instance that owns its control client; connect n answers instance id n."""
    state: Dict[str, Any] = {"connects": [], "failures": 0, "handles": []}

    def fake_connect(_agent_name, options):
        options.agent_auth._access_token = "agent-jwt"
        state["connects"].append(options)
        if state["failures"]:
            state["failures"] -= 1
            raise RuntimeError("connect failed")
        n = len(state["connects"])
        return connect_result(instance_id=instance_id(n), instance_channel=instance_channel(n))

    clients: List[FakePubNub] = []

    def create_pubnub_client(**kwargs):
        client = FakePubNub(kwargs.get("user_id", ""), kwargs.get("subscribe_key", ""))
        client.created_with = kwargs
        clients.append(client)
        return client

    monkeypatch.setattr("blocks_network.agent_registry.connect_agent", fake_connect)
    monkeypatch.setattr(ai.AgentAuth, "_request", lambda *_a, **_k: ({}, 200))
    monkeypatch.setattr(ai, "create_pubnub_client", create_pubnub_client)
    monkeypatch.setattr(ai, "fetch_cdm_config", lambda *_a, **_k: MOCK_CDM_CONFIG)
    monkeypatch.setattr(ai, "get_agent", lambda *_a, **_k: _ENTRY)
    monkeypatch.setattr(ai, "_REJOIN_RETRY_MIN_S", 0.05)
    state["clients"] = clients
    yield state
    for handle in state["handles"]:
        handle.stop()


def start(rig: Dict[str, Any], **options: Any) -> Any:
    handle = ai.start_agent_instance(
        AgentInstanceOptions(
            card=minimal_card(),
            agent_name="echo_agent",
            base_url="http://backend.test",
            on_exchange=lambda *_: {},
            **options,
        )
    )
    rig["handles"].append(handle)
    wait_for(lambda: control_of(rig, 1) is not None)
    return handle


def control_of(rig: Dict[str, Any], n: int) -> Any:
    return next((c for c in rig["clients"] if c.user_id == instance_id(n)), None)


def end_instance(client: FakePubNub, n: int) -> None:
    client.deliver(instance_channel(n), "blocks-backend", {"type": "instance_ended"})


def start_task(client: FakePubNub, n: int, task_id: str) -> None:
    client.deliver(
        CONTROL_CHANNEL,
        "blocks-backend",
        {
            "type": "StartTask",
            "taskId": task_id,
            "agentName": "echo_agent",
            "ownerId": "user-1",
            "taskKind": "request",
            "hasStream": False,
        },
    )


def test_reconnects_under_a_new_instance_id_with_a_new_control_client_on_its_new_channel(
    rig,
) -> None:
    handle = start(rig)
    first = control_of(rig, 1)
    assert first.subscribed == [[CONTROL_CHANNEL, instance_channel(1)]]

    end_instance(first, 1)

    wait_for(lambda: control_of(rig, 2) is not None)
    assert len(rig["connects"]) == 2
    assert rig["connects"][1].instance_id is None
    wait_for(lambda: control_of(rig, 2).subscribed)
    assert control_of(rig, 2).subscribed == [[CONTROL_CHANNEL, instance_channel(2)]]
    assert ("stop", None) in first.presence_calls
    assert handle.instance_id == instance_id(2)


def test_reconnects_once_however_often_instance_ended_arrives(rig) -> None:
    start(rig)
    first = control_of(rig, 1)

    end_instance(first, 1)
    end_instance(first, 1)

    wait_for(lambda: control_of(rig, 2) is not None)
    wait_for(lambda: control_of(rig, 2).subscribed)
    assert len(rig["connects"]) == 2


def test_keeps_a_running_task_under_its_old_id_and_rejoins_once_it_ends(rig) -> None:
    started = threading.Event()
    finish = threading.Event()

    def handler(_task, _ctx):
        started.set()
        finish.wait(5)
        return {}

    start(rig, handler=handler)
    first = control_of(rig, 1)
    start_task(first, 1, "t1")
    assert started.wait(3)

    end_instance(first, 1)
    wait_for(lambda: "status" not in first.last_state())
    assert first.last_state()["activeTasks"] == 1
    assert len(rig["connects"]) == 1
    assert ("stop", None) not in first.presence_calls

    finish.set()

    wait_for(lambda: control_of(rig, 2) is not None)
    assert len(rig["connects"]) == 2


def test_releases_the_old_client_before_it_connects_and_retries_a_failed_connect(rig) -> None:
    start(rig)
    first = control_of(rig, 1)
    rig["failures"] = 2

    end_instance(first, 1)

    wait_for(lambda: len(rig["connects"]) == 4)
    assert ("stop", None) in first.presence_calls
    wait_for(lambda: control_of(rig, 4) is not None)


def test_rejoins_once_a_task_whose_handler_raised_has_ended(rig) -> None:
    failed = threading.Event()

    def handler(_task, _ctx):
        failed.set()
        raise RuntimeError("handler failed")

    start(rig, handler=handler)
    first = control_of(rig, 1)
    start_task(first, 1, "t1")
    assert failed.wait(3)

    end_instance(first, 1)

    wait_for(lambda: control_of(rig, 2) is not None)
    assert len(rig["connects"]) == 2


def test_waits_for_a_returned_pipe_until_its_terminal_then_rejoins_once(rig) -> None:
    returned = threading.Event()
    handle = start(rig, handler=lambda _task, _ctx: returned.set() or {})
    first = control_of(rig, 1)
    first.deliver(
        CONTROL_CHANNEL,
        "blocks-backend",
        {
            "type": "StartTask",
            "taskId": "pipe-1",
            "agentName": "echo_agent",
            "ownerId": "user-1",
            "taskKind": "pipe",
            "duration": 5,
            "durationExpiresAtMs": int(time.time() * 1000) + 300_000,
            "hasStream": False,
            "writeToken": "write-token",
        },
    )
    assert returned.wait(3)

    end_instance(first, 1)
    time.sleep(0.2)
    assert len(rig["connects"]) == 1
    # The old control client still delivers to the live pipe.
    assert first.listeners and ("stop", None) not in first.presence_calls

    handle.publish_terminal("pipe-1", {"state": "completed"})

    wait_for(lambda: control_of(rig, 2) is not None)
    time.sleep(0.2)
    assert len(rig["connects"]) == 2
