"""start_agent_instance with session handlers: the backend's HTTP and both PubNub clients are
faked, and the route client goes through the real PubNub adapter."""

from __future__ import annotations

import json
import threading
import time
from types import SimpleNamespace
from typing import Any, Dict, List, Optional

import pytest
from pubnub.enums import PNOperationType

from blocks_network import agent_instance as ai
from blocks_network.agent_auth import AgentAuth, _HttpError
from blocks_network.agent_registry import ConnectAgentResult
from blocks_network.types import AgentInstanceOptions

from tests.conftest import minimal_card
from tests.session_provider_fakes import (
    route_grant_body,
    wait_for,
)

CONTROL_CHANNEL = "agent.cccccccc.control"
AGENT_JWT = "agent-jwt"


class _Chain:
    """One PubNub builder call: records its arguments and runs ``on_done`` at the end."""

    def __init__(self, on_done) -> None:
        self.args: Dict[str, Any] = {}
        self._on_done = on_done

    def __getattr__(self, name: str):
        if name in ("sync", "execute"):
            return lambda: self._on_done(self.args)
        return lambda value=None: (self.args.__setitem__(name, value), self)[1]


class FakePubNub:
    def __init__(
        self, user_id: str, subscribe_key: str = "sub-injected", publish_key: str = "pub-injected"
    ) -> None:
        self.user_id = user_id
        self.config = SimpleNamespace(publish_key=publish_key, subscribe_key=subscribe_key)
        self.listeners: List[Any] = []
        self.subscribed: List[List[str]] = []
        self.published: List[Dict[str, Any]] = []
        self.tokens: List[str] = []
        # ("set_state", state) and ("unsubscribe", channels), in call order.
        self.presence_calls: List[Any] = []
        # Set to hold the leave's completion until the test calls leave_went_out().
        self.hold_leave: Optional[bool] = None

    def add_listener(self, listener: Any) -> None:
        self.listeners.append(listener)

    def remove_listener(self, listener: Any) -> None:
        if listener in self.listeners:
            self.listeners.remove(listener)

    def set_token(self, token: str) -> None:
        self.tokens.append(token)

    def set_filter_expression(self, _expression: str) -> None:
        pass

    def subscribe(self) -> _Chain:
        def done(args):
            self.subscribed.append(args["channels"])
            self.status("PNConnectedCategory")

        return _Chain(done)

    def unsubscribe(self) -> _Chain:
        def done(args):
            self.presence_calls.append(("unsubscribe", args["channels"]))
            if self.hold_leave is None:
                self.leave_went_out()

        return _Chain(done)

    def leave_went_out(self) -> None:
        """The status the PubNub SDK announces once the leave request completes."""
        for listener in list(self.listeners):
            listener.status(
                self,
                SimpleNamespace(operation=PNOperationType.PNUnsubscribeOperation, category=None),
            )

    def publish(self) -> _Chain:
        return _Chain(lambda args: self.published.append(args["message"]))

    def set_state(self) -> _Chain:
        return _Chain(lambda args: self.presence_calls.append(("set_state", args["state"])))

    def states(self) -> List[Dict[str, Any]]:
        return [args for call, args in list(self.presence_calls) if call == "set_state"]

    def last_state(self) -> Dict[str, Any]:
        states = self.states()
        return states[-1] if states else {}

    def stop(self) -> None:
        self.presence_calls.append(("stop", None))

    def status(self, category: str) -> None:
        for listener in list(self.listeners):
            listener.status(self, SimpleNamespace(category=category))

    def deliver(self, channel: str, publisher: str, message: Any) -> None:
        event = SimpleNamespace(
            channel=channel, publisher=publisher, message=message, user_metadata={}
        )
        for listener in list(self.listeners):
            listener.message(self, event)

    def of_type(self, message_type: str) -> List[Dict[str, Any]]:
        return [
            m for m in list(self.published) if isinstance(m, dict) and m.get("type") == message_type
        ]


class FakeOpenSessions:
    """The open sessions the instance is given; the new provider runtime will provide them."""

    def __init__(self) -> None:
        """Start with no sessions and no listeners."""
        self._count = 0
        self._listeners: List[Any] = []
        self.closes = 0
        self.on_close: Optional[Any] = None

    @property
    def open_session_count(self) -> int:
        return self._count

    def set(self, count: int) -> None:
        if count == self._count:
            return
        self._count = count
        for listener in list(self._listeners):
            listener()

    def close_sessions(self) -> None:
        self.closes += 1
        if self.on_close is not None:
            self.on_close()
        else:
            self.set(0)

    def on_session_count_change(self, listener: Any) -> None:
        self._listeners.append(listener)


@pytest.fixture
def backend(monkeypatch):
    """Fakes connect and the agent-JWT HTTP calls; ``route_answer`` is (status, body)."""
    state: Dict[str, Any] = {"calls": [], "route_answer": (201, route_grant_body())}

    def fake_connect(_agent_name, options):
        options.agent_auth._access_token = AGENT_JWT
        return ConnectAgentResult(
            agent_id="agent-1", control_channel=CONTROL_CHANNEL, instance_id="AG-echo_agent-1"
        )

    def fake_request(_self, url, method="GET", body=None, headers=None):
        path = url.replace("http://backend.test", "")
        sent = json.loads(body) if body else None
        state["calls"].append(
            {
                "method": method,
                "path": path,
                "authorization": headers.get("Authorization"),
                "body": sent,
            }
        )
        if path == "/api/v1/provider/routes":
            status, answer = state["route_answer"]
            if status >= 300:
                raise _HttpError(status, answer)
            return answer, status
        if path == "/api/v1/provider/checkpoints":
            return {"routeId": sent["routeId"], "idempotencyKey": sent["idempotencyKey"]}, 200
        if path.startswith("/api/v1/provider/sessions/") and "lookup" in state:
            return state["lookup"](path.rsplit("/", 1)[-1]), 200
        return {}, 200

    route_clients: List[FakePubNub] = []

    def fake_create_pubnub_client(**kwargs):
        client = FakePubNub(kwargs.get("user_id", ""), kwargs.get("subscribe_key", ""))
        client.created_with = kwargs
        route_clients.append(client)
        return client

    monkeypatch.setattr("blocks_network.agent_registry.connect_agent", fake_connect)
    monkeypatch.setattr(AgentAuth, "_request", fake_request)
    monkeypatch.setattr(ai, "create_pubnub_client", fake_create_pubnub_client)
    state["route_clients"] = route_clients
    state["sessions"] = FakeOpenSessions()
    monkeypatch.setattr(
        "blocks_network._session.open_sessions.provided_open_sessions", lambda: state["sessions"]
    )
    handles: List[Any] = []
    state["handles"] = handles
    yield state
    for handle in handles:
        handle.stop()


def _start(backend, control: FakePubNub, **options: Any):
    handle = ai.start_agent_instance(
        AgentInstanceOptions(
            card=minimal_card(),
            pubnub=control,
            agent_name="echo_agent",
            base_url="http://backend.test",
            **options,
        )
    )
    backend["handles"].append(handle)
    return handle


def _route_calls(backend) -> List[Dict[str, Any]]:
    return [c for c in backend["calls"] if c["path"] == "/api/v1/provider/routes"]


def test_serves_tasks_only_and_registers_no_route_when_on_exchange_is_set(
    backend, monkeypatch
) -> None:
    warnings: List[str] = []

    def capture(level, message, **fields):
        if fields.get("event") == "session_provider_unavailable":
            warnings.append(message)

    monkeypatch.setattr(ai, "log_agent_instance_event", capture)
    control = FakePubNub("control")
    handled = threading.Event()
    handle = _start(
        backend,
        control,
        handler=lambda *_: handled.set(),
        on_exchange=lambda *_: {},
    )
    start_task = {
        "type": "StartTask",
        "taskId": "t1",
        "agentName": "echo_agent",
        "ownerId": "user-1",
        "taskKind": "request",
        "hasStream": False,
    }
    event = SimpleNamespace(message=start_task, user_metadata={"instance": handle.instance_id})
    control.listeners[0].message(control, event)

    assert handled.wait(3)
    assert warnings and "Node SDK" in warnings[0]
    assert _route_calls(backend) == []


def _has(state: Dict[str, Any], **expected: Any) -> bool:
    return all(state.get(key) == value for key, value in expected.items())


def _states_before_the_leave(control: FakePubNub) -> List[Dict[str, Any]]:
    leave = control.presence_calls.index(("unsubscribe", [CONTROL_CHANNEL]))
    return [args for call, args in control.presence_calls[:leave] if call == "set_state"]


def test_writes_no_status_while_no_session_can_be_opened_and_draining_before_it_leaves(
    backend,
) -> None:
    backend["sessions"] = None
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(control.states)
    time.sleep(0.05)
    for state in control.states():
        assert "status" not in state
        assert "sessions" not in state

    handle.stop_and_wait()

    assert _has(_states_before_the_leave(control)[-1], status="draining", sessions=0)


def test_presence_state_is_offered_with_its_session_count_and_draining_before_the_leave(
    backend,
) -> None:
    sessions = backend["sessions"]
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})

    wait_for(lambda: _has(control.last_state(), status="offered", sessions=0))
    assert _has(control.last_state(), activeTasks=0)
    assert isinstance(control.last_state()["concurrency"], int)
    sessions.set(2)
    wait_for(lambda: _has(control.last_state(), status="offered", sessions=2))
    sessions.set(1)
    wait_for(lambda: _has(control.last_state(), status="offered", sessions=1))

    handle.stop_and_wait()
    assert _states_before_the_leave(control)[-1]["status"] == "draining"
    leave = control.presence_calls.index(("unsubscribe", [CONTROL_CHANNEL]))
    after_leave = [args for call, args in control.presence_calls[leave:] if call == "set_state"]
    assert all(state["status"] == "draining" for state in after_leave)


def test_draining_waits_for_a_count_write_in_flight_and_is_the_last_state_before_the_leave(
    backend,
) -> None:
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))

    in_flight = threading.Event()
    release = threading.Event()
    plain_set_state = control.set_state

    def held_set_state() -> _Chain:
        control.set_state = plain_set_state

        def send(args: Dict[str, Any]) -> None:
            in_flight.set()
            release.wait(5)
            control.presence_calls.append(("set_state", args["state"]))

        return _Chain(send)

    control.set_state = held_set_state
    backend["sessions"].set(1)
    assert in_flight.wait(5)

    stopper = threading.Thread(target=handle.stop_and_wait)
    stopper.start()
    time.sleep(0.05)
    assert ("unsubscribe", [CONTROL_CHANNEL]) not in control.presence_calls

    release.set()
    stopper.join(5)
    assert _states_before_the_leave(control)[-1]["status"] == "draining"


@pytest.mark.parametrize(
    "options",
    [
        pytest.param({}, id="serves-tasks-only"),
        pytest.param(
            {"instance_id": "AG-echo_agent-own", "on_exchange": lambda *_: {}},
            id="brings-its-own-instance-id",
        ),
    ],
)
def test_presence_state_carries_no_session_keys_for_a_task_wire_instance(
    backend, options
) -> None:
    control = FakePubNub("control")
    handle = _start(backend, control, handler=lambda *_: {}, **options)
    wait_for(lambda: control.states())

    handle.stop()
    assert ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls
    for state in control.states():
        assert "status" not in state
        assert "sessions" not in state


def test_leaves_the_channel_when_the_draining_state_never_settles(backend, monkeypatch) -> None:
    monkeypatch.setattr(ai, "_DRAIN_STATE_WAIT_S", 0.1)
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    never = threading.Event()
    control.set_state = lambda: _Chain(lambda _args: never.wait(5))

    started = time.monotonic()
    handle.stop_and_wait()

    assert time.monotonic() - started < 2
    assert ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls
    never.set()


def test_stops_the_client_only_after_the_leave_went_out(backend) -> None:
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.hold_leave = True

    stopper = threading.Thread(target=handle.stop_and_wait)
    stopper.start()
    wait_for(lambda: ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls)
    time.sleep(0.05)
    assert ("stop", None) not in control.presence_calls

    control.leave_went_out()
    stopper.join(5)
    calls = [call for call, _ in control.presence_calls]
    assert calls.index("unsubscribe") < calls.index("stop")
    assert control.states()[-1]["status"] == "draining"


def test_stop_returns_at_once_for_a_session_provider_and_drains_in_the_background(
    backend,
) -> None:
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.hold_leave = True

    handle.stop()

    assert ("stop", None) not in control.presence_calls
    wait_for(lambda: ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls)
    control.leave_went_out()
    wait_for(lambda: ("stop", None) in control.presence_calls)


def test_dispatches_a_task_without_waiting_on_a_held_presence_write(backend) -> None:
    control = FakePubNub("control")
    ran = threading.Event()
    handle = _start(
        backend,
        control,
        on_exchange=lambda *_: {},
        handler=lambda *_: ran.set() or {},
    )
    wait_for(lambda: _has(control.last_state(), status="offered"))
    release = threading.Event()
    control.set_state = lambda: _Chain(lambda _args: release.wait(5))

    started = time.monotonic()
    control.deliver(
        CONTROL_CHANNEL,
        "uuid-backend",
        {
            "type": "StartTask",
            "taskId": "t-1",
            "agentName": "echo_agent",
            "ownerId": "alice",
            "taskKind": "request",
            "hasStream": False,
        },
    )

    assert time.monotonic() - started < 1
    assert ran.wait(2)
    release.set()
    handle.stop()


START_TASK = {
    "type": "StartTask",
    "taskId": "t-1",
    "agentName": "echo_agent",
    "ownerId": "alice",
    "taskKind": "request",
    "hasStream": False,
}


def test_closes_its_open_sessions_before_it_leaves_waiting_for_one_still_opening(backend) -> None:
    sessions = backend["sessions"]
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    sessions.set(2)

    # One session closes at once; the other is still opening, so its close lands later.
    def close() -> None:
        sessions.set(1)
        threading.Timer(0.1, lambda: sessions.set(0)).start()

    sessions.on_close = close
    open_at_the_leave: List[int] = []
    plain_unsubscribe = control.unsubscribe

    def unsubscribe() -> _Chain:
        open_at_the_leave.append(sessions.open_session_count)
        return plain_unsubscribe()

    control.unsubscribe = unsubscribe

    handle.stop_and_wait()

    assert sessions.closes == 1
    assert open_at_the_leave == [0]


def test_dispatches_a_task_that_arrives_while_the_drain_waits_for_its_state(backend) -> None:
    control = FakePubNub("control")
    ran = threading.Event()
    handle = _start(
        backend, control, on_exchange=lambda *_: {}, handler=lambda *_: ran.set() or {}
    )
    wait_for(lambda: _has(control.last_state(), status="offered"))
    release = threading.Event()
    plain_set_state = control.set_state

    def held_set_state() -> _Chain:
        control.set_state = plain_set_state

        def send(args: Dict[str, Any]) -> None:
            release.wait(5)
            control.presence_calls.append(("set_state", args["state"]))

        return _Chain(send)

    control.set_state = held_set_state

    handle.stop()
    control.deliver(CONTROL_CHANNEL, "uuid-backend", START_TASK)

    assert ran.wait(2)
    assert ("unsubscribe", [CONTROL_CHANNEL]) not in control.presence_calls
    release.set()


def test_takes_no_task_once_a_drain_has_started_its_leave(backend) -> None:
    control = FakePubNub("control")
    ran = threading.Event()
    handle = _start(
        backend, control, on_exchange=lambda *_: {}, handler=lambda *_: ran.set() or {}
    )
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.hold_leave = True

    handle.stop()
    wait_for(lambda: ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls)
    control.deliver(CONTROL_CHANNEL, "uuid-backend", START_TASK)

    assert not ran.wait(0.3)
    control.leave_went_out()


def test_takes_no_task_that_arrives_as_a_task_only_instance_leaves(backend) -> None:
    control = FakePubNub("control")
    ran = threading.Event()
    handle = _start(backend, control, handler=lambda *_: ran.set() or {})
    wait_for(lambda: control.states())
    plain_unsubscribe = control.unsubscribe

    def unsubscribe() -> _Chain:
        control.deliver(CONTROL_CHANNEL, "uuid-backend", START_TASK)
        return plain_unsubscribe()

    control.unsubscribe = unsubscribe

    handle.stop()

    assert not ran.wait(0.3)


def test_coalesces_a_burst_behind_a_held_write_into_one_write_of_the_final_state(backend) -> None:
    sessions = backend["sessions"]
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    in_flight = threading.Event()
    release = threading.Event()
    plain_set_state = control.set_state

    def held_set_state() -> _Chain:
        control.set_state = plain_set_state

        def send(args: Dict[str, Any]) -> None:
            in_flight.set()
            release.wait(5)
            control.presence_calls.append(("set_state", args["state"]))

        return _Chain(send)

    control.set_state = held_set_state
    sessions.set(1)
    assert in_flight.wait(5)
    writes = len(control.states())
    sessions.set(2)
    sessions.set(3)
    time.sleep(0.05)

    release.set()
    wait_for(lambda: _has(control.last_state(), sessions=3))
    time.sleep(0.05)
    assert len(control.states()) == writes + 2
    handle.stop()


def test_coalesces_a_session_provider_s_writes_from_before_its_provider_starts(backend) -> None:
    control = FakePubNub("control")
    release = threading.Event()
    control.set_state = lambda: _Chain(lambda _args: release.wait(5))

    started = time.monotonic()
    _start(backend, control, on_exchange=lambda *_: {})

    assert time.monotonic() - started < 2
    release.set()


def test_still_leaves_within_the_drain_budget_when_a_session_close_hangs(backend) -> None:
    sessions = backend["sessions"]
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    sessions.set(1)
    sessions.on_close = lambda: None

    started = time.monotonic()
    handle.stop_and_wait()

    assert ("unsubscribe", [CONTROL_CHANNEL]) in control.presence_calls
    assert time.monotonic() - started < 3
