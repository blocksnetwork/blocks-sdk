"""The consumer's readers of session streams (SDK contract §8b.14). Mirrors the Node SDK's
session-native-streams tests; the stream client underneath is faked."""

from __future__ import annotations

import queue
import threading
import time
from types import SimpleNamespace
from typing import Any, Callable, List, Optional

import pytest

from blocks_network._session import native_streams
from blocks_network._session.errors import SessionError, SessionNotFoundError
from blocks_network._session.futures import spawn
from blocks_network._session.native_streams import (
    DRAIN_S,
    NativeStreamCredentials,
    NativeStreams,
    NativeStreamsHost,
    NativeStreamStarted,
    SessionStreamReader,
)

from tests.session_provider_fakes import FakeScheduler, Gate, wait_for

STARTED = NativeStreamStarted(
    exchange_id="x1", stream_id="quotes-abc", format="events", affinity="shared"
)
_DONE = object()


def started(**fields: Any) -> NativeStreamStarted:
    return NativeStreamStarted(**{**STARTED.__dict__, **fields})


class FakeReaderClient:
    def __init__(self, **options: Any) -> None:
        self.options = options
        self.tokens = [options["token"]]
        self.ended = False
        self._queue: "queue.Queue[Any]" = queue.Queue()
        self._error_cbs: List[Callable[[Any], None]] = []

    def push(self, event: Any) -> None:
        # As the real client: nothing arrives once it has ended and unsubscribed.
        if not self.ended:
            self._queue.put(event)

    def finish(self) -> None:
        """Its stream_end marker: iteration ends, and the client is still subscribed."""
        self._queue.put(_DONE)

    def fail_fatally(self) -> None:
        # As the real client: the error callbacks run, then it ends itself.
        for callback in self._error_cbs:
            callback(SimpleNamespace(fatal=True))
        self.end()

    def set_token(self, token: str) -> None:
        self.tokens.append(token)

    def on_error(self, callback: Callable[[Any], None]) -> None:
        self._error_cbs.append(callback)

    def end(self) -> None:
        self.ended = True
        self._queue.put(_DONE)

    def events(self) -> Any:
        while True:
            item = self._queue.get(timeout=5)
            if item is _DONE:
                self._queue.put(_DONE)
                return
            yield item


@pytest.fixture(autouse=True)
def no_reader_left(monkeypatch: pytest.MonkeyPatch) -> Any:
    """Readers start on their own threads; none may outlive the fake stream client."""
    yield
    wait_for(
        lambda: not any(t.name.startswith("blocks-session-stream") for t in threading.enumerate())
    )


def credentials(stream_id: str, token: str = "tok", ttl_minutes: float = 60) -> NativeStreamCredentials:
    return NativeStreamCredentials(stream_id, f"stream.agent.{stream_id}", token, ttl_minutes)


class Harness:
    def __init__(
        self,
        monkeypatch: pytest.MonkeyPatch,
        fetch_token: Optional[Callable[[str], NativeStreamCredentials]] = None,
    ) -> None:
        self.clients: List[FakeReaderClient] = []
        self.fetches: List[str] = []

        def create(**options: Any) -> FakeReaderClient:
            self.clients.append(FakeReaderClient(**options))
            return self.clients[-1]

        def fetch(stream_id: str) -> NativeStreamCredentials:
            self.fetches.append(stream_id)
            return (fetch_token or credentials)(stream_id)

        monkeypatch.setattr(native_streams, "StreamClient", create)
        self.scheduler = FakeScheduler()
        self.streams = NativeStreams(
            NativeStreamsHost(
                session_id="s-1",
                consumer_transport_uuid="con-1",
                keys=("sub", "pub"),
                fetch_token=fetch,
                scheduler=self.scheduler,
            )
        )

    def readers(self, exchange_id: str) -> List[SessionStreamReader]:
        got: List[SessionStreamReader] = []
        self.streams.on_stream(exchange_id, got.append)
        return got

    def end_and_drain(self, exchange_id: str, stream_id: str) -> None:
        """``stream_ended``, then the drain wait."""
        pending = self.scheduler.pending()
        self.streams.ended(exchange_id, stream_id)
        wait_for(lambda: self.scheduler.pending() > pending)
        self.scheduler.advance(DRAIN_S * 1000)


def settle_stops() -> None:
    """A stop a timer fired runs on its own thread; let it finish before the next arrival."""
    wait_for(
        lambda: not any(t.name == "blocks-session-stream-stop" for t in threading.enumerate())
    )


def collect(reader: SessionStreamReader) -> List[Any]:
    return spawn(lambda: list(reader.events())).result(timeout=3)


def failure_of(reader: SessionStreamReader) -> BaseException:
    with pytest.raises(SessionError) as raised:
        collect(reader)
    return raised.value


class TestNativeSessionStreams:
    def test_hand_each_exchange_its_own_reader_of_a_shared_stream_another_already_started(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        first, second = h.readers("x1"), h.readers("x2")

        h.streams.started(STARTED)
        h.streams.started(started(exchange_id="x2"))

        wait_for(lambda: (len(first), len(second)) == (1, 1))
        assert first[0] is not second[0]

    def test_open_the_stream_with_its_own_token_bound_to_the_consumer(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        h.streams.started(STARTED)
        wait_for(lambda: len(h.clients) == 1)

        options = h.clients[0].options
        assert h.fetches == ["quotes-abc"]
        assert {k: options[k] for k in ("token", "channel", "direction", "user_id", "subscribe_key")} == {
            "token": "tok",
            "channel": "stream.agent.quotes-abc",
            "direction": "inbound",
            "user_id": "con-1",
            "subscribe_key": "sub",
        }

    def test_deliver_a_stream_whose_end_arrives_before_its_first_token_rather_than_end_it_empty(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        gate = Gate()

        def fetch(stream_id: str) -> NativeStreamCredentials:
            gate.wait()
            return credentials(stream_id)

        h = Harness(monkeypatch, fetch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        h.streams.ended("x1", "quotes-abc")
        time.sleep(0.05)
        assert h.scheduler.pending() == 0

        gate.open()
        wait_for(lambda: len(h.clients) == 1)
        h.clients[0].push({"i": 1})
        wait_for(lambda: h.scheduler.pending() == 2)
        h.scheduler.advance(DRAIN_S * 1000)

        assert collect(reader) == [{"i": 1}]

    def test_raise_not_end_clean_when_the_stream_client_loses_its_access(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.clients) == 1)

        h.clients[0].fail_fatally()

        assert failure_of(reader).code == "stream_access_lost"

    def test_raise_the_reason_a_stream_failed_with(self, monkeypatch: pytest.MonkeyPatch) -> None:
        h = Harness(monkeypatch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.clients) == 1)

        h.streams.failed("x1", "quotes-abc", "producer_lost")

        assert failure_of(reader).code == "producer_lost"
        assert h.clients[0].ended is True

    def test_stop_every_reader_with_the_session_and_start_none_after_it(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        h.streams.started(STARTED)
        wait_for(lambda: len(h.clients) == 1)

        h.streams.session_ended()
        h.streams.started(started(exchange_id="x2"))

        wait_for(lambda: h.clients[0].ended)
        assert h.readers("x2") == []

    def test_still_hand_a_finished_stream_and_its_buffered_output_to_a_late_on_stream(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        h.streams.started(STARTED)
        wait_for(lambda: len(h.clients) == 1)
        h.clients[0].push({"i": 1})
        h.end_and_drain("x1", "quotes-abc")
        wait_for(lambda: h.clients[0].ended)

        [late] = h.readers("x1")

        assert collect(late) == [{"i": 1}]

    def test_keep_every_finished_unread_reader_for_a_late_on_stream_and_release_the_ones_read(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        for i in range(20):
            h.streams.started(started(stream_id=f"s-{i}"))
            wait_for(lambda: len(h.clients) == i + 1)
            h.clients[i].push({"i": i})
            h.end_and_drain("x1", f"s-{i}")
        wait_for(lambda: all(c.ended for c in h.clients))

        late = h.readers("x1")
        assert len(late) == 20
        assert collect(late[0]) == [{"i": 0}]

        for reader in late[1:]:
            collect(reader)
        assert h.readers("x1") == []

    def test_retry_a_token_the_backend_has_not_recorded_yet_then_renew_it_at_80_percent(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: List[int] = []

        def fetch(stream_id: str) -> NativeStreamCredentials:
            calls.append(1)
            if len(calls) == 1:
                raise SessionError("STREAM_NOT_FOUND")
            return credentials(stream_id, f"tok-{len(calls)}", ttl_minutes=1)

        h = Harness(monkeypatch, fetch)
        h.streams.started(STARTED)
        wait_for(lambda: len(h.clients) == 1)
        assert h.clients[0].tokens == ["tok-2"]

        h.scheduler.advance(47_999)
        assert h.clients[0].tokens == ["tok-2"]
        h.scheduler.advance(1)

        assert h.clients[0].tokens == ["tok-2", "tok-3"]

    def test_create_no_client_when_stopped_while_its_first_token_is_still_being_fetched(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        gate = Gate()

        def fetch(stream_id: str) -> NativeStreamCredentials:
            gate.wait()
            return credentials(stream_id)

        h = Harness(monkeypatch, fetch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")

        stopping = spawn(reader.stop)
        gate.open()
        stopping.result(timeout=3)

        assert h.clients == []
        assert collect(reader) == []

    def test_hand_a_stream_to_a_callback_that_reads_it_without_holding_up_the_session(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        read: List[Any] = []
        h.streams.on_stream("x1", lambda reader: read.extend(reader.events()))

        spawn(lambda: h.streams.started(STARTED)).result(timeout=1)
        wait_for(lambda: len(h.clients) == 1)
        h.clients[0].push({"i": 1})
        h.end_and_drain("x1", "quotes-abc")

        wait_for(lambda: read == [{"i": 1}])

    def test_hand_new_streams_only_to_the_callbacks_still_subscribed(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        kept: List[str] = []
        dropped: List[str] = []
        h.streams.on_stream("x1", lambda reader: kept.append(reader.stream_id))
        unsubscribe = h.streams.on_stream("x1", lambda reader: dropped.append(reader.stream_id))

        unsubscribe()
        h.streams.started(STARTED)

        wait_for(lambda: kept == ["quotes-abc"])
        time.sleep(0.05)
        assert dropped == []

    def test_keep_a_failure_reported_while_the_first_token_was_still_being_fetched(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        gate = Gate()

        def refuse_late(_stream_id: str) -> NativeStreamCredentials:
            gate.wait()
            raise SessionNotFoundError()

        h = Harness(monkeypatch, refuse_late)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.fetches) == 1)

        h.streams.failed("x1", "quotes-abc", "producer_lost")
        gate.open()

        assert failure_of(reader).code == "producer_lost"

    def test_fail_a_stream_whose_token_is_unreachable_for_the_whole_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(native_streams, "STREAM_TOKEN_BUDGET_S", 0.3)

        def unreachable(_stream_id: str) -> NativeStreamCredentials:
            raise ConnectionError("backend unreachable")

        h = Harness(monkeypatch, unreachable)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")

        assert failure_of(reader).code == "stream_credentials_unavailable"
        assert h.clients == []

    def test_fail_a_stream_whose_token_hangs_past_the_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(native_streams, "STREAM_TOKEN_BUDGET_S", 0.3)
        hang = Gate()
        h = Harness(monkeypatch, lambda _stream_id: hang.wait(timeout=None))
        h.streams.started(STARTED)
        [reader] = h.readers("x1")

        assert failure_of(reader).code == "stream_credentials_unavailable"
        hang.open()

    def test_fail_at_once_when_the_backend_asks_to_wait_past_the_budget(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        from blocks_network._session.http import SessionHttpError

        def busy(_stream_id: str) -> NativeStreamCredentials:
            raise SessionHttpError(503, "busy", retry_after=60)

        h = Harness(monkeypatch, busy)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")

        assert failure_of(reader).code == "stream_credentials_unavailable"
        assert h.fetches == ["quotes-abc"]

    def test_fail_and_end_a_stream_whose_token_renewal_is_refused(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        calls: List[int] = []

        def fetch(stream_id: str) -> NativeStreamCredentials:
            calls.append(1)
            if len(calls) > 1:
                raise SessionNotFoundError()
            return credentials(stream_id, ttl_minutes=1)

        h = Harness(monkeypatch, fetch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.clients) == 1)

        h.scheduler.advance(48_000)

        assert failure_of(reader).code == "stream_credentials_unavailable"
        assert h.clients[0].ended is True

    def test_stop_promptly_and_clean_while_its_first_token_never_answers(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        hang = Gate()
        h = Harness(monkeypatch, lambda _stream_id: hang.wait(timeout=None))
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.fetches) == 1)

        spawn(reader.stop).result(timeout=1)

        assert collect(reader) == []
        assert h.clients == []
        hang.open()

    def test_end_clean_when_stopped_while_its_first_token_is_being_retried(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def unreachable(_stream_id: str) -> NativeStreamCredentials:
            raise ConnectionError("backend unreachable")

        h = Harness(monkeypatch, unreachable)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.fetches) >= 1)

        spawn(reader.stop).result(timeout=3)

        assert collect(reader) == []
        assert h.clients == []

    def test_fail_a_stream_whose_token_the_backend_refuses_for_good(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def refuse(_stream_id: str) -> NativeStreamCredentials:
            raise SessionNotFoundError()

        h = Harness(monkeypatch, refuse)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")

        assert failure_of(reader).code == "stream_credentials_unavailable"
        assert h.fetches == ["quotes-abc"]
        assert h.clients == []

    def test_apply_no_renewal_that_lands_after_the_reader_stopped_and_ask_for_no_other(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        held = Gate()
        calls: List[int] = []

        def fetch(stream_id: str) -> NativeStreamCredentials:
            calls.append(1)
            if len(calls) == 2:
                held.wait()
            return credentials(stream_id, f"tok-{len(calls)}", ttl_minutes=1)

        h = Harness(monkeypatch, fetch)
        h.streams.started(STARTED)
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.clients) == 1)
        renewing = spawn(lambda: h.scheduler.advance(48_000))
        wait_for(lambda: len(calls) == 2)

        reader.stop()
        held.open()
        renewing.result(timeout=3)
        h.scheduler.advance(120_000)

        assert h.clients[0].tokens == ["tok-1"]
        assert len(calls) == 2

    def test_release_a_reader_read_while_live_once_it_finishes_and_keep_an_unread_one(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch)
        h.streams.started(started(stream_id="read"))
        h.streams.started(started(stream_id="unread"))
        wait_for(lambda: len(h.clients) == 2)
        by_id = {c.options["stream_id"]: c for c in h.clients}
        [live, _] = h.readers("x1")
        iterated = spawn(lambda: list(live.events()))
        by_id["read"].push({"i": 1})
        by_id["unread"].push({"i": 2})

        h.end_and_drain("x1", "read")
        h.end_and_drain("x1", "unread")
        assert iterated.result(timeout=3) == [{"i": 1}]
        wait_for(lambda: all(c.ended for c in h.clients))

        late = h.readers("x1")
        assert [r.stream_id for r in late] == ["unread"]
        assert collect(late[0]) == [{"i": 2}]


class TestExchangeOnStream:
    def test_hand_over_a_stream_the_backend_announces_read_with_the_consumers_own_token(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        import json
        import urllib.request

        from tests.test_blocks_client import API, Harness as ClientHarness, _Response

        c = ClientHarness(monkeypatch)
        clients: List[FakeReaderClient] = []

        def create(**options: Any) -> FakeReaderClient:
            clients.append(FakeReaderClient(**options))
            return clients[-1]

        monkeypatch.setattr(native_streams, "StreamClient", create)
        token_url = f"{API}/api/v1/sessions/ses1/streams/quotes-abc/token"
        answer = {"streamId": "quotes-abc", "channel": "stream.agent.quotes-abc", "token": "stream-tok", "ttlMinutes": 60}
        backend = c.backend.urlopen
        token_calls: List[Any] = []

        def urlopen(request: Any, **kwargs: Any) -> Any:
            if request.full_url != token_url:
                return backend(request, **kwargs)
            token_calls.append((request.get_method(), dict(request.header_items())))
            return _Response(200, json.dumps(answer).encode())

        monkeypatch.setattr(urllib.request, "urlopen", urlopen)
        try:
            session = c.open_ready()
            exchange, exchange_id = c.send(session)
            readers: List[SessionStreamReader] = []
            exchange.on_stream(readers.append)

            c.pn.deliver(
                "backend-uuid",
                {
                    "type": "stream_started",
                    "protocolVersion": "2026-05-01",
                    "sessionId": "ses1",
                    "seq": 0,
                    "ts": 1,
                    "exchangeId": exchange_id,
                    "streamId": "quotes-abc",
                    "kind": "native",
                    "direction": "outbound",
                    "format": "events",
                    "affinity": "dedicated",
                    "declaredStream": "quotes",
                    "metadata": {"symbols": "ORCL"},
                },
            )
            wait_for(lambda: len(clients) == 1)

            wait_for(lambda: len(readers) == 1)
            [reader] = readers
            assert (reader.stream_id, reader.format, reader.declared_stream, reader.metadata) == (
                "quotes-abc",
                "events",
                "quotes",
                {"symbols": "ORCL"},
            )
            assert [(method, headers.get("Authorization")) for method, headers in token_calls] == [
                ("POST", "Bearer consumer-jwt")
            ]
            options = clients[0].options
            assert (options["token"], options["user_id"], options["subscribe_key"]) == (
                "stream-tok",
                "consumer-uuid",
                "sub-test",
            )

            session.close()
            wait_for(lambda: clients[0].ended)
        finally:
            c.teardown()


class TestStreamEndedBeforeTheLastBatch:
    """stream_ended travels on the session channel, so it can beat the stream channel's last
    batch and its marker."""

    @staticmethod
    def live_reader(monkeypatch: pytest.MonkeyPatch, affinity: str) -> Any:
        h = Harness(monkeypatch)
        h.streams.started(started(affinity=affinity))
        [reader] = h.readers("x1")
        wait_for(lambda: len(h.clients) == 1)
        wait_for(lambda: h.scheduler.pending() == 1)
        # The reader has long been live, so only stream_ended's arrival can start its wait.
        h.scheduler.advance(10_000)
        read = spawn(lambda: list(reader.events()))
        return h, read, h.clients[0]

    @staticmethod
    def end(h: Harness) -> None:
        pending = h.scheduler.pending()
        h.streams.ended("x1", "quotes-abc")
        wait_for(lambda: h.scheduler.pending() > pending)

    def test_deliver_a_dedicated_streams_every_event_ending_on_its_marker(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h, read, client = self.live_reader(monkeypatch, "dedicated")
        client.push({"i": 1})

        self.end(h)
        h.scheduler.advance(2_000)
        settle_stops()
        client.push({"i": 2})
        client.finish()

        assert read.result(timeout=3) == [{"i": 1}, {"i": 2}]
        h.streams.session_ended()

    def test_read_a_dedicated_stream_whose_marker_never_arrives_for_5_s_then_stop_it(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h, read, client = self.live_reader(monkeypatch, "dedicated")
        client.push({"i": 1})

        self.end(h)
        # The fallback is a 5 s contract, so the test pins the number, not the constant.
        h.scheduler.advance(4_999)
        settle_stops()
        client.push({"i": 2})
        assert client.ended is False
        h.scheduler.advance(1)

        wait_for(lambda: client.ended)
        assert read.result(timeout=3) == [{"i": 1}, {"i": 2}]

    def test_keep_the_shared_drain_counted_from_stream_endeds_arrival_not_the_readers_start(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h, read, client = self.live_reader(monkeypatch, "shared")
        client.push({"i": 1})

        self.end(h)
        h.scheduler.advance(DRAIN_S * 1000 - 250)
        settle_stops()
        client.push({"i": 2})
        h.scheduler.advance(250)

        wait_for(lambda: client.ended)
        assert read.result(timeout=3) == [{"i": 1}, {"i": 2}]
