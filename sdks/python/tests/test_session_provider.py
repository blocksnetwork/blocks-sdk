"""An instance's session runtime at its boundary: offers arrive as the instance channel's
messages, and each session's PubNub client is faked. Node mirror: tests/session-provider.test.ts."""

from __future__ import annotations

import base64
import copy
import contextlib
import threading
import time
from typing import Any, Callable, Dict, List, Optional

import pytest

from blocks_network._session.consumer_receiver import GAP_RECOVERY_DELAY_S
from blocks_network._session.errors import SessionAuthRequiredError
from blocks_network._session.instance_sessions import (
    HISTORY_RETRY_S,
    SESSION_CONNECT_TIMEOUT_S,
    InstanceSessions,
)
from blocks_network._session.provider_session import (
    MAX_HELD_CREATOR_MESSAGES,
    MAX_PENDING_EXCHANGES,
    MAX_SETTLED_EXCHANGE_IDS,
    SESSION_OPEN_TIMEOUT_S,
)
from blocks_network._session.provider_session import spawn_daemon as real_spawn_daemon  # unpatched
from blocks_network._session.provider_types import SessionHandlers
from blocks_network._session.session_limits import SESSION_LIFETIME_S, SessionLimits
from blocks_network.config import ARTIFACT_INLINE_LIMIT_BYTES
from blocks_network.connections import ConnectionRequiredError
from blocks_network.protocol_version import CURRENT_PROTOCOL_VERSION

from pubnub.errors import PNERR_SERVER_ERROR
from pubnub.exceptions import PubNubException

from blocks_network._session import publish_retry
from tests.policy_refusal import policy_refusal
from tests.session_provider_fakes import (
    BACKEND_ID,
    CREATOR_ID,
    INSTANCE_ID,
    Activity,
    FakeScheduler,
    FakeSessionClient,
    Gate,
    PublishLog,
    from_consumer,
    session_channel,
    session_new,
    text_parts,
    wait_for,
    wait_forever,
)

SESSION = "s1"
CHANNEL = session_channel(SESSION)


_forever = wait_forever
_activity: List[Activity] = []


@pytest.fixture(autouse=True)
def activity(monkeypatch):
    """Tracks the runtime's threads and publishes, so ``quiesce`` can wait for them to settle."""
    from blocks_network._session import instance_sessions, provider_session

    tracker = Activity()
    real_spawn = provider_session.spawn_daemon

    def spawn(fn):
        real_spawn(tracker.tracked(fn))

    real_submit = provider_session._Outbox.submit
    monkeypatch.setattr(provider_session, "spawn_daemon", spawn)
    monkeypatch.setattr(instance_sessions, "spawn_daemon", spawn)
    monkeypatch.setattr(
        provider_session._Outbox,
        "submit",
        lambda self, job: real_submit(self, tracker.tracked(job)),
    )
    _activity.append(tracker)
    yield tracker
    _activity.remove(tracker)


def quiesce() -> None:
    """Wait until the runtime has nothing left to do, so a test can assert nothing happened."""
    _activity[-1].wait_idle()


def _empty(*_: Any) -> Dict[str, Any]:
    return {}


def _exchange(seq: int, exchange_id: str, text: Optional[str] = None) -> Dict[str, Any]:
    return from_consumer(
        SESSION,
        seq,
        "exchange",
        exchangeId=exchange_id,
        requestParts=text_parts(text or exchange_id),
    )


# Long enough that no test meets them unless it asks to.
NO_LIMITS = SessionLimits(idle_s=SESSION_LIFETIME_S, exchange_s=SESSION_LIFETIME_S)


class Harness:
    def __init__(
        self,
        handlers: SessionHandlers,
        max_sessions: Any = 4,
        auto_connect: bool = True,
        limits: SessionLimits = NO_LIMITS,
        inputs: Any = (),
        sessions_for: Any = None,
        upload: Any = None,
        streams: Any = None,
    ):
        self.scheduler = FakeScheduler()
        self.log = PublishLog()
        self.clients: Dict[str, FakeSessionClient] = {}
        self.instance_ended = 0
        self._created: List[FakeSessionClient] = []
        # Applied to the next session client, then cleared.
        self.history: List[Any] = []
        self.history_failures = 0
        self.token_error: Optional[BaseException] = None

        def create_client() -> FakeSessionClient:
            client = FakeSessionClient(INSTANCE_ID, self.log, auto_connect=auto_connect)
            client.history, self.history = self.history, []
            client.history_failures, self.history_failures = self.history_failures, 0
            client.token_error, self.token_error = self.token_error, None
            self._created.append(client)
            return client

        def ended() -> None:
            self.instance_ended += 1

        self.runtime = InstanceSessions(
            max_sessions=max_sessions,
            handlers=handlers,
            limits=limits,
            create_client=create_client,
            scheduler=self.scheduler,
            clock=lambda: self.scheduler.now_ms / 1000,
            inputs=inputs,
            sessions_for=sessions_for,
            upload=upload,
            on_instance_ended=ended,
            streams=streams,
        )

    @property
    def client(self) -> PublishLog:
        """What every session published, in order."""
        return self.log

    def session_client(self, session_id: str = SESSION) -> FakeSessionClient:
        return self.clients[session_id]

    def offer(self, session_id: str = SESSION, **fields: Any) -> None:
        created = len(self._created)
        self.runtime.receive(session_new(session_id, **fields))
        if len(self._created) > created:
            self.clients.setdefault(session_id, self._created[-1])

    def deliver(self, message: Dict[str, Any], publisher: str = CREATOR_ID) -> None:
        session_id = message["sessionId"]
        self.clients[session_id].deliver(session_channel(session_id), publisher, message)

    def open(self, session_id: str = SESSION, **exchange: Any) -> None:
        """Offer the session; an exchange given here is its creator's first, seq 1."""
        self.offer(session_id)
        if exchange:
            self.deliver(from_consumer(session_id, 1, "exchange", **exchange))

    def ready(self, count: int = 1) -> None:
        wait_for(lambda: len(self.client.of_type("session_ready")) == count)

    def backend_end(self, state: str, reason: str, session_id: str = SESSION) -> None:
        self.deliver(
            {"type": "session_end", "sessionId": session_id, "state": state, "reason": reason, "ts": 1},
            BACKEND_ID,
        )


@pytest.fixture
def start():
    harnesses: List[Harness] = []

    def _start(on_exchange=_empty, **kwargs: Any) -> Harness:
        handler_keys = ("on_session_open", "on_session_close")
        handlers = SessionHandlers(
            on_exchange=on_exchange, **{k: kwargs.pop(k) for k in handler_keys if k in kwargs}
        )
        harness = Harness(handlers, **kwargs)
        harnesses.append(harness)
        return harness

    yield _start
    for harness in harnesses:
        harness.runtime.stop()


def test_answers_the_first_exchange_after_session_ready_and_keeps_context_across_turns(
    start,
) -> None:
    turns: Dict[str, int] = {}

    def on_exchange(ctx, exchange):
        turns[ctx.session_id] = turns.get(ctx.session_id, 0) + 1
        text = "".join(part.text for part in exchange.request_parts)
        return {
            "artifacts": [
                {"data": f"turn {turns[ctx.session_id]}: {text}", "mimeType": "text/plain"}
            ]
        }

    h = start(on_exchange, on_session_open=lambda ctx: turns.__setitem__(ctx.session_id, 0))
    h.open(exchangeId="ex1", requestParts=text_parts("hi"))
    wait_for(lambda: len(h.client.outcomes()) == 1)
    h.deliver(_exchange(2, "ex2", "again"))
    wait_for(lambda: len(h.client.outcomes()) == 2)

    sent = h.client.published
    assert [(p.message["type"], p.message["seq"]) for p in sent] == [
        ("session_ready", 1),
        ("exchange_artifact", 2),
        ("exchange_outcome", 3),
        ("exchange_artifact", 4),
        ("exchange_outcome", 5),
    ]
    for p in sent:
        assert p.channel == CHANNEL
        assert p.meta == {"sessionId": SESSION, "protocolVersion": CURRENT_PROTOCOL_VERSION}
        assert p.message["sessionId"] == SESSION
        assert p.message["protocolVersion"] == CURRENT_PROTOCOL_VERSION
        assert isinstance(p.message["ts"], int)
    refs = [m["artifactRef"] for m in h.client.of_type("exchange_artifact")]
    assert all(ref["kind"] == "inline" for ref in refs)
    assert [base64.b64decode(ref["data"]).decode() for ref in refs] == [
        "turn 1: hi",
        "turn 2: again",
    ]
    assert h.client.outcomes() == [("ex1", "completed", None), ("ex2", "completed", None)]


def test_runs_exchanges_one_at_a_time(start) -> None:
    first = Gate()
    started: List[str] = []

    def on_exchange(_ctx, exchange):
        started.append(exchange.exchange_id)
        if exchange.exchange_id == "ex1":
            first.wait()
        return {}

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: started == ["ex1"])
    h.deliver(_exchange(2, "ex2"))
    quiesce()
    assert started == ["ex1"]

    first.open()
    wait_for(lambda: len(h.client.outcomes()) == 2)
    assert started == ["ex1", "ex2"]


def test_publishes_failed_handler_error_when_the_handler_raises(start) -> None:
    def on_exchange(*_):
        raise RuntimeError("boom")

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "handler_error")])


_CONNECT_URL = "https://app.example/connect/o/salesforce?agent=crm"


@pytest.mark.parametrize(
    ("raised", "error"),
    [
        (ConnectionRequiredError("salesforce", "not_connected", _CONNECT_URL), "auth_required"),
        (SessionAuthRequiredError(None, "salesforce", "not_connected", _CONNECT_URL), "auth_required"),
        (ConnectionRequiredError("salesforce", "not_connected", "javascript:alert(1)"), "handler_error"),
    ],
    ids=["a token refused mid-session", "a refused child open", "a refusal whose link is not http(s)"],
)
def test_publishes_the_user_must_connect_outcome_only_when_it_passes_the_relay_check(
    start, raised: Exception, error: str
) -> None:
    def on_exchange(*_):
        raise raised

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes() == [("ex1", "failed", error)])
    (outcome,) = h.client.of_type("exchange_outcome")
    if error == "auth_required":
        assert outcome["details"] == {
            "integration": "salesforce",
            "reason": "not_connected",
            "connectUrl": _CONNECT_URL,
        }
    else:
        assert "details" not in outcome


def test_answers_an_exchange_beyond_the_pending_bound_with_backpressure(start) -> None:
    hold = Gate()
    handled: List[str] = []

    def on_exchange(_ctx, exchange):
        handled.append(exchange.exchange_id)
        hold.wait()
        return {}

    h = start(on_exchange)
    h.open()
    h.ready()
    for i in range(1, MAX_PENDING_EXCHANGES + 2):
        h.deliver(_exchange(i, f"ex{i}"))
    overflow = f"ex{MAX_PENDING_EXCHANGES + 1}"
    wait_for(lambda: h.client.outcomes() == [(overflow, "failed", "session_backpressure")])
    hold.open()
    wait_for(lambda: len(h.client.outcomes()) == MAX_PENDING_EXCHANGES + 1)
    assert overflow not in handled


def test_fails_the_session_once_backpressure_refusals_outrun_their_publishes(start) -> None:
    outcome_gate = Gate()
    h = start(_forever)
    h.open()
    h.ready()

    def hold_outcomes(message):
        if message["type"] == "exchange_outcome":
            outcome_gate.wait()

    h.client.before_publish = hold_outcomes
    flood = MAX_PENDING_EXCHANGES * 2 + 50
    for i in range(1, flood + 1):
        h.deliver(_exchange(i, f"ex{i}"))
    outcome_gate.open()

    wait_for(lambda: len(h.client.ends("failed")) == 1)
    assert h.client.ends("failed")[0]["reason"] == "provider_error"
    states = [f"{state}:{error or ''}" for _, state, error in h.client.outcomes()]
    assert states.count("failed:session_backpressure") == MAX_PENDING_EXCHANGES
    assert states.count("canceled:") == MAX_PENDING_EXCHANGES
    assert len(states) == MAX_PENDING_EXCHANGES * 2


class TestAnExchangeResentWithANewSeq:
    def test_does_not_run_again_while_it_is_running(self, start) -> None:
        hold = Gate()
        handled: List[str] = []

        def on_exchange(_ctx, exchange):
            handled.append(exchange.exchange_id)
            hold.wait()
            return {}

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: handled == ["ex1"])
        h.deliver(_exchange(2, "ex1"))
        h.deliver(_exchange(3, "ex2"))
        hold.open()

        wait_for(lambda: len(h.client.outcomes()) == 2)
        assert handled == ["ex1", "ex2"]
        assert [o[0] for o in h.client.outcomes()] == ["ex1", "ex2"]

    def test_does_not_run_again_while_it_is_queued(self, start) -> None:
        hold = Gate()
        handled: List[str] = []

        def on_exchange(_ctx, exchange):
            handled.append(exchange.exchange_id)
            if exchange.exchange_id == "ex1":
                hold.wait()
            return {}

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: handled == ["ex1"])
        h.deliver(_exchange(2, "ex2"))
        h.deliver(_exchange(3, "ex2"))
        h.deliver(_exchange(4, "ex3"))
        hold.open()

        wait_for(lambda: len(h.client.outcomes()) == 3)
        assert handled == ["ex1", "ex2", "ex3"]
        assert [o[0] for o in h.client.outcomes()] == ["ex1", "ex2", "ex3"]

    def test_runs_nothing_and_publishes_nothing_once_it_has_settled(self, start) -> None:
        handled: List[str] = []

        def on_exchange(_ctx, exchange):
            handled.append(exchange.exchange_id)
            return {"artifacts": [{"data": "done", "mimeType": "text/plain"}]}

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: len(h.client.outcomes()) == 1)
        before = len(h.client.published)
        h.deliver(_exchange(2, "ex1"))
        h.deliver(_exchange(3, "ex2"))

        wait_for(lambda: len(h.client.outcomes()) == 2)
        assert handled == ["ex1", "ex2"]
        assert [p.message["exchangeId"] for p in h.client.published[before:]] == ["ex2", "ex2"]

    def test_draws_one_refusal_when_re_sent_while_that_refusal_is_publishing(self, start) -> None:
        outcome_gate = Gate()
        h = start(_forever)
        h.open()
        h.ready()
        for i in range(1, MAX_PENDING_EXCHANGES + 1):
            h.deliver(_exchange(i, f"ex{i}"))

        def hold_outcomes(message):
            if message["type"] == "exchange_outcome":
                outcome_gate.wait()

        h.client.before_publish = hold_outcomes
        overflow = MAX_PENDING_EXCHANGES + 1
        h.deliver(_exchange(overflow, "extra"))
        h.deliver(_exchange(overflow + 1, "extra"))
        outcome_gate.open()

        wait_for(lambda: len(h.client.outcomes()) == 1)
        quiesce()
        assert h.client.outcomes() == [("extra", "failed", "session_backpressure")]

    def test_remembers_a_bounded_number_of_settled_exchanges(self, start) -> None:
        handled: List[str] = []

        def on_exchange(_ctx, exchange):
            handled.append(exchange.exchange_id)
            return {}

        h = start(on_exchange)
        h.open()
        h.ready()
        total = MAX_SETTLED_EXCHANGE_IDS + 1
        for i in range(1, total + 1):
            h.deliver(_exchange(i, f"ex{i}"))
            wait_for(lambda i=i: len(h.client.outcomes()) == i)
        h.deliver(_exchange(total + 1, "ex2"))
        h.deliver(_exchange(total + 2, "ex1"))

        wait_for(lambda: len(h.client.outcomes()) == total + 1)
        assert handled[total:] == ["ex1"]


def test_settles_a_cooperatively_canceled_exchange_as_canceled(start) -> None:
    h = start(lambda _ctx, exchange: exchange.cancel_event.wait(5) and {})
    h.open(exchangeId="ex1", requestParts=[])
    h.ready()
    h.deliver(from_consumer(SESSION, 2, "exchange_cancel", exchangeId="ex1"))
    wait_for(lambda: h.client.outcomes() == [("ex1", "canceled", None)])


def test_settles_canceled_when_the_cancel_arrives_while_an_artifact_is_publishing(start) -> None:
    release = Gate()
    h = start(
        lambda *_: {
            "artifacts": [
                {"data": "one", "mimeType": "text/plain"},
                {"data": "two", "mimeType": "text/plain"},
            ]
        }
    )

    def hold_artifacts(message):
        if message["type"] == "exchange_artifact":
            release.wait()

    h.client.before_publish = hold_artifacts
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: len(h.client.publish_attempts) == 2)
    h.deliver(from_consumer(SESSION, 2, "exchange_cancel", exchangeId="ex1"))
    release.open()

    wait_for(lambda: h.client.outcomes() == [("ex1", "canceled", None)])
    assert len(h.client.of_type("exchange_artifact")) == 1


def test_session_close_cancels_the_exchange_runs_on_session_close_then_publishes_closed(
    start,
) -> None:
    order: List[str] = []
    h = start(_forever, on_session_close=lambda _ctx, reason: order.append(f"close:{reason}"))
    h.client.before_publish = lambda message: order.append(message["type"])
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: "session_ready" in order)
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    wait_for(lambda: "session_end" in order)

    assert order == ["session_ready", "exchange_outcome", "close:consumer_closed", "session_end"]
    assert h.client.outcomes() == [("ex1", "canceled", None)]
    assert h.client.ends("closed")[0]["reason"] == "consumer_closed"

    h.deliver(_exchange(3, "ex2"))
    h.offer(SESSION)
    quiesce()
    assert len(h.client.published) == 3


def test_provider_close_from_the_handler_publishes_provider_closed(start) -> None:
    h = start(lambda ctx, _exchange: ctx.close())
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["reason"] == "provider_closed"
    assert h.client.outcomes() == [("ex1", "canceled", None)]


def test_fails_the_session_with_provider_error_when_on_session_open_raises(start) -> None:
    calls: List[str] = []

    def on_session_open(_ctx):
        raise RuntimeError("no")

    h = start(
        lambda *_: calls.append("exchange"),
        on_session_open=on_session_open,
        on_session_close=lambda *_: calls.append("close"),
    )
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.ends("failed"))
    assert h.client.ends("failed")[0]["reason"] == "provider_error"
    assert h.client.of_type("session_ready") == []
    # The first exchange never started, so the consumer settles it failed/provider_error.
    assert h.client.outcomes() == []
    assert calls == []


def test_fails_a_session_beyond_max_sessions_with_provider_at_capacity(start) -> None:
    h = start(max_sessions=1)
    h.open("s1")
    h.ready()
    h.open("s2")
    wait_for(lambda: h.client.ends("failed"))
    failed = h.client.ends("failed")[0]
    assert (failed["sessionId"], failed["reason"]) == ("s2", "provider_at_capacity")
    assert [m["sessionId"] for m in h.client.of_type("session_ready")] == ["s1"]


def test_frees_a_closing_sessions_seat_before_its_slow_on_session_close_returns(start) -> None:
    slow_close = Gate()
    h = start(on_session_close=lambda *_: slow_close.wait(), max_sessions=1)
    h.open("s1")
    h.ready()
    h.deliver(from_consumer("s1", 1, "session_close"))
    h.open("s2")

    h.ready(2)
    assert h.client.ends("failed") == []
    slow_close.open()


def test_on_a_backend_notice_ends_the_session_locally_and_publishes_nothing(start) -> None:
    reasons: List[str] = []
    h = start(_forever, on_session_close=lambda _ctx, reason: reasons.append(reason))
    h.open(exchangeId="ex1", requestParts=[])
    h.ready()
    h.backend_end("closed", "idle_timeout")
    wait_for(lambda: reasons == ["idle_timeout"])
    assert [p.message["type"] for p in h.client.published] == ["session_ready"]


def test_a_backend_notice_still_ends_a_closing_session_which_then_publishes_nothing(start) -> None:
    slow_close = Gate()
    h = start(on_session_close=lambda *_: slow_close.wait())
    h.open()
    h.ready()
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    h.backend_end("failed", "route_lost")
    slow_close.open()
    quiesce()
    assert h.client.ends("closed") == []


def test_drops_a_publish_queued_behind_a_slow_one_once_a_backend_notice_ends_it(start) -> None:
    first_artifact = Gate()
    held: List[bool] = []

    def on_exchange(_ctx, exchange):
        for data in ("one", "two"):
            threading.Thread(
                target=lambda d=data: _ignore_errors(lambda: exchange.publish_artifact(d)),
                daemon=True,
            ).start()
        wait_forever()

    def hold_first_artifact(message):
        if message["type"] == "exchange_artifact" and not held:
            held.append(True)
            first_artifact.wait()

    h = start(on_exchange)
    h.client.before_publish = hold_first_artifact
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: held)
    h.backend_end("failed", "route_lost")
    first_artifact.open()
    quiesce()
    assert len(h.client.of_type("exchange_artifact")) == 1


def _ignore_errors(fn) -> None:
    with contextlib.suppress(Exception):
        fn()


def test_fails_the_exchange_for_an_artifact_over_the_inline_limit(start) -> None:
    big = b"\x01" * (ARTIFACT_INLINE_LIMIT_BYTES + 1)
    h = start(lambda *_: {"artifacts": [{"data": big}]})
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "handler_error")])
    assert h.client.of_type("exchange_artifact") == []


def test_defaults_a_mid_exchange_artifact_mime_type(start) -> None:
    h = start(lambda _ctx, exchange: exchange.publish_artifact("x", mime_type=None))
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: len(h.client.outcomes()) == 1)
    ref = h.client.of_type("exchange_artifact")[0]["artifactRef"]
    assert ref["mimeType"] == "application/octet-stream"


#: Tries per publish before it fails: the first and one per retry wait.
PUBLISH_TRIES = len(publish_retry.PUBLISH_RETRY_S) + 1


def unavailable() -> PubNubException:
    return PubNubException(pn_error=PNERR_SERVER_ERROR, errormsg="publish 503", status_code=503)


@pytest.fixture
def fast_publish_retry(monkeypatch):
    monkeypatch.setattr(publish_retry, "PUBLISH_RETRY_S", (0.01,) * len(publish_retry.PUBLISH_RETRY_S))


@pytest.mark.usefixtures("fast_publish_retry")
class TestWhenAPublishFails:
    @staticmethod
    def _failing(client: PublishLog, message_type: str, times: int) -> None:
        left = [times]

        def fail(message):
            if message["type"] == message_type and left[0] > 0:
                left[0] -= 1
                raise unavailable()

        client.before_publish = fail

    @staticmethod
    def _attempts(client: PublishLog, message_type: str) -> int:
        return len([m for m in client.publish_attempts if m["type"] == message_type])

    @staticmethod
    def _reply(*_: Any) -> Dict[str, Any]:
        return {"artifacts": [{"data": "hi", "mimeType": "text/plain"}]}

    def test_retries_on_its_schedule_and_delivers_once(self, start) -> None:
        h = start(self._reply)
        self._failing(h.client, "exchange_artifact", PUBLISH_TRIES - 1)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)])
        assert self._attempts(h.client, "exchange_artifact") == PUBLISH_TRIES
        assert len(h.client.of_type("exchange_artifact")) == 1

    def test_fails_the_exchange_when_its_artifact_cannot_be_published(self, start) -> None:
        h = start(self._reply)
        self._failing(h.client, "exchange_artifact", PUBLISH_TRIES)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "handler_error")])

    def test_fails_the_session_when_an_outcome_cannot_be_published(self, start) -> None:
        h = start()
        self._failing(h.client, "exchange_outcome", PUBLISH_TRIES)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.ends("failed"))
        assert h.client.ends("failed")[0]["reason"] == "provider_error"

    def test_fails_the_session_when_session_ready_cannot_be_published(self, start) -> None:
        handled: List[Any] = []
        h = start(lambda *args: handled.append(args))
        self._failing(h.client, "session_ready", PUBLISH_TRIES)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.ends("failed"))
        assert h.client.ends("failed")[0]["reason"] == "provider_error"
        assert handled == []


def test_retries_a_publish_after_half_a_second_one_second_and_two_with_the_same_message(start) -> None:
    h = start(lambda *_: {"artifacts": [{"data": "hi", "mimeType": "text/plain"}]})
    tries: List[Any] = []

    def fail_three_times(message: Dict[str, Any]) -> None:
        if message["type"] == "exchange_artifact":
            tries.append((time.monotonic(), copy.deepcopy(message)))
            if len(tries) <= 3:
                raise unavailable()

    h.client.before_publish = fail_three_times
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)], timeout=8)

    gaps = [later[0] - earlier[0] for earlier, later in zip(tries, tries[1:])]
    assert len(tries) == 4
    assert 0.45 <= gaps[0] < 0.9
    assert 0.95 <= gaps[1] < 1.5
    assert 1.95 <= gaps[2] < 2.6
    assert all(message == tries[0][1] for _, message in tries)


class TestWhenThePolicyGateRefusesAnAnswer:
    @staticmethod
    def _refusing(client: PublishLog, refusal: BaseException) -> None:
        def refuse(message):
            if message["type"] == "exchange_artifact":
                raise refusal

        client.before_publish = refuse

    @staticmethod
    def _publish_and_ignore(_ctx: Any, exchange: Any) -> Dict[str, Any]:
        try:
            exchange.publish_artifact("It costs $5.")
        except Exception:
            pass
        return {}

    @pytest.mark.parametrize("error", ["policy_rejected", "policy_unavailable"])
    def test_ends_the_exchange_failed_with_the_refusal_error_though_the_handler_returns(
        self, start, error
    ) -> None:
        h = start(self._publish_and_ignore)
        self._refusing(h.client, policy_refusal(error))
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", error)])

    def test_does_not_retry_a_refused_publish(self, start) -> None:
        h = start(lambda *_: {"artifacts": [{"data": "It costs $5.", "mimeType": "text/plain"}]})
        self._refusing(h.client, policy_refusal())
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "policy_rejected")])
        attempts = [m for m in h.client.publish_attempts if m["type"] == "exchange_artifact"]
        assert len(attempts) == 1

    def test_ends_the_session_with_result_failed_after_a_rejected_last_exchange(self, start) -> None:
        h = start(self._publish_and_ignore)
        self._refusing(h.client, policy_refusal())
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: len(h.client.outcomes()) == 1)
        h.deliver(from_consumer(SESSION, 2, "session_close"))
        wait_for(lambda: h.client.ends("closed"))
        assert h.client.ends("closed")[0]["result"] == "failed"

    @staticmethod
    def _refuse_and_hang(_ctx: Any, exchange: Any) -> Dict[str, Any]:
        try:
            exchange.publish_artifact("It costs $5.")
        except Exception:
            pass
        exchange.cancel_event.wait(5)
        return {}

    def _artifact_attempts(self, client: PublishLog) -> int:
        return len([m for m in client.publish_attempts if m["type"] == "exchange_artifact"])

    def test_still_ends_it_policy_rejected_when_a_close_cancels_it_after_the_refusal(
        self, start
    ) -> None:
        h = start(self._refuse_and_hang)
        self._refusing(h.client, policy_refusal())
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: self._artifact_attempts(h.client) == 1)
        h.deliver(from_consumer(SESSION, 2, "session_close"))
        wait_for(lambda: h.client.ends("closed"))
        assert h.client.outcomes() == [("ex1", "failed", "policy_rejected")]
        assert h.client.ends("closed")[0]["result"] == "failed"

    def test_still_ends_it_policy_rejected_when_a_close_lands_while_the_refusal_is_pending(
        self, start
    ) -> None:
        held = threading.Event()

        def refuse_late(message):
            if message["type"] == "exchange_artifact":
                held.wait(5)
                raise policy_refusal()

        h = start(self._publish_and_ignore)
        h.client.before_publish = refuse_late
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: self._artifact_attempts(h.client) == 1)
        h.deliver(from_consumer(SESSION, 2, "session_close"))
        held.set()
        wait_for(lambda: h.client.ends("closed"))
        assert h.client.outcomes() == [("ex1", "failed", "policy_rejected")]
        assert h.client.ends("closed")[0]["result"] == "failed"

    def test_ends_it_policy_rejected_not_exchange_timeout_after_the_refusal(self, start) -> None:
        h = start(self._refuse_and_hang, limits=SessionLimits(idle_s=3600, exchange_s=30))
        self._refusing(h.client, policy_refusal())
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: self._artifact_attempts(h.client) == 1)
        h.scheduler.advance(30_000)
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "policy_rejected")])

    def test_ends_it_policy_rejected_when_buffered_progress_is_refused(self, start) -> None:
        def report(_ctx: Any, exchange: Any) -> Dict[str, Any]:
            exchange.report_status("quoting")
            return {}

        def refuse_progress(message):
            if message["type"] == "exchange_progress":
                raise policy_refusal()

        h = start(report)
        h.client.before_publish = refuse_progress
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "policy_rejected")])
        h.deliver(from_consumer(SESSION, 2, "session_close"))
        wait_for(lambda: h.client.ends("closed"))
        assert h.client.ends("closed")[0]["result"] == "failed"

    def test_treats_a_403_without_the_marker_as_an_ordinary_failure_not_retried(self, start) -> None:
        h = start(lambda *_: {"artifacts": [{"data": "hi", "mimeType": "text/plain"}]})
        left = [1]

        def refuse_once(message):
            if message["type"] == "exchange_artifact" and left[0] > 0:
                left[0] -= 1
                raise PubNubException(errormsg="Forbidden", status_code=403)

        h.client.before_publish = refuse_once
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "handler_error")])
        attempts = [m for m in h.client.publish_attempts if m["type"] == "exchange_artifact"]
        assert len(attempts) == 1


def test_defers_a_close_that_arrives_during_on_session_open_until_it_returns(start) -> None:
    opening = Gate()
    entered = threading.Event()
    order: List[str] = []
    h = start(
        on_session_open=lambda _ctx: (entered.set(), opening.wait()),
        on_session_close=lambda _ctx, reason: order.append(f"close:{reason}"),
    )
    h.client.before_publish = lambda message: order.append(message["type"])
    h.open()
    assert entered.wait(2)
    h.deliver(from_consumer(SESSION, 1, "session_close"))
    quiesce()
    assert order == []

    opening.open()
    wait_for(lambda: "session_end" in order)
    assert order == ["close:consumer_closed", "session_end"]


def test_fails_a_session_whose_on_session_open_never_returns_freeing_its_seat(start) -> None:
    opening = Gate()
    entered: List[str] = []
    closed: List[tuple] = []

    def on_session_open(ctx):
        entered.append(ctx.session_id)
        if ctx.session_id == "s1":
            opening.wait()

    h = start(
        on_session_open=on_session_open,
        on_session_close=lambda ctx, reason: closed.append((ctx.session_id, reason)),
        max_sessions=1,
    )
    h.open("s1")
    wait_for(lambda: entered == ["s1"])
    h.deliver(from_consumer("s1", 1, "session_close"))

    h.scheduler.advance(SESSION_OPEN_TIMEOUT_S * 1000)
    wait_for(lambda: h.client.ends("failed"))
    failed = h.client.ends("failed")[0]
    assert (failed["sessionId"], failed["reason"]) == ("s1", "provider_error")
    assert closed == []
    h.open("s2")
    h.ready()
    assert [m["sessionId"] for m in h.client.of_type("session_ready")] == ["s2"]

    opening.open()
    wait_for(lambda: closed == [("s1", "provider_error")])
    assert h.client.ends("closed") == []


def test_still_runs_on_session_close_when_a_notice_ends_a_session_whose_close_was_deferred(
    start,
) -> None:
    opening = Gate()
    entered = threading.Event()
    reasons: List[str] = []
    h = start(
        on_session_open=lambda _ctx: (entered.set(), opening.wait()),
        on_session_close=lambda _ctx, reason: reasons.append(reason),
    )
    h.open()
    assert entered.wait(2)
    h.deliver(from_consumer(SESSION, 1, "session_close"))
    h.backend_end("failed", "route_lost")
    opening.open()

    wait_for(lambda: reasons == ["route_lost"])
    quiesce()
    assert reasons == ["route_lost"]
    assert h.client.ends("closed") == []


def test_an_open_timeout_firing_as_on_session_open_returns_fails_nothing(start) -> None:
    opening = Gate()
    entered: List[str] = []

    def on_session_open(ctx):
        entered.append(ctx.session_id)
        opening.wait()

    h = start(on_session_open=on_session_open)
    h.open()
    wait_for(lambda: entered)
    open_timeout = h.scheduler.last()
    opening.open()
    h.ready()

    open_timeout.callback()
    quiesce()
    assert h.client.ends("failed") == []


def test_publishes_an_outcome_already_publishing_ahead_of_the_close(start) -> None:
    outcome_gate = Gate()
    h = start()

    def hold_outcome(message):
        if message["type"] == "exchange_outcome":
            outcome_gate.wait()

    h.client.before_publish = hold_outcome
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    outcome_gate.open()

    wait_for(lambda: h.client.ends("closed"))
    assert [(m["type"], m.get("state")) for m in (p.message for p in h.client.published)] == [
        ("session_ready", None),
        ("exchange_outcome", "completed"),
        ("session_end", "closed"),
    ]


def test_runs_no_handler_for_an_exchange_a_close_settled_before_its_worker_started(
    start, monkeypatch
) -> None:
    from blocks_network._session.provider_session import ProviderSession

    worker_started = Gate()
    workers: List[str] = []
    run_then_pump = ProviderSession._run_then_pump

    def held_worker(self, running, request_parts):
        workers.append(running.exchange_id)
        worker_started.wait()
        run_then_pump(self, running, request_parts)

    monkeypatch.setattr(ProviderSession, "_run_then_pump", held_worker)
    handled: List[str] = []
    h = start(lambda _ctx, exchange: handled.append(exchange.exchange_id))
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: workers == ["ex1"])
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    wait_for(lambda: h.client.ends("closed"))

    worker_started.open()
    quiesce()
    assert handled == []
    assert h.client.outcomes() == [("ex1", "canceled", None)]


def test_fails_a_closing_session_whose_canceled_outcome_cannot_be_published(start) -> None:
    h = start(_forever)

    def fail_outcomes(message):
        if message["type"] == "exchange_outcome":
            raise RuntimeError("publish 503")

    h.client.before_publish = fail_outcomes
    h.open(exchangeId="ex1", requestParts=[])
    h.ready()
    h.deliver(from_consumer(SESSION, 2, "session_close"))

    wait_for(lambda: h.client.ends("failed") or h.client.ends("closed"))
    assert h.client.ends("closed") == []
    assert h.client.ends("failed")[0]["reason"] == "provider_error"


def test_fails_a_closing_session_whose_in_flight_outcome_then_fails_to_publish(start) -> None:
    release = Gate()
    h = start()

    def hold_then_fail_outcome(message):
        if message["type"] == "exchange_outcome":
            release.wait()
            raise RuntimeError("publish 503")

    h.client.before_publish = hold_then_fail_outcome
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    release.open()

    wait_for(lambda: h.client.ends("failed") or h.client.ends("closed"))
    assert h.client.ends("closed") == []
    assert h.client.ends("failed")[0]["reason"] == "provider_error"


@pytest.mark.parametrize("seq", [0, -1, "1", None, 2**53])
def test_runs_no_exchange_whose_seq_is_not_a_sender_seq(start, seq) -> None:
    handled: List[str] = []
    h = start(lambda _ctx, exchange: handled.append(exchange.exchange_id) or {})
    h.open()
    h.ready()
    h.deliver(_exchange(seq, "bad"))
    h.deliver(_exchange(1, "good"))
    wait_for(lambda: len(h.client.outcomes()) == 1)
    quiesce()
    assert handled == ["good"]


def test_fails_a_close_when_an_outcome_failed_after_the_close_began(start, monkeypatch) -> None:
    from blocks_network._session.provider_session import ProviderSession

    close_started = Gate()
    closes: List[str] = []
    complete_close = ProviderSession._complete_close

    def held_close(self, reason):
        closes.append(reason)
        close_started.wait()
        complete_close(self, reason)

    monkeypatch.setattr(ProviderSession, "_complete_close", held_close)
    release = Gate()

    def hold_then_fail_outcome(message):
        if message["type"] == "exchange_outcome":
            release.wait()
            raise RuntimeError("publish 503")

    h = start()
    h.client.before_publish = hold_then_fail_outcome
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    wait_for(lambda: closes)
    release.open()
    quiesce()

    close_started.open()
    wait_for(lambda: h.client.ends("failed") or h.client.ends("closed"))
    assert h.client.ends("closed") == []
    assert h.client.ends("failed")[0]["reason"] == "provider_error"


def test_does_not_retry_a_publish_once_a_backend_notice_ends_the_session(start) -> None:
    release = Gate()
    reasons: List[str] = []
    h = start(on_session_close=lambda _ctx, reason: reasons.append(reason))

    def hold_then_fail_outcome(message):
        if message["type"] == "exchange_outcome":
            release.wait()
            raise RuntimeError("publish 503")

    h.client.before_publish = hold_then_fail_outcome
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
    h.backend_end("failed", "route_lost")
    wait_for(lambda: reasons == ["route_lost"])
    release.open()
    quiesce()

    attempts = [m for m in h.client.publish_attempts if m["type"] == "exchange_outcome"]
    assert len(attempts) == 1


class TestReportStatus:
    @staticmethod
    def _progress(h: Harness) -> List[str]:
        return [m["message"] for m in h.client.of_type("exchange_progress")]

    def test_publishes_the_first_status_at_once(self, start) -> None:
        hold = Gate()

        def on_exchange(_ctx, exchange):
            exchange.report_status("working")
            hold.wait()

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: self._progress(h) == ["working"])
        hold.open()

    def test_coalesces_statuses_within_a_second_to_the_latest(self, start) -> None:
        reported = Gate()
        hold = Gate()

        def on_exchange(_ctx, exchange):
            for message in ("one", "two", "three"):
                exchange.report_status(message)
            reported.open()
            hold.wait()

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        reported.wait()
        wait_for(lambda: self._progress(h) == ["one"])

        h.scheduler.advance(1_000)
        wait_for(lambda: self._progress(h) == ["one", "three"])
        hold.open()

    def test_publishes_a_pending_status_before_the_completed_outcome(self, start) -> None:
        def on_exchange(_ctx, exchange):
            exchange.report_status("one")
            exchange.report_status("two")
            return {}

        h = start(on_exchange)
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes())
        types = [p.message["type"] for p in h.client.published]
        assert types == [
            "session_ready",
            "exchange_progress",
            "exchange_progress",
            "exchange_outcome",
        ]
        assert self._progress(h) == ["one", "two"]
        assert h.client.outcomes() == [("ex1", "completed", None)]

    @pytest.mark.parametrize("ending", ["exchange_cancel", "session_close"])
    def test_drops_a_pending_status_when_the_exchange_is_canceled(self, start, ending) -> None:
        reported = Gate()
        closing = Gate()

        def on_exchange(_ctx, exchange):
            if exchange.exchange_id != "ex1":
                return {}
            exchange.report_status("one")
            exchange.report_status("two")
            reported.open()
            exchange.cancel_event.wait(5)

        h = start(on_exchange, on_session_close=lambda *_: closing.wait())
        h.open(exchangeId="ex1", requestParts=[])
        reported.wait()
        fields = {"exchangeId": "ex1"} if ending == "exchange_cancel" else {}
        h.deliver(from_consumer(SESSION, 2, ending, **fields))
        wait_for(lambda: h.client.outcomes())
        # While the session is still open, so a status left pending would publish.
        h.scheduler.advance(1_000)
        if ending == "exchange_cancel":
            h.deliver(_exchange(3, "ex2"))
            wait_for(lambda: len(h.client.outcomes()) == 2)
        else:
            closing.open()
            wait_for(lambda: h.client.ends("closed"))

        assert self._progress(h) == ["one"]
        assert h.client.outcomes()[0] == ("ex1", "canceled", None)

    def test_publishes_nothing_reported_after_the_exchange_settles(self, start) -> None:
        exchanges: List[Any] = []
        h = start(lambda _ctx, exchange: exchanges.append(exchange))
        h.open(exchangeId="ex1", requestParts=[])
        wait_for(lambda: h.client.outcomes())

        exchanges[0].report_status("late")
        h.scheduler.advance(1_000)
        # The outbox is FIFO, so a late status would publish before this outcome.
        h.deliver(_exchange(2, "ex2"))
        wait_for(lambda: len(h.client.outcomes()) == 2)
        assert self._progress(h) == []


def test_a_notice_during_a_close_reports_the_notice_reason(start, monkeypatch) -> None:
    from blocks_network._session.provider_session import ProviderSession

    reasons: List[str] = []
    notice_handled = Gate()
    close_done = threading.Event()
    after_local_end = ProviderSession._after_local_end
    complete_close = ProviderSession._complete_close

    def held_local_end(self, reason, state):
        notice_handled.wait()
        after_local_end(self, reason, state)

    def tracked_close(self, reason):
        complete_close(self, reason)
        close_done.set()

    monkeypatch.setattr(ProviderSession, "_after_local_end", held_local_end)
    monkeypatch.setattr(ProviderSession, "_complete_close", tracked_close)
    release = Gate()

    def hold_then_fail_outcome(message):
        if message["type"] == "exchange_outcome":
            release.wait()
            raise RuntimeError("publish 503")

    h = start(_forever, on_session_close=lambda _ctx, reason: reasons.append(reason))
    h.client.before_publish = hold_then_fail_outcome
    h.open(exchangeId="ex1", requestParts=[])
    h.ready()
    h.deliver(from_consumer(SESSION, 2, "session_close"))
    wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
    h.backend_end("failed", "route_lost")
    release.open()
    assert close_done.wait(3)
    notice_handled.open()

    wait_for(lambda: reasons)
    assert reasons == ["route_lost"]


def test_runs_no_on_session_open_for_a_session_a_notice_ended_first(start, monkeypatch) -> None:
    from blocks_network._session.provider_session import ProviderSession

    open_started = Gate()
    opens: List[str] = []
    real_open = ProviderSession._open

    def held_open(self):
        opens.append(self.session_id)
        open_started.wait()
        real_open(self)

    monkeypatch.setattr(ProviderSession, "_open", held_open)
    opened: List[str] = []
    h = start(on_session_open=lambda ctx: opened.append(ctx.session_id))
    h.open()
    wait_for(lambda: opens)
    h.backend_end("failed", "route_lost")
    quiesce()

    open_started.open()
    quiesce()
    assert opened == []
    assert h.client.published == []


def test_a_worker_that_raises_is_logged(caplog) -> None:
    raised = threading.Event()

    def fail() -> None:
        raised.set()
        raise RuntimeError("boom")

    with caplog.at_level("ERROR", logger="blocks_network._session.provider_session"):
        real_spawn_daemon(fail)
        assert raised.wait(3)
        wait_for(lambda: any("fail raised" in r.getMessage() for r in caplog.records))


def test_the_status_throttle_measures_time_on_the_runtime_clock(start) -> None:
    reported = Gate()
    waited = Gate()
    finish = Gate()

    def on_exchange(_ctx, exchange):
        exchange.report_status("one")
        reported.open()
        waited.wait()
        exchange.report_status("two")
        finish.wait()
        return {}

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])
    reported.wait()
    h.scheduler.advance(1_000)
    waited.open()
    # A second has passed on the runtime clock, so "two" goes out while the handler still runs.
    wait_for(
        lambda: [m["message"] for m in h.client.of_type("exchange_progress")] == ["one", "two"]
    )
    finish.open()


def test_a_timer_callback_that_raises_is_logged(caplog) -> None:
    from blocks_network._session.scheduler import ThreadingScheduler

    raised = threading.Event()

    def fail() -> None:
        raised.set()
        raise RuntimeError("boom")

    with caplog.at_level("ERROR", logger="blocks_network._session.scheduler"):
        ThreadingScheduler().call_later(0, fail)
        assert raised.wait(3)
        wait_for(lambda: any("timer" in r.getMessage() for r in caplog.records))




# -- instance sessions -------------------------------------------------------------------


def test_runs_each_session_on_its_own_client_as_the_instance_with_its_token_on_its_channel(
    start,
) -> None:
    h = start()
    h.open("s1")
    h.open("s2")
    h.ready(2)

    first, second = h.session_client("s1"), h.session_client("s2")
    assert first is not second
    assert (first.user_id, first.tokens, first.subscribed) == (INSTANCE_ID, ["token-s1"], ["sess.s1"])
    assert (second.tokens, second.subscribed) == (["token-s2"], ["sess.s2"])
    assert {p.channel for p in h.client.published} == {"sess.s1", "sess.s2"}


def test_releases_a_sessions_client_once_the_session_ends(start) -> None:
    h = start()
    h.open()
    h.ready()
    assert not h.session_client().closed

    h.deliver(from_consumer(SESSION, 1, "session_close"))

    wait_for(lambda: h.session_client().closed)
    assert h.runtime.open_session_count == 0


def test_opens_a_session_once_however_often_it_is_offered_and_not_again_after_it_ends(
    start,
) -> None:
    h = start()
    h.open()
    h.offer()
    h.ready()
    h.deliver(from_consumer(SESSION, 1, "session_close"))
    wait_for(lambda: h.client.ends("closed"))

    h.offer()
    quiesce()

    assert len(h._created) == 1
    assert len(h.client.of_type("session_ready")) == 1
    assert len(h.client.of_type("session_end")) == 1


def test_acts_only_on_the_creators_exchanges_and_close_and_only_the_backends_ending(
    start,
) -> None:
    handled: List[str] = []
    h = start(lambda _ctx, exchange: handled.append(exchange.exchange_id) or {})
    h.open()
    h.ready()
    for publisher in ("stranger", BACKEND_ID):
        h.deliver(_exchange(1, "intruder"), publisher)
        h.deliver(from_consumer(SESSION, 2, "session_close"), publisher)
    for publisher in ("stranger", CREATOR_ID):
        h.deliver(
            {"type": "session_end", "sessionId": SESSION, "state": "failed", "reason": "x"},
            publisher,
        )
    quiesce()
    assert handled == []
    assert h.client.of_type("session_end") == []

    h.deliver(_exchange(1, "ex1"))
    wait_for(lambda: handled == ["ex1"])


def test_acts_on_no_managed_wire_ending_from_the_backend_only_on_session_end(start) -> None:
    reasons: List[str] = []
    h = start(on_session_close=lambda _ctx, reason: reasons.append(reason))
    h.open()
    h.ready()
    h.deliver(from_consumer(SESSION, 0, "session_failed", error="route_lost"), BACKEND_ID)
    h.deliver(from_consumer(SESSION, 0, "session_closed", reason="idle_timeout"), BACKEND_ID)
    quiesce()
    assert reasons == []

    h.backend_end("failed", "route_lost")

    wait_for(lambda: reasons == ["route_lost"])


def test_ends_with_the_last_turns_outcome_as_the_sessions_result(start) -> None:
    h = start()
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes())

    h.deliver(from_consumer(SESSION, 2, "session_close"))

    wait_for(lambda: h.client.ends("closed"))
    [end] = h.client.ends("closed")
    assert (end["reason"], end["result"]) == ("consumer_closed", "completed")


def test_ends_without_a_result_when_no_turn_ran(start) -> None:
    h = start()
    h.open()
    h.ready()

    h.deliver(from_consumer(SESSION, 1, "session_close"))

    wait_for(lambda: h.client.ends("closed"))
    assert "result" not in h.client.ends("closed")[0]


def test_fails_a_session_whose_channel_does_not_subscribe_in_time_without_opening_it(
    start,
) -> None:
    opened: List[str] = []
    h = start(auto_connect=False, on_session_open=lambda ctx: opened.append(ctx.session_id))
    h.open()

    h.scheduler.advance(SESSION_CONNECT_TIMEOUT_S * 1000)

    wait_for(lambda: h.client.ends("failed"))
    assert h.client.ends("failed")[0]["reason"] == "provider_error"
    assert opened == []
    wait_for(lambda: h.session_client().closed)


def test_reports_the_open_session_count_as_sessions_open_and_end(start) -> None:
    h = start()
    counts: List[int] = []
    h.runtime.on_session_count_change(lambda: counts.append(h.runtime.open_session_count))
    h.open("s1")
    h.open("s2")
    h.ready(2)
    h.deliver(from_consumer("s1", 1, "session_close"))
    wait_for(lambda: counts == [1, 2, 1])


def test_closes_every_session_provider_closed_on_a_graceful_stop(start) -> None:
    h = start()
    h.open("s1")
    h.open("s2")
    h.ready(2)

    h.runtime.close_sessions()

    wait_for(lambda: h.runtime.open_session_count == 0 and len(h.client.ends("closed")) == 2)
    assert {m["reason"] for m in h.client.ends("closed")} == {"provider_closed"}


def test_refuses_an_offer_that_arrives_while_it_drains(start) -> None:
    h = start()
    h.runtime.close_sessions()

    h.open()

    wait_for(lambda: h.client.ends("failed"))
    assert h.client.ends("failed")[0]["reason"] == "provider_at_capacity"
    assert h.session_client().subscribed == []


def test_on_a_hard_stop_ends_its_sessions_locally_publishing_nothing_and_takes_no_new_ones(
    start,
) -> None:
    reasons: List[str] = []
    h = start(on_session_close=lambda _ctx, reason: reasons.append(reason))
    h.open()
    h.ready()

    h.runtime.stop()
    h.open("s2")

    wait_for(lambda: reasons == ["route_lost"])
    quiesce()
    assert [p.message["type"] for p in h.client.published] == ["session_ready"]
    assert "s2" not in h.clients


def test_reports_an_instance_ended_from_the_backend(start) -> None:
    h = start()

    h.runtime.receive({"type": "instance_ended"})

    assert h.instance_ended == 1


def test_retries_a_session_end_that_cannot_be_published_then_ends(start, monkeypatch) -> None:
    from blocks_network._session import provider_session

    monkeypatch.setattr(provider_session, "END_RETRY_MIN_S", 0.01)
    h = start()
    h.open()
    h.ready()
    failures = [3]

    def fail_ends(message):
        if message["type"] == "session_end" and failures[0] > 0:
            failures[0] -= 1
            raise RuntimeError("publish 503")

    h.client.before_publish = fail_ends

    h.deliver(from_consumer(SESSION, 1, "session_close"))

    wait_for(lambda: h.client.ends("closed"))
    assert failures == [0]
    wait_for(lambda: h.session_client().closed)


@pytest.mark.parametrize(
    "waiting_in, publish_waits_s, end_wait_s, tries_before",
    [
        ("a publish retry", (0.3,), 0.01, 1),
        ("the end retry", (0.01, 0.01, 0.01), 30.0, 4),
    ],
)
def test_stops_retrying_an_unsent_session_end_once_the_backend_ends_the_session(
    start, monkeypatch, waiting_in, publish_waits_s, end_wait_s, tries_before
) -> None:
    from blocks_network._session import provider_session

    monkeypatch.setattr(publish_retry, "PUBLISH_RETRY_S", publish_waits_s)
    monkeypatch.setattr(provider_session, "END_RETRY_MIN_S", end_wait_s)
    h = start()
    h.open()
    h.ready()

    def fail_ends(message):
        if message["type"] == "session_end":
            raise unavailable()

    h.client.before_publish = fail_ends
    h.deliver(from_consumer(SESSION, 1, "session_close"))
    def end_tries() -> int:
        return len([m for m in h.client.publish_attempts if m["type"] == "session_end"])

    wait_for(lambda: end_tries() == tries_before)

    h.backend_end("closed", "consumer_closed")

    wait_for(lambda: h.session_client().closed, timeout=2)
    # Past the wait the end was in: no try follows the backend's ending.
    time.sleep(0.5)
    assert end_tries() == tries_before


def test_honours_a_close_the_creator_published_before_the_channel_was_subscribed(start) -> None:
    opened: List[str] = []
    h = start(on_session_open=lambda ctx: opened.append(ctx.session_id))
    h.history = [(1, CREATOR_ID, from_consumer(SESSION, 1, "session_close"))]

    h.open()

    wait_for(lambda: h.session_client().closed)
    assert opened == []
    assert h.client.of_type("session_ready") == []


def test_ends_a_session_locally_when_its_token_is_refused_releasing_its_client(start) -> None:
    reasons: List[str] = []
    h = start(on_session_close=lambda _ctx, reason: reasons.append(reason))
    h.open()
    h.ready()

    h.session_client().status("access_denied")

    wait_for(lambda: reasons == ["session_access_revoked"])
    wait_for(lambda: h.session_client().closed)
    assert [p.message["type"] for p in h.client.published] == ["session_ready"]


# -- time limits -------------------------------------------------------------------------


def test_closes_a_session_idle_timeout_once_idle_past_its_limit_counting_from_its_last_turn(
    start,
) -> None:
    reasons: List[str] = []
    h = start(
        limits=SessionLimits(idle_s=60, exchange_s=3600),
        on_session_close=lambda _ctx, reason: reasons.append(reason),
    )
    h.open()
    h.ready()
    h.scheduler.advance(50_000)
    h.deliver(_exchange(1, "ex1"))
    wait_for(lambda: h.client.outcomes())
    quiesce()

    h.scheduler.advance(59_999)
    assert h.client.ends("closed") == []
    h.scheduler.advance(1)

    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["reason"] == "idle_timeout"
    assert reasons == ["idle_timeout"]


def test_closes_a_session_that_never_receives_an_exchange_once_its_idle_limit_passes(
    start,
) -> None:
    h = start(limits=SessionLimits(idle_s=60, exchange_s=3600))
    h.open()
    h.ready()
    quiesce()

    h.scheduler.advance(60_000)

    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["reason"] == "idle_timeout"


def test_fails_a_turn_past_its_limit_signals_its_handler_and_keeps_the_session_ready(
    start,
) -> None:
    running = threading.Event()
    signaled = threading.Event()
    release = Gate()

    def on_exchange(_ctx, exchange):
        if exchange.exchange_id == "ex1":
            running.set()
            exchange.cancel_event.wait(5)
            signaled.set()
            release.wait()
        return {}

    h = start(on_exchange, limits=SessionLimits(idle_s=3600, exchange_s=30))
    h.open(exchangeId="ex1", requestParts=[])
    assert running.wait(2)

    h.scheduler.advance(30_000)

    wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "exchange_timeout")])
    assert signaled.wait(2)
    h.deliver(_exchange(2, "ex2"))
    quiesce()
    # The next exchange starts only once the handler returns.
    assert len(h.client.outcomes()) == 1
    release.open()
    wait_for(lambda: len(h.client.outcomes()) == 2)
    assert h.client.of_type("session_end") == []


def test_publishes_a_timed_out_turns_outcome_before_the_next_turn_starts(start) -> None:
    running = threading.Event()

    def on_exchange(_ctx, exchange):
        if exchange.exchange_id == "ex1":
            running.set()
            exchange.cancel_event.wait(5)
        return {"artifacts": [{"data": exchange.exchange_id, "mimeType": "text/plain"}]}

    h = start(on_exchange, limits=SessionLimits(idle_s=3600, exchange_s=30))
    h.open(exchangeId="ex1", requestParts=[])
    h.deliver(_exchange(2, "ex2"))
    assert running.wait(2)

    h.scheduler.advance(30_000)

    wait_for(lambda: len(h.client.outcomes()) == 2)
    assert [(m["type"], m.get("exchangeId")) for m in (p.message for p in h.client.published)] == [
        ("session_ready", None),
        ("exchange_outcome", "ex1"),
        ("exchange_artifact", "ex2"),
        ("exchange_outcome", "ex2"),
    ]


# -- the card's declared inputs ------------------------------------------------------------


DECLARED = [("prompt", True), ("image", False)]


@pytest.mark.parametrize(
    "request_parts,reason",
    [
        pytest.param([{"text": "x"}], "PART_ID_MISSING", id="no-part-id"),
        pytest.param(
            [{"partId": "prompt", "text": "a"}, {"partId": "prompt", "text": "b"}],
            "PART_ID_DUPLICATE",
            id="repeated",
        ),
        pytest.param(
            [{"partId": "prompt", "text": "a"}, {"partId": "audio", "text": "b"}],
            "PART_ID_UNKNOWN",
            id="undeclared",
        ),
        pytest.param([{"partId": None}], "PART_ID_UNKNOWN", id="null-part-id"),
        pytest.param([{"partId": "image", "text": "a"}], "REQUIRED_INPUT_MISSING", id="no-required"),
        pytest.param([], "REQUIRED_INPUT_MISSING", id="no-parts"),
    ],
)
def test_refuses_an_exchange_that_misses_the_cards_inputs_without_the_handler_and_stays_ready(
    start, request_parts: List[Any], reason: str
) -> None:
    handled: List[str] = []
    h = start(lambda _ctx, exchange: handled.append(exchange.exchange_id) or {}, inputs=DECLARED)
    h.open(exchangeId="bad", requestParts=request_parts)

    wait_for(lambda: h.client.outcomes())
    [refused] = h.client.of_type("exchange_outcome")
    assert (refused["state"], refused["error"], refused["reason"]) == (
        "failed",
        "invalid_input",
        reason,
    )
    h.deliver(_exchange(2, "good", None) | {"requestParts": [{"partId": "prompt", "text": "ok"}]})
    wait_for(lambda: len(h.client.outcomes()) == 2)
    assert handled == ["good"]
    assert h.client.of_type("session_end") == []


@pytest.mark.parametrize(
    "inputs,request_parts",
    [
        pytest.param([("image", False)], [], id="every-input-optional"),
        pytest.param([], [{"text": "unlabeled"}], id="no-declared-inputs"),
    ],
)
def test_runs_an_exchange_the_cards_inputs_allow(start, inputs: Any, request_parts: Any) -> None:
    h = start(inputs=inputs)
    h.open(exchangeId="ex1", requestParts=request_parts)
    wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)])


def test_restarts_the_idle_clock_once_a_refused_turns_outcome_is_published(start) -> None:
    h = start(limits=SessionLimits(idle_s=60, exchange_s=3600), inputs=DECLARED)
    h.open()
    h.ready()
    quiesce()
    h.scheduler.advance(59_000)
    h.deliver(from_consumer(SESSION, 1, "exchange", exchangeId="bad", requestParts=[]))
    wait_for(lambda: h.client.outcomes())
    quiesce()

    h.scheduler.advance(59_999)
    assert h.client.ends("closed") == []
    h.scheduler.advance(1)

    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["reason"] == "idle_timeout"


def test_counts_a_closing_session_until_its_ending_is_published(start) -> None:
    slow_close = Gate()
    h = start(on_session_close=lambda *_: slow_close.wait())
    h.open()
    h.ready()

    h.runtime.close_sessions()
    quiesce()

    assert h.runtime.open_session_count == 1
    assert h.client.ends("closed") == []
    slow_close.open()
    wait_for(lambda: h.runtime.open_session_count == 0 and h.client.ends("closed"))



def test_holds_off_the_idle_limit_while_an_exchange_runs_past_it_then_restarts_it(start) -> None:
    running = threading.Event()
    release = Gate()

    def on_exchange(_ctx, _exchange):
        running.set()
        release.wait()
        return {}

    h = start(on_exchange, limits=SessionLimits(idle_s=60, exchange_s=3600))
    h.open()
    h.ready()
    quiesce()
    # The idle clock is running when the exchange arrives, 10 s before it would expire.
    h.scheduler.advance(50_000)
    h.deliver(from_consumer(SESSION, 1, "exchange", exchangeId="ex1", requestParts=[]))
    assert running.wait(2)

    h.scheduler.advance(120_000)
    quiesce()
    assert h.client.ends("closed") == []

    release.open()
    wait_for(lambda: h.client.outcomes())
    quiesce()
    h.scheduler.advance(59_999)
    assert h.client.ends("closed") == []
    h.scheduler.advance(1)
    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["reason"] == "idle_timeout"


def _raise(*_: Any) -> Dict[str, Any]:
    raise RuntimeError("boom")


@pytest.mark.parametrize(
    "turns,result",
    [
        pytest.param([_empty], "completed", id="completed"),
        pytest.param([_raise], "failed", id="failed"),
        pytest.param([_empty, _raise], "failed", id="last-of-two"),
        pytest.param([_raise, _empty], "completed", id="last-recovers"),
    ],
)
def test_ends_with_the_outcome_of_the_last_turn_as_its_result(start, turns, result) -> None:
    handlers = {f"ex{i}": turn for i, turn in enumerate(turns, start=1)}
    h = start(lambda ctx, exchange: handlers[exchange.exchange_id](ctx, exchange))
    h.open()
    h.ready()
    for i in range(1, len(turns) + 1):
        h.deliver(_exchange(i, f"ex{i}"))
        wait_for(lambda i=i: len(h.client.outcomes()) == i)

    h.deliver(from_consumer(SESSION, len(turns) + 1, "session_close"))

    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["result"] == result


def test_ends_with_canceled_as_its_result_when_a_close_cancels_the_turn(start) -> None:
    h = start(_forever)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.of_type("session_ready"))

    h.deliver(from_consumer(SESSION, 2, "session_close"))

    wait_for(lambda: h.client.ends("closed"))
    assert h.client.ends("closed")[0]["result"] == "canceled"


def test_fails_a_turn_that_asks_for_a_connection_without_an_agent_credential(start) -> None:
    raised: List[BaseException] = []

    def on_exchange(ctx, _exchange):
        try:
            ctx.connections.get_token("github")
        except RuntimeError as err:
            raised.append(err)
            raise

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])

    wait_for(lambda: h.client.outcomes() == [("ex1", "failed", "handler_error")])
    assert "require authentication" in str(raised[0])



def test_exposes_the_offers_delegation_and_parents_exchange_sessions_to_the_running_exchange(
    start,
) -> None:
    from blocks_network import ExchangeSessions, SessionDelegation

    parents: List[tuple] = []
    seen: Dict[str, Any] = {}

    def sessions_for(session_id: str, exchange_id: str) -> ExchangeSessions:
        parents.append((session_id, exchange_id))
        return ExchangeSessions(lambda *a, **k: "opened", lambda *a, **k: "called")

    def on_exchange(ctx, exchange):
        seen["delegation"] = ctx.delegation
        seen["call"] = exchange.sessions.call("other_agent", "hi")
        return {}

    h = start(on_exchange, sessions_for=sessions_for)
    delegation = {
        "parentSessionId": "root-s",
        "parentExchangeId": "root-ex",
        "rootSessionId": "root-s",
        "subjectUserId": "user-1",
        "depth": 1,
    }
    h.offer(SESSION, delegation=delegation)
    h.deliver(from_consumer(SESSION, 1, "exchange", exchangeId="ex1", requestParts=[]))

    wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)])
    assert seen["delegation"] == SessionDelegation("root-s", "root-ex", "root-s", "user-1", 1)
    assert seen["call"] == "called"
    assert parents == [(SESSION, "ex1")]


@pytest.mark.parametrize(
    "delegation",
    [None, "x", {"parentSessionId": "p", "depth": 1}, {"parentSessionId": "p", "parentExchangeId": "e", "rootSessionId": "r", "subjectUserId": "u", "depth": 0}],
)
def test_serves_a_session_with_a_malformed_delegation_as_one_with_none(start, delegation) -> None:
    seen: List[Any] = []
    h = start(on_session_open=lambda ctx: seen.append(ctx.delegation))
    h.offer(SESSION, **({"delegation": delegation} if delegation is not None else {}))
    h.ready()
    assert seen == [None]


def test_refuses_an_open_from_an_exchange_on_an_instance_without_a_credential(start) -> None:
    raised: List[BaseException] = []

    def on_exchange(_ctx, exchange):
        try:
            exchange.sessions.open_session("other_agent")
        except RuntimeError as err:
            raised.append(err)
        return {}

    h = start(on_exchange)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes())
    assert "api_key" in str(raised[0])



def test_uploads_an_artifact_over_the_inline_limit_and_publishes_its_reference(
    start, monkeypatch
) -> None:
    from blocks_network._session import provider_session

    uploads: List[Dict[str, Any]] = []
    file_ref = {"kind": "file", "channel": "sess.s1", "fileId": "f1", "fileName": "out.bin"}

    def flow(base_url, data, **kwargs):
        uploads.append({"base_url": base_url, "size": len(data), **kwargs})
        return {"uploadId": "up-1", "artifactRef": file_ref}

    monkeypatch.setattr(provider_session, "presigned_upload_flow", flow)
    big = b"\x01" * (ARTIFACT_INLINE_LIMIT_BYTES + 1)
    agent_auth = object()
    h = start(
        lambda *_: {"artifacts": [{"data": big, "fileName": "out.bin", "outputId": "result"}]},
        upload=("https://api.test", agent_auth),
    )
    h.open(exchangeId="ex1", requestParts=[])

    wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)])
    [artifact] = h.client.of_type("exchange_artifact")
    assert (artifact["artifactRef"], artifact["outputId"]) == (file_ref, "result")
    assert uploads == [
        {
            "base_url": "https://api.test",
            "size": len(big),
            "role": "session-output",
            "file_name": "out.bin",
            "mime_type": "application/octet-stream",
            "output_id": "result",
            "agent_auth": agent_auth,
            "session_id": SESSION,
            "exchange_id": "ex1",
        }
    ]


def _session_streams(monkeypatch) -> Any:
    from blocks_network._session import provider_streams
    from blocks_network._session.provider_streams import ProviderStreams

    from tests.test_session_provider_streams import CARD, FakeApi, FakeStreamClient

    clients: List[FakeStreamClient] = []

    def create(**options: Any) -> FakeStreamClient:
        clients.append(FakeStreamClient(**options))
        return clients[-1]

    monkeypatch.setattr(provider_streams, "StreamClient", create)
    streams = ProviderStreams(
        api=FakeApi(),
        instance_id=INSTANCE_ID,
        agent_name="echo_agent",
        card=CARD,
        keys=lambda: ("pub", "sub"),
        scheduler=FakeScheduler(),
        subscribe_grace_s=0,
        end_call_delay_s=0,
    )
    return streams, clients


def test_announces_an_exchanges_stream_ending_on_the_session_channel_after_its_outcome(
    start, monkeypatch
) -> None:
    streams, _ = _session_streams(monkeypatch)
    opened: List[Any] = []
    h = start(
        lambda _ctx, exchange: opened.append(exchange.create_stream("report")) or {},
        streams=streams,
    )
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: h.client.outcomes() == [("ex1", "completed", None)])

    opened[0].end()

    assert [(p.message["type"], p.message["seq"]) for p in h.client.published] == [
        ("session_ready", 1),
        ("exchange_outcome", 2),
        ("stream_ended", 3),
    ]
    assert h.client.of_type("stream_ended")[0]["streamId"] == opened[0].stream_id


def test_ends_a_sessions_streams_with_it_and_announces_nothing_for_them(start, monkeypatch) -> None:
    streams, clients = _session_streams(monkeypatch)
    opened: List[Any] = []
    h = start(
        lambda _ctx, exchange: opened.append(exchange.create_stream("report")) or {},
        streams=streams,
    )
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: len(h.client.outcomes()) == 1)

    h.backend_end("closed", "consumer_closed")
    wait_for(lambda: clients[0].ended)
    opened[0].end()

    quiesce()
    assert h.client.of_type("stream_ended") == []


def test_refuses_a_stream_from_an_exchange_that_already_settled(start, monkeypatch) -> None:
    streams, clients = _session_streams(monkeypatch)
    contexts: List[Any] = []
    h = start(lambda _ctx, exchange: contexts.append(exchange) or {}, streams=streams)
    h.open(exchangeId="ex1", requestParts=[])
    wait_for(lambda: len(h.client.outcomes()) == 1)

    with pytest.raises(RuntimeError, match="already settled"):
        contexts[0].create_stream("report")
    assert clients == []


# -- replay after a reconnect ------------------------------------------------------------

GAP_MS = GAP_RECOVERY_DELAY_S * 1000


def _stored(seq: int, message_type: str, **fields: Any) -> tuple:
    return (1_000 + seq, CREATOR_ID, from_consumer(SESSION, seq, message_type, **fields))


def _stored_exchange(seq: int, exchange_id: str) -> tuple:
    return (1_000 + seq, CREATOR_ID, _exchange(seq, exchange_id))


def _stored_backend_end(timetoken: int, state: str, reason: str) -> tuple:
    end = {"type": "session_end", "sessionId": SESSION, "state": state, "reason": reason, "ts": 1}
    return (timetoken, BACKEND_ID, end)


def _publish_creator(h: Harness, entry: tuple, live: bool) -> None:
    """Stored in History, as every publish is; ``live`` also delivers it to the subscription."""
    client = h.session_client()
    client.history.append(entry)
    if live:
        client.deliver(CHANNEL, entry[1], entry[2], entry[0])


def _reconnect(h: Harness) -> None:
    h.session_client().status("reconnected")


def _advance(h: Harness, ms: float) -> None:
    h.scheduler.advance(ms)
    quiesce()


def _read_began(h: Harness, reads: int) -> None:
    wait_for(lambda: len(h.session_client().history_ends) >= reads)


class TestReplayAfterAReconnect:
    @staticmethod
    def ready_session(start, on_exchange=_empty, **kwargs: Any) -> Harness:
        h = start(on_exchange, **kwargs)
        h.open()
        h.ready()
        quiesce()
        return h

    @staticmethod
    def recording(ran: List[str]) -> Callable[..., Dict[str, Any]]:
        def on_exchange(_ctx, exchange):
            ran.append(exchange.exchange_id)
            return {}

        return on_exchange

    def test_runs_an_exchange_published_while_the_subscription_was_down_once_across_reconnects(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        h.session_client().history = [_stored_exchange(1, "ex1")]
        h.session_client().history_failures = 1

        _reconnect(h)
        quiesce()
        assert ran == []
        _advance(h, HISTORY_RETRY_S[0] * 1000)
        _reconnect(h)
        quiesce()

        assert ran == ["ex1"]
        assert h.client.outcomes() == [("ex1", "completed", None)]

    def test_keeps_a_live_cancel_held_behind_its_missed_exchange_when_a_read_fails(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        h.session_client().history = [_stored_exchange(1, "ex1")]
        h.session_client().history_failures = 1

        _reconnect(h)
        h.deliver(from_consumer(SESSION, 2, "exchange_cancel", exchangeId="ex1"))
        quiesce()
        assert h.client.outcomes() == []
        _advance(h, HISTORY_RETRY_S[0] * 1000)

        assert ran == []
        assert h.client.outcomes() == [("ex1", "canceled", None)]

    def test_fills_a_live_gap_from_history_after_the_reorder_window_in_seq_order(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        h.session_client().history = [_stored_exchange(1, "ex1")]

        h.deliver(_exchange(2, "ex2"))
        _advance(h, GAP_MS - 1)
        assert ran == []
        _advance(h, 1)

        assert ran == ["ex1", "ex2"]

    def test_gives_up_after_its_last_retry_and_applies_what_it_held(self, start) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        h.session_client().history_error = RuntimeError("History unavailable")

        h.deliver(_exchange(2, "ex2"))
        _advance(h, GAP_MS)
        for wait_s in HISTORY_RETRY_S[:-1]:
            _advance(h, wait_s * 1000)
        _advance(h, HISTORY_RETRY_S[-1] * 1000 - 1)
        assert ran == []
        _advance(h, 1)

        assert ran == ["ex2"]
        assert len(h.session_client().history_ends) == 1 + 1 + len(HISTORY_RETRY_S)

    @pytest.mark.parametrize(
        ("entry", "reason", "ends_published"),
        [
            (_stored(1, "session_close"), "consumer_closed", 1),
            (_stored_backend_end(1_001, "closed", "max_lifetime"), "max_lifetime", 0),
        ],
        ids=["the creators session_close", "the backends session_end"],
    )
    def test_ends_the_session_on_an_ending_published_while_it_was_down(
        self, start, entry, reason, ends_published
    ) -> None:
        reasons: List[str] = []
        h = self.ready_session(
            start, on_session_close=lambda _ctx, why: reasons.append(why)
        )
        h.session_client().history = [entry]

        _reconnect(h)
        quiesce()

        assert reasons == [reason]
        assert len(h.client.of_type("session_end")) == ends_published

    def test_cancels_the_running_exchange_at_once_when_ctx_close_is_called_during_a_read(
        self, start
    ) -> None:
        contexts: List[Any] = []

        def on_exchange(ctx, exchange):
            contexts.append(ctx)
            exchange.cancel_event.wait(5)
            return {}

        h = self.ready_session(start, on_exchange)
        h.deliver(_exchange(1, "ex1"))
        wait_for(lambda: contexts)
        read = h.session_client().hold_next_read()
        _reconnect(h)
        _read_began(h, 2)

        contexts[0].close()

        assert h.client.outcomes() == [("ex1", "canceled", None)]
        assert [m["reason"] for m in h.client.ends("closed")] == ["provider_closed"]
        read.open()

    def test_publishes_no_session_ready_when_on_session_open_closes_during_a_read(
        self, start
    ) -> None:
        opening = Gate()
        h = start(on_session_open=lambda ctx: (opening.wait(), ctx.close()))
        h.open()
        _read_began(h, 1)
        quiesce()
        read = h.session_client().hold_next_read()
        _reconnect(h)
        _read_began(h, 2)

        opening.open()
        quiesce()

        assert h.client.of_type("session_ready") == []
        assert [m["reason"] for m in h.client.ends("closed")] == ["provider_closed"]
        read.open()

    def test_retries_from_where_the_read_began_so_a_live_message_does_not_skip_a_missed_ending(
        self, start
    ) -> None:
        reasons: List[str] = []
        h = self.ready_session(start, on_session_close=lambda _ctx, why: reasons.append(why))
        _publish_creator(h, _stored_exchange(1, "ex1"), live=True)
        quiesce()
        h.session_client().history.append(_stored_backend_end(1_002, "closed", "max_lifetime"))
        h.session_client().history_failures = 1

        _reconnect(h)
        quiesce()
        _publish_creator(h, (1_003, CREATOR_ID, _exchange(2, "ex2")), live=True)
        _advance(h, HISTORY_RETRY_S[0] * 1000)

        assert h.session_client().history_ends[-2:] == [1_001, 1_001]
        assert reasons == ["max_lifetime"]

    def test_a_read_queued_behind_another_reads_back_to_where_it_was_asked_for(
        self, start
    ) -> None:
        reasons: List[str] = []
        h = self.ready_session(start, on_session_close=lambda _ctx, why: reasons.append(why))
        client = h.session_client()
        _publish_creator(h, _stored_exchange(1, "ex1"), live=True)
        quiesce()
        first, second = client.hold_next_read(), client.hold_next_read()
        _reconnect(h)
        _read_began(h, 2)
        _reconnect(h)
        _publish_creator(h, (1_003, CREATOR_ID, _exchange(2, "ex2")), live=True)
        first.open()
        _read_began(h, 3)
        quiesce()
        # Absent from the first read's page, below the live message the second read waited behind.
        client.history.insert(1, _stored_backend_end(1_002, "closed", "max_lifetime"))
        second.open()
        quiesce()

        assert client.history_ends[-2:] == [1_001, 1_001]
        assert reasons == ["max_lifetime"]

    def test_settles_an_exchange_canceled_in_the_same_read_without_running_its_handler(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        _publish_creator(h, _stored_exchange(1, "ex1"), live=False)
        _publish_creator(h, _stored(2, "exchange_cancel", exchangeId="ex1"), live=False)

        _reconnect(h)
        quiesce()

        assert ran == []
        assert h.client.outcomes() == [("ex1", "canceled", None)]

    def test_holds_what_a_conforming_creator_sends_during_a_long_gap_then_recovers_it(
        self, start
    ) -> None:
        turns = {f"ex{n}": Gate() for n in range(1, 5)}
        ran: List[str] = []

        def on_exchange(_ctx, exchange):
            ran.append(exchange.exchange_id)
            turns[exchange.exchange_id].wait()
            return {}

        h = self.ready_session(
            start, on_exchange, limits=SessionLimits(idle_s=600, exchange_s=SESSION_LIFETIME_S)
        )
        for seq in range(1, 5):
            _publish_creator(h, _stored_exchange(seq, f"ex{seq}"), live=True)
        quiesce()
        _publish_creator(h, _stored_exchange(5, "ex5"), live=False)
        read = h.session_client().hold_next_read()

        for seq in range(6, 10):
            cancel = _stored(seq, "exchange_cancel", exchangeId=f"ex{seq - 5}")
            _publish_creator(h, cancel, live=True)
        for turn in turns.values():
            turn.open()
        quiesce()
        later = list(range(10, 10 + MAX_PENDING_EXCHANGES - 1))
        for seq in later:
            _publish_creator(h, _stored_exchange(seq, f"ex{seq}"), live=True)
        # Every exchange it has not seen settle may be canceled: the missed one and the held ones.
        canceled = ["ex5"] + [f"ex{n}" for n in later]
        for seq, exchange_id in enumerate(canceled, start=10 + len(later)):
            _publish_creator(h, _stored(seq, "exchange_cancel", exchangeId=exchange_id), live=True)
        _advance(h, GAP_MS)
        assert h.client.ends("failed") == []
        read.open()
        quiesce()

        assert h.client.ends("failed") == []
        assert ran == ["ex1", "ex2", "ex3", "ex4"]
        assert h.client.outcomes()[4:] == [(eid, "canceled", None) for eid in canceled]

    @pytest.mark.parametrize(
        ("limit", "message"),
        [
            (MAX_PENDING_EXCHANGES, lambda seq: _exchange(seq, f"ex{seq}")),
            (
                MAX_HELD_CREATOR_MESSAGES,
                lambda seq: from_consumer(
                    SESSION, seq, "exchange_cancel", exchangeId=f"unknown-{seq}"
                ),
            ),
        ],
        ids=["more held exchanges than a creator may have pending", "more held messages than the backstop"],
    )
    def test_fails_the_session_provider_error_skipping_nothing(self, start, limit, message) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        h.session_client().history_error = RuntimeError("History unavailable")

        for seq in range(2, 2 + limit):
            h.deliver(message(seq))
        quiesce()
        assert h.client.ends("failed") == []
        h.deliver(message(2 + limit))
        quiesce()

        assert [m["reason"] for m in h.client.ends("failed")] == ["provider_error"]
        assert ran == []

    @pytest.mark.parametrize("delivered", [True, False], ids=["publishes", "fails to publish"])
    def test_starts_the_next_replayed_exchange_only_after_a_canceled_ones_outcome(
        self, start, delivered
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        canceled_publish = Gate()

        def hold_canceled(message):
            if message["type"] == "exchange_outcome" and message["state"] == "canceled":
                canceled_publish.wait()
                if not delivered:
                    raise RuntimeError("publish failed")

        h.client.before_publish = hold_canceled
        _publish_creator(h, _stored_exchange(1, "exA"), live=False)
        _publish_creator(h, _stored(2, "exchange_cancel", exchangeId="exA"), live=False)
        _publish_creator(h, _stored_exchange(3, "exB"), live=False)

        _reconnect(h)
        wait_for(lambda: any(m["type"] == "exchange_outcome" for m in h.client.publish_attempts))
        # Threads wait on the held publish, so nothing can quiesce: allow exB a moment to start.
        with pytest.raises(AssertionError):
            wait_for(lambda: ran, timeout=0.2)
        canceled_publish.open()
        quiesce()

        assert ran == (["exB"] if delivered else [])

    def test_replays_from_the_last_message_applied_in_order_not_from_one_held_above_a_gap(
        self, start
    ) -> None:
        h = self.ready_session(start)
        before = len(h.session_client().history_ends)
        _publish_creator(h, _stored_exchange(1, "ex1"), live=True)
        _publish_creator(h, _stored_exchange(2, "ex2"), live=False)
        _publish_creator(h, _stored_exchange(3, "ex3"), live=True)

        _reconnect(h)
        quiesce()
        _reconnect(h)
        quiesce()

        assert h.session_client().history_ends[before:] == [1_001, 1_003]
        assert [eid for eid, _, _ in h.client.outcomes()] == ["ex1", "ex2", "ex3"]

    def test_releases_a_gap_the_read_shows_missing_while_one_opened_during_it_keeps_its_window(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        _publish_creator(h, _stored_exchange(2, "ex2"), live=True)
        read = h.session_client().hold_next_read()

        _reconnect(h)
        _read_began(h, 2)
        # Published after the read's History snapshot, so the read cannot show seq 3 missing.
        h.deliver(_exchange(4, "ex4"))
        read.open()
        quiesce()
        assert ran == ["ex2"]
        _publish_creator(h, _stored_exchange(3, "ex3"), live=True)
        quiesce()

        assert ran == ["ex2", "ex3", "ex4"]

    def test_skips_a_gap_below_a_message_held_during_the_read_that_the_read_also_returned(
        self, start
    ) -> None:
        ran: List[str] = []
        h = self.ready_session(start, self.recording(ran))
        read = h.session_client().hold_next_read()

        _reconnect(h)
        _read_began(h, 2)
        _publish_creator(h, _stored_exchange(3, "ex3"), live=True)
        read.open()
        quiesce()

        assert ran == ["ex3"]

    def test_opens_after_a_failed_first_read_and_applies_what_the_retry_finds(self, start) -> None:
        reasons: List[str] = []
        h = start(on_session_close=lambda _ctx, why: reasons.append(why))
        h.history = [_stored(1, "session_close")]
        h.history_failures = 1

        h.open()
        h.ready()
        quiesce()
        assert reasons == []
        _advance(h, HISTORY_RETRY_S[0] * 1000)

        assert reasons == ["consumer_closed"]

    def test_runs_reads_one_at_a_time_each_from_the_cursor_as_it_was_asked_for(
        self, start
    ) -> None:
        h = self.ready_session(start)
        before = len(h.session_client().history_ends)
        _publish_creator(h, _stored_exchange(1, "ex1"), live=False)
        read = h.session_client().hold_next_read()

        _reconnect(h)
        _reconnect(h)
        h.deliver(_exchange(3, "ex3"))
        _advance(h, GAP_MS)
        assert len(h.session_client().history_ends) - before == 1
        read.open()
        quiesce()

        assert h.session_client().history_ends[before:] == [None, None, None]

    def test_keeps_the_idle_clock_from_expiring_while_a_held_message_waits_on_history(
        self, start
    ) -> None:
        idle_ms = 10_000
        reasons: List[str] = []
        h = self.ready_session(
            start,
            limits=SessionLimits(idle_s=idle_ms / 1000, exchange_s=SESSION_LIFETIME_S),
            on_session_close=lambda _ctx, why: reasons.append(why),
        )
        _advance(h, idle_ms - 500)
        _publish_creator(h, _stored_exchange(1, "ex1"), live=False)
        read = h.session_client().hold_next_read()

        h.deliver(_exchange(2, "ex2"))
        _advance(h, 5_000)
        assert reasons == []
        read.open()
        quiesce()
        assert [eid for eid, _, _ in h.client.outcomes()] == ["ex1", "ex2"]
        _advance(h, idle_ms - 1)
        assert reasons == []
        _advance(h, 1)

        assert reasons == ["idle_timeout"]

    def test_gives_a_turn_that_settles_during_a_read_the_full_idle_limit_once_the_read_ends(
        self, start
    ) -> None:
        idle_ms = 10_000
        turn = Gate()
        reasons: List[str] = []
        h = self.ready_session(
            start,
            lambda _ctx, _exchange: turn.wait() or {},
            limits=SessionLimits(idle_s=idle_ms / 1000, exchange_s=SESSION_LIFETIME_S),
            on_session_close=lambda _ctx, why: reasons.append(why),
        )
        h.deliver(_exchange(1, "ex1"))
        quiesce()
        read = h.session_client().hold_next_read()
        _reconnect(h)
        _read_began(h, 2)

        turn.open()
        quiesce()
        _advance(h, 9_000)
        read.open()
        quiesce()
        _advance(h, idle_ms - 1)
        assert reasons == []
        _advance(h, 1)

        assert reasons == ["idle_timeout"]

    def test_pauses_the_idle_clock_during_a_read_and_resumes_it_with_the_time_it_had_left(
        self, start
    ) -> None:
        idle_ms = 10_000
        h = self.ready_session(
            start, limits=SessionLimits(idle_s=idle_ms / 1000, exchange_s=SESSION_LIFETIME_S)
        )
        _advance(h, 6_000)
        read = h.session_client().hold_next_read()

        _reconnect(h)
        _read_began(h, 2)
        _advance(h, 9_000)
        assert h.client.ends("closed") == []
        read.open()
        quiesce()
        _advance(h, 4_000 - 1)
        assert h.client.ends("closed") == []
        _advance(h, 1)

        assert [m["reason"] for m in h.client.ends("closed")] == ["idle_timeout"]
