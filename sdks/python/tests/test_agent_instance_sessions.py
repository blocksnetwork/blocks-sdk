"""start_agent_instance with session handlers: connect and every PubNub client are faked; a
session's client goes through the real PubNub adapter."""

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
from tests.session_provider_fakes import wait_for

CONTROL_CHANNEL = "agent.cccccccc.control"
INSTANCE_CHANNEL = "agent.cccccccc.1111"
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
        self.history_reads: List[Dict[str, Any]] = []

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

    def fetch_messages(self) -> _Chain:
        """Answers from ``history``: (timetoken, publisher, message), the newest last."""

        def done(args):
            self.history_reads.append(args)
            items = [
                SimpleNamespace(timetoken=tt, uuid=uuid, message=message)
                for tt, uuid, message in getattr(self, "history", [])
            ]
            return SimpleNamespace(result=SimpleNamespace(channels={args["channels"][0]: items}))

        return _Chain(done)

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
    """Stands in for the instance's session runtime, so a test sets its open session count."""

    def __init__(self) -> None:
        """Start with no sessions and no listeners."""
        self._count = 0
        self._listeners: List[Any] = []
        self.closes = 0
        self.stops = 0
        self.received: List[Any] = []
        self.on_close: Optional[Any] = None

    def receive(self, message: Any) -> None:
        self.received.append(message)

    def stop(self) -> None:
        self.stops += 1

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


def connect_result(**fields: Any) -> ConnectAgentResult:
    """A session-wire connect: a renewable control token and an instance channel."""
    return ConnectAgentResult(
        **{
            "agent_id": "agent-1",
            "control_channel": CONTROL_CHANNEL,
            "instance_id": "AG-echo_agent-1",
            "pam_token": "control-token",
            "pam_token_ttl_minutes": 1440,
            "instance_channel": INSTANCE_CHANNEL,
            **fields,
        }
    )


@pytest.fixture
def backend(monkeypatch):
    """Fakes connect, every PubNub client, and the instance's session runtime unless a test
    asks for the real one with ``real_sessions``."""
    state: Dict[str, Any] = {"connects": [], "connect_results": []}

    def fake_connect(_agent_name, options):
        options.agent_auth._access_token = AGENT_JWT
        state["connects"].append(options)
        results = state["connect_results"]
        answer = results.pop(0) if results else connect_result()
        return answer

    created: List[FakePubNub] = []

    def fake_create_pubnub_client(**kwargs):
        client = FakePubNub(kwargs.get("user_id", ""), kwargs.get("subscribe_key", ""))
        client.created_with = kwargs
        created.append(client)
        return client

    real_instance_sessions = ai.InstanceSessions

    def instance_sessions(**kwargs):
        state["session_options"] = kwargs
        if state.get("real_sessions"):
            state["runtime"] = real_instance_sessions(**kwargs)
            return state["runtime"]
        return state["sessions"]

    monkeypatch.setattr("blocks_network.agent_registry.connect_agent", fake_connect)
    monkeypatch.setattr(AgentAuth, "_request", lambda *_a, **_k: ({}, 200))
    monkeypatch.setattr(ai, "create_pubnub_client", fake_create_pubnub_client)
    monkeypatch.setattr(ai, "InstanceSessions", instance_sessions)
    state["created"] = created
    state["sessions"] = FakeOpenSessions()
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


def test_serves_tasks_only_when_connect_gives_no_renewable_control_token(
    backend, monkeypatch
) -> None:
    infos: List[str] = []

    def capture(level, message, **fields):
        if fields.get("event") == "session_provider_unavailable":
            infos.append(message)

    monkeypatch.setattr(ai, "log_agent_instance_event", capture)
    backend["connect_results"].append(connect_result(pam_token_ttl_minutes=None))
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
    assert infos == ["sessions are not available for this instance; serving tasks only"]
    assert control.subscribed == [[CONTROL_CHANNEL]]
    assert "session_options" not in backend


def _has(state: Dict[str, Any], **expected: Any) -> bool:
    return all(state.get(key) == value for key, value in expected.items())


def _leave_index(control: FakePubNub) -> Optional[int]:
    for index, (call, args) in enumerate(list(control.presence_calls)):
        if call == "unsubscribe" and CONTROL_CHANNEL in args:
            return index
    return None


def _left(control: FakePubNub) -> bool:
    return _leave_index(control) is not None


def _states_before_the_leave(control: FakePubNub) -> List[Dict[str, Any]]:
    leave = _leave_index(control)
    return [args for call, args in control.presence_calls[:leave] if call == "set_state"]


def test_writes_no_status_while_no_session_can_be_opened_and_draining_before_it_leaves(
    backend,
) -> None:
    backend["connect_results"].append(connect_result(instance_channel=None))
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
    leave = _leave_index(control)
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
    assert not _left(control)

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
    assert _left(control)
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
    assert _left(control)
    never.set()


def test_stops_the_client_only_after_the_leave_went_out(backend) -> None:
    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=lambda *_: {})
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.hold_leave = True

    stopper = threading.Thread(target=handle.stop_and_wait)
    stopper.start()
    wait_for(lambda: _left(control))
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
    wait_for(lambda: _left(control))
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
    assert not _left(control)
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
    wait_for(lambda: _left(control))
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

    assert _left(control)
    assert time.monotonic() - started < 3


# -- the real session runtime behind the instance channel ------------------------------------


SESSION_NEW = {
    "type": "session_new",
    "sessionId": "s1",
    "channel": "sess.s1",
    "pamToken": "session-token",
    "ttlMinutes": 43200,
    "creatorId": "con-1",
    "backendId": "blocks-backend",
    "agentName": "echo_agent",
    "orgId": "org-1",
    "ownerId": "user-1",
    "callerClaims": {},
}


def test_subscribes_to_its_instance_channel_and_serves_a_session_offered_there(backend) -> None:
    backend["real_sessions"] = True
    control = FakePubNub("control")

    def on_exchange(_ctx, exchange):
        return {"artifacts": [{"data": "echo", "mimeType": "text/plain"}]}

    _start(backend, control, on_exchange=on_exchange)
    wait_for(lambda: _has(control.last_state(), status="offered", sessions=0, maxSessions=1))
    assert control.subscribed == [[CONTROL_CHANNEL, INSTANCE_CHANNEL]]
    assert backend["connects"][0].max_sessions == 1

    control.deliver(INSTANCE_CHANNEL, "blocks-backend", SESSION_NEW)
    wait_for(lambda: len(backend["created"]) == 1)
    session_client = backend["created"][0]
    assert session_client.user_id == "AG-echo_agent-1"
    assert session_client.created_with["subscribe_retry_unbounded"] is True
    assert session_client.tokens == ["session-token"]
    wait_for(lambda: session_client.of_type("session_ready"))
    assert session_client.subscribed == [["sess.s1"]]
    wait_for(lambda: _has(control.last_state(), sessions=1))

    session_client.deliver(
        "sess.s1",
        "con-1",
        {
            "type": "exchange",
            "protocolVersion": "2026-05-01",
            "sessionId": "s1",
            "seq": 1,
            "ts": 0,
            "exchangeId": "e1",
            "requestParts": [{"text": "hi"}],
        },
    )

    wait_for(lambda: session_client.of_type("exchange_outcome"))
    [outcome] = session_client.of_type("exchange_outcome")
    assert (outcome["exchangeId"], outcome["state"]) == ("e1", "completed")
    assert len(session_client.of_type("exchange_artifact")) == 1


@pytest.mark.parametrize(
    "options,sent",
    [
        pytest.param({"on_exchange": lambda *_: {}, "max_sessions": 3}, 3, id="serves-sessions"),
        pytest.param({"handler": lambda *_: {}, "max_sessions": 3}, None, id="tasks-only"),
    ],
)
def test_sends_max_sessions_at_connect_only_when_it_serves_sessions(
    backend, options: Dict[str, Any], sent: Optional[int]
) -> None:
    _start(backend, FakePubNub("control"), **options)

    wait_for(lambda: backend["connects"])
    assert backend["connects"][0].max_sessions == sent


def test_takes_the_cards_max_sessions_and_holds_its_limits_to_the_cards_maximum(backend) -> None:
    card = minimal_card()
    card["runtime"] = {
        **card.get("runtime", {}),
        "maxSessions": 4,
        "maxSessionIdleSec": 30,
        "maxExchangeSec": 60,
    }
    control = FakePubNub("control")
    handle = ai.start_agent_instance(
        AgentInstanceOptions(
            card=card,
            pubnub=control,
            agent_name="echo_agent",
            base_url="http://backend.test",
            on_exchange=lambda *_: {},
            max_session_idle_sec=900,
            max_exchange_sec=10,
        )
    )
    backend["handles"].append(handle)

    wait_for(lambda: _has(control.last_state(), status="offered", maxSessions=4))
    assert backend["connects"][0].max_sessions == 4
    options = backend["session_options"]
    assert options["max_sessions"] == 4
    assert (options["limits"].idle_s, options["limits"].exchange_s) == (30, 10)



def _from_creator(seq: int, message_type: str, **fields: Any) -> Dict[str, Any]:
    return {
        "type": message_type,
        "protocolVersion": "2026-05-01",
        "sessionId": "s1",
        "seq": seq,
        "ts": 0,
        **fields,
    }


def test_ends_unopened_a_session_whose_creator_closed_before_the_subscription(
    backend, monkeypatch
) -> None:
    backend["real_sessions"] = True
    created = backend["created"]
    plain_create = ai.create_pubnub_client

    def with_history(**kwargs):
        client = plain_create(**kwargs)
        client.history = [(17000000000000001, "con-1", _from_creator(1, "session_close"))]
        return client

    monkeypatch.setattr(ai, "create_pubnub_client", with_history)
    opened: List[str] = []
    control = FakePubNub("control")
    _start(
        backend,
        control,
        on_exchange=lambda *_: {},
        on_session_open=lambda ctx: opened.append(ctx.session_id),
    )
    wait_for(lambda: _has(control.last_state(), status="offered"))

    control.deliver(INSTANCE_CHANNEL, "blocks-backend", SESSION_NEW)

    wait_for(lambda: created and created[0].of_type("session_end"))
    session_client = created[0]
    [read] = session_client.history_reads
    assert (read["channels"], read["include_uuid"]) == (["sess.s1"], True)
    assert opened == []
    assert session_client.of_type("session_ready") == []
    assert session_client.of_type("session_end")[0]["reason"] == "consumer_closed"


def test_refuses_an_exchange_that_misses_the_cards_required_input(backend) -> None:
    backend["real_sessions"] = True
    card = minimal_card()
    card["io"] = {**card.get("io", {}), "inputs": [{"id": "prompt", "required": True}]}
    handled: List[str] = []
    control = FakePubNub("control")
    handle = ai.start_agent_instance(
        AgentInstanceOptions(
            card=card,
            pubnub=control,
            agent_name="echo_agent",
            base_url="http://backend.test",
            on_exchange=lambda _ctx, exchange: handled.append(exchange.exchange_id) or {},
        )
    )
    backend["handles"].append(handle)
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.deliver(INSTANCE_CHANNEL, "blocks-backend", SESSION_NEW)
    wait_for(lambda: backend["created"] and backend["created"][0].of_type("session_ready"))
    session_client = backend["created"][0]

    for seq, exchange_id, parts in (
        (1, "bad", [{"partId": "other", "text": "x"}]),
        (2, "good", [{"partId": "prompt", "text": "hi"}]),
    ):
        session_client.deliver(
            "sess.s1",
            "con-1",
            _from_creator(seq, "exchange", exchangeId=exchange_id, requestParts=parts),
        )

    wait_for(lambda: len(session_client.of_type("exchange_outcome")) == 2)
    bad, good = session_client.of_type("exchange_outcome")
    assert (bad["state"], bad["error"], bad["reason"]) == ("failed", "invalid_input", "PART_ID_UNKNOWN")
    assert good["state"] == "completed"
    assert handled == ["good"]



def test_gives_each_session_handler_its_own_openers_token_with_the_agent_credential(
    backend, monkeypatch
) -> None:
    backend["real_sessions"] = True
    sent: List[Dict[str, Any]] = []

    # Below the credential: the request authenticated_request builds is what is checked.
    def http(_self, url, method="GET", body=None, headers=None):
        sent.append(
            {"url": url, "authorization": headers.get("Authorization"), "body": json.loads(body)}
        )
        session_id = json.loads(body)["sessionId"]
        return {"accessToken": f"token-for-{session_id}", "tokenType": "Bearer", "expiresAt": "x"}, 200

    monkeypatch.setattr(AgentAuth, "_request", http)
    tokens: Dict[str, str] = {}

    def on_exchange(ctx, _exchange):
        tokens[ctx.session_id] = ctx.connections.get_token("github").access_token
        return {}

    control = FakePubNub("control")
    _start(backend, control, on_exchange=on_exchange, max_sessions=2)
    wait_for(lambda: _has(control.last_state(), status="offered"))
    created = backend["created"]
    for index, session_id in enumerate(("s1", "s2")):
        offer = {**SESSION_NEW, "sessionId": session_id, "channel": f"sess.{session_id}"}
        control.deliver(INSTANCE_CHANNEL, "blocks-backend", offer)
        wait_for(lambda: len(created) > index and created[index].of_type("session_ready"))
        exchange = {**_from_creator(1, "exchange", exchangeId="e1", requestParts=[])}
        exchange["sessionId"] = session_id
        created[index].deliver(f"sess.{session_id}", "con-1", exchange)
        wait_for(lambda: created[index].of_type("exchange_outcome"))

    assert tokens == {"s1": "token-for-s1", "s2": "token-for-s2"}
    assert sent == [
        {
            "url": "http://backend.test/api/v1/connections/token",
            "authorization": f"Bearer {AGENT_JWT}",
            "body": {"sessionId": session_id, "integration": "github"},
        }
        for session_id in ("s1", "s2")
    ]



def test_opens_a_session_from_an_exchange_on_the_agents_credential_naming_its_parent(
    backend, monkeypatch
) -> None:
    from blocks_network import SessionError
    from blocks_network._session import http as session_http

    backend["real_sessions"] = True
    opens: List[Dict[str, Any]] = []

    def open_session(_self, agent_name, idempotency_key=None, parent=None):
        opens.append({"agent": agent_name, "parent": parent.wire() if parent else None})
        raise SessionError("SESSION_NO_ROUTE", "no route")

    monkeypatch.setattr(session_http.SessionHttp, "open_session", open_session)
    refused: List[str] = []

    def on_exchange(_ctx, exchange):
        try:
            exchange.sessions.call("other_agent", "hi")
        except SessionError as err:
            refused.append(err.code)
        return {}

    control = FakePubNub("control")
    _start(backend, control, on_exchange=on_exchange)
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.deliver(INSTANCE_CHANNEL, "blocks-backend", SESSION_NEW)
    wait_for(lambda: backend["created"] and backend["created"][0].of_type("session_ready"))

    backend["created"][0].deliver(
        "sess.s1", "con-1", _from_creator(1, "exchange", exchangeId="e1", requestParts=[])
    )

    wait_for(lambda: backend["created"][0].of_type("exchange_outcome"))
    assert refused == ["SESSION_NO_ROUTE"]
    assert opens == [
        {
            "agent": "other_agent",
            "parent": {"sessionId": "s1", "exchangeId": "e1", "instanceId": "AG-echo_agent-1"},
        }
    ]


def test_closes_a_session_an_exchange_opened_and_left_open_when_the_instance_stops(
    backend, monkeypatch
) -> None:
    from blocks_network._session import client as session_client_module
    from blocks_network._session import http as session_http
    from blocks_network._session import session as session_module
    from blocks_network._session.http import OpenedSession

    backend["real_sessions"] = True
    monkeypatch.setattr(session_module, "SESSION_CLOSE_SETTLE_S", 0.2)
    opened = OpenedSession(
        session_id="child",
        session_channel="sess.child",
        pam_token="child-token",
        ttl_minutes=60,
        consumer_transport_uuid="con-child",
        provider_transport_uuid="prov-child",
        backend_transport_uuid="blocks-backend",
    )
    monkeypatch.setattr(
        session_http.SessionHttp, "open_session", lambda *_a, **_k: opened
    )
    children: List[FakePubNub] = []

    class ChildPubNub(FakePubNub):
        def subscribe(self) -> _Chain:
            # As PubNub does: the connected status comes later, from its own thread.
            def done(args):
                self.subscribed.append(args["channels"])
                threading.Thread(target=self.status, args=("PNConnectedCategory",)).start()

            return _Chain(done)

        def unsubscribe_all(self) -> None:
            pass

    def child_pubnub(**kwargs: Any) -> FakePubNub:
        child = ChildPubNub(kwargs["user_id"])
        # The provider's session_ready, read from History at open.
        child.history = [
            (1, "prov-child", {"type": "session_ready", "sessionId": "child", "seq": 1, "ts": 1})
        ]
        children.append(child)
        return child

    monkeypatch.setattr(session_client_module, "create_pubnub_client", child_pubnub)
    held: List[Any] = []

    def on_exchange(_ctx, exchange):
        held.append(exchange.sessions.open_session("other_agent"))
        return {}

    control = FakePubNub("control")
    handle = _start(backend, control, on_exchange=on_exchange)
    wait_for(lambda: _has(control.last_state(), status="offered"))
    control.deliver(INSTANCE_CHANNEL, "blocks-backend", SESSION_NEW)
    wait_for(lambda: backend["created"] and backend["created"][0].of_type("session_ready"))
    backend["created"][0].deliver(
        "sess.s1", "con-1", _from_creator(1, "exchange", exchangeId="e1", requestParts=[])
    )
    wait_for(lambda: backend["created"][0].of_type("exchange_outcome"))
    [child] = children
    assert held[0].state == "ready" and child.of_type("session_close") == []

    handle.stop()

    wait_for(lambda: ("stop", None) in child.presence_calls, timeout=5)
    assert len(child.of_type("session_close")) == 1
    assert child.listeners == []
