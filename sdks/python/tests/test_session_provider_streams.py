"""Provider session streams (SDK contract §8b.14). Mirrors the Node SDK's
session-provider-streams tests: setup, sharing within a session, holds, endings and losses."""

from __future__ import annotations

import json
import re
import threading
import time
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Tuple

import pytest

from blocks_network._session import provider_streams
from blocks_network._session.errors import SessionError
from blocks_network._session.futures import spawn
from blocks_network._session.provider_streams import (
    HttpStreamSetupApi,
    ProviderStreams,
    StreamGrant,
    shared_stream_base,
)
from blocks_network.agent_auth import _HttpError

from tests.session_provider_fakes import FakeScheduler, Gate, wait_for

INSTANCE = "AG-quotes_agent-1"
CARD = {
    "streams": {
        "quotes": {"direction": "outbound", "format": "events", "affinity": "shared"},
        "report": {"direction": "outbound", "format": "bytes"},
    }
}


class FakeStreamClient:
    def __init__(self, **options: Any) -> None:
        self.options = options
        self.tokens = [options["token"]]
        self.writes: List[Any] = []
        self.ended = False
        self.flushes = 0
        self.publish_failures = 0
        self._error_cbs: List[Callable[[Any], None]] = []

    def write(self, data: Any) -> None:
        self.writes.append(data)

    def set_token(self, token: str) -> None:
        self.tokens.append(token)

    def flush(self) -> None:
        self.flushes += 1

    def end(self) -> None:
        self._end(publish_end_marker=True)

    def _end(self, publish_end_marker: bool) -> None:
        self.ended = True
        self.end_marker = publish_end_marker

    def on_error(self, callback: Callable[[Any], None]) -> None:
        self._error_cbs.append(callback)

    def fail(self) -> None:
        for callback in self._error_cbs:
            callback(SimpleNamespace(fatal=True))


class FakeApi:
    def __init__(self) -> None:
        self.setups: List[Tuple[str, Dict[str, Any], Any]] = []
        self.ends: List[Tuple[str, str, str]] = []
        # Runs inside each setup call; block to hold it, raise to refuse it.
        self.during: List[Callable[[], None]] = []

    def set_up(self, session_id: str, body: Dict[str, Any], cancel_event: Any = None) -> StreamGrant:
        self.setups.append((session_id, body, cancel_event))
        if self.during:
            self.during.pop(0)()
        declared = CARD["streams"][body["declaredStream"]]
        return StreamGrant(
            stream_id=body["streamId"],
            channel=f"stream.quotes_agent.{body['streamId']}",
            token=f"tok-{len(self.setups)}",
            ttl_minutes=43_200,
            direction="outbound",
            format=declared["format"],
            affinity=declared.get("affinity", "dedicated"),
        )

    def end(self, session_id: str, stream_id: str, instance_id: str) -> None:
        self.ends.append((session_id, stream_id, instance_id))


class Holder:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.ended = False
        self.sent: List[Tuple[str, Dict[str, Any]]] = []

    def send(self, message_type: str, fields: Dict[str, Any]) -> bool:
        self.sent.append((message_type, fields))
        return True

    def kinds(self) -> List[Tuple[str, str]]:
        return [(kind, fields["exchangeId"]) for kind, fields in self.sent]


class Harness:
    def __init__(self, monkeypatch: pytest.MonkeyPatch, end_call_delay_s: float = 0) -> None:
        self.clients: List[FakeStreamClient] = []

        def create(**options: Any) -> FakeStreamClient:
            client = FakeStreamClient(**options)
            self.clients.append(client)
            return client

        monkeypatch.setattr(provider_streams, "StreamClient", create)
        self.api = FakeApi()
        self.scheduler = FakeScheduler()
        self.streams = ProviderStreams(
            api=self.api,
            instance_id=INSTANCE,
            agent_name="quotes_agent",
            card=CARD,
            keys=lambda: ("pub", "sub"),
            scheduler=self.scheduler,
            subscribe_grace_s=0,
            end_call_delay_s=end_call_delay_s,
        )

    def open(self, holder: Holder, exchange_id: str, **options: Any) -> Any:
        return self.streams.open(holder, exchange_id, **options)

    def opening(self, holder: Holder, exchange_id: str, **options: Any) -> Any:
        return spawn(lambda: self.open(holder, exchange_id, **options))

    def hold_next_setup(self, then: Callable[[], None] = lambda: None) -> Gate:
        gate = Gate()

        def held() -> None:
            gate.wait()
            then()

        self.api.during.append(held)
        return gate


@pytest.fixture
def h(monkeypatch: pytest.MonkeyPatch) -> Harness:
    return Harness(monkeypatch)


class TestSharedStreamIds:
    def base(self, params: Any = None, instance: str = INSTANCE, session_id: str = "s-a") -> str:
        return shared_stream_base("quotes", params, instance, session_id)

    def test_share_one_base_per_instance_declared_key_and_params_whatever_the_key_order(self) -> None:
        orcl_msft = self.base({"symbols": "ORCL,MSFT", "depth": 1})
        assert self.base({"depth": 1, "symbols": "ORCL,MSFT"}) == orcl_msft
        assert self.base({"symbols": "GOOG,F", "depth": 1}) != orcl_msft
        assert re.fullmatch(r"quotes-[A-Za-z0-9_-]{16}", orcl_msft)

    def test_hash_the_params_exactly_as_the_node_sdk_does(self) -> None:
        # Values the Node SDK's sharedStreamBase returns for the same inputs.
        assert self.base({"symbols": "ORCL,MSFT", "depth": 1}) == "quotes-wLNvqsq686VmC1rd"
        tricky = {"b": 1.5, "a": True, "é": 'ü"\n', "z": 1e-7, "y": 0.00001, "x": 2.0, "w": 1e21, "v": -0.25}
        assert self.base(tricky) == "quotes-oVMtYOLjsK6hsjGt"
        assert self.base(None) == "quotes-GrKhZDFkfWJRy3M1"
        # Integral floats past 2**53, which Node prints by their shortest round-trip digits.
        large = {"a": 1.0000000000000001e18, "b": 9007199254740994.0, "c": 1.2345678901234568e20}
        assert self.base({**large, "d": 1e16, "e": -4.5e17}) == "quotes-ml35nIhatxlfDj5Q"

    def test_never_share_a_base_with_another_instance_or_another_session(self) -> None:
        assert self.base(None, "AG-quotes_agent-2") != self.base(None)
        assert self.base(None, INSTANCE, "s-b") != self.base(None)

    def test_refuse_a_declared_key_too_long_to_carry_the_hash_and_suffix_within_92_bytes(self) -> None:
        assert len(shared_stream_base("k" * 66, {"a": 1}, INSTANCE, "s-a")) == 83
        with pytest.raises(ValueError, match="at most 92"):
            shared_stream_base("k" * 67, {"a": 1}, INSTANCE, "s-a")


class TestProviderSessionStreams:
    def test_open_orcl_msft_and_goog_f_as_two_streams_never_one_client_writing_both(
        self, h: Harness
    ) -> None:
        a = h.open(Holder("s-a"), "x1", declared_stream="quotes", params={"symbols": "ORCL,MSFT"})
        b = h.open(Holder("s-b"), "x1", declared_stream="quotes", params={"symbols": "GOOG,F"})

        a.write({"px": 1})
        b.write({"px": 2})

        assert a.stream_id != b.stream_id
        assert [body["streamId"] for _, body, _ in h.api.setups] == [a.stream_id, b.stream_id]
        assert [c.writes for c in h.clients] == [[{"px": 1}], [{"px": 2}]]

    def test_open_two_feeds_of_one_declaration_with_other_params_in_one_session_as_two_streams(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        orcl = h.open(s, "x1", declared_stream="quotes", params={"symbols": "ORCL"})
        goog = h.open(s, "x2", declared_stream="quotes", params={"symbols": "GOOG"})

        orcl.write({"px": 1})
        goog.write({"px": 2})

        assert goog.stream_id != orcl.stream_id
        assert [c.writes for c in h.clients] == [[{"px": 1}], [{"px": 2}]]

    def test_send_no_direction_or_format_the_backend_takes_them_from_the_card(
        self, h: Harness
    ) -> None:
        h.open(Holder("s-a"), "x1", declared_stream="report", metadata={"title": "Q3"})

        session_id, body, _ = h.api.setups[0]
        assert session_id == "s-a"
        assert body == {
            "instanceId": INSTANCE,
            "exchangeId": "x1",
            "streamId": body["streamId"],
            "declaredStream": "report",
            "metadata": {"title": "Q3"},
        }
        options = h.clients[0].options
        assert (options["direction"], options["user_id"], options["format"]) == (
            "outbound",
            INSTANCE,
            "bytes",
        )

    def test_share_one_channel_client_and_token_within_a_session_never_with_another(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        a = h.open(s, "x1", declared_stream="quotes", params={"symbols": "ORCL"})
        b = h.open(s, "x2", declared_stream="quotes", params={"symbols": "ORCL"})
        other = h.open(Holder("s-b"), "x1", declared_stream="quotes", params={"symbols": "ORCL"})

        a.write({"px": 1})
        b.write({"px": 2})

        assert b.stream_id == a.stream_id
        assert other.stream_id != a.stream_id
        assert len(h.api.setups) == 3
        assert len(h.clients) == 2
        assert h.clients[0].writes == [{"px": 1}, {"px": 2}]
        assert h.clients[0].tokens == ["tok-1"]

    def test_keep_the_producer_for_an_exchange_joining_while_the_last_hold_ends(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        gate = h.hold_next_setup()
        joining = h.opening(s, "x2", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)

        first.end()
        gate.open()
        joined = joining.result(timeout=3)

        assert joined.stream_id == first.stream_id
        assert len(h.clients) == 1
        assert h.clients[0].ended is False
        assert h.clients[0].flushes == 1

    def test_tell_a_joining_exchange_its_stream_failed_when_the_producer_is_lost_meanwhile(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        h.open(s, "x1", declared_stream="quotes")
        gate = h.hold_next_setup()
        joining = h.opening(s, "x2", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)

        h.clients[0].fail()
        wait_for(lambda: len(s.sent) == 1)
        gate.open()

        with pytest.raises(SessionError) as raised:
            joining.result(timeout=3)
        assert raised.value.code == "stream_failed"
        assert s.kinds() == [("stream_failed", "x1"), ("stream_failed", "x2")]

    def test_end_the_producer_when_the_only_join_left_is_refused(self, h: Harness) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")

        def refuse() -> None:
            raise SessionError("STREAM_SETUP_FAILED")

        gate = h.hold_next_setup(refuse)
        joining = h.opening(s, "x2", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)
        first.end()
        gate.open()

        with pytest.raises(SessionError):
            joining.result(timeout=3)
        assert h.clients[0].ended is True
        wait_for(lambda: h.api.ends == [("s-a", first.stream_id, INSTANCE)])

    def test_leave_the_end_of_a_stream_an_exchange_is_joining_again_to_that_join(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        h.clients[0].publish_failures = 1
        gate = h.hold_next_setup()
        joining = h.opening(s, "x1", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)

        first.end()
        assert s.sent == []
        gate.open()
        joining.result(timeout=3).end()

        assert s.sent == [
            (
                "stream_failed",
                {"exchangeId": "x1", "streamId": first.stream_id, "reason": "producer_lost"},
            )
        ]

    def test_announce_the_end_a_refused_join_of_the_exchange_owed_and_end_the_producer(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")

        def refuse() -> None:
            raise SessionError("STREAM_SETUP_FAILED")

        gate = h.hold_next_setup(refuse)
        joining = h.opening(s, "x1", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)
        first.end()
        gate.open()

        with pytest.raises(SessionError):
            joining.result(timeout=3)
        assert s.sent == [("stream_ended", {"exchangeId": "x1", "streamId": first.stream_id})]
        assert h.clients[0].ended is True
        wait_for(lambda: h.api.ends == [("s-a", first.stream_id, INSTANCE)])

    def test_count_only_an_exchanges_own_lost_publishes_against_its_hold(self, h: Harness) -> None:
        s = Holder("s-a")
        early = h.open(s, "x1", declared_stream="quotes")
        h.clients[0].publish_failures = 1
        late = h.open(s, "x2", declared_stream="quotes")

        late.end()
        early.end()

        assert s.kinds() == [("stream_ended", "x2"), ("stream_failed", "x1")]

    def test_announce_concurrent_clean_endings_of_a_shared_stream_as_ended_not_lost(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        a = h.open(s, "x1", declared_stream="quotes")
        b = h.open(s, "x2", declared_stream="quotes")
        ending, flushed = self._end_with_a_held_flush(h, a)

        b.end()
        flushed.open()
        ending.result(timeout=3)

        assert s.kinds() == [("stream_ended", "x2"), ("stream_ended", "x1")]

    def test_announce_as_lost_only_the_exchange_whose_own_publishes_failed_when_both_end_at_once(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        early = h.open(s, "x1", declared_stream="quotes")
        h.clients[0].publish_failures = 1
        late = h.open(s, "x2", declared_stream="quotes")
        ending, flushed = self._end_with_a_held_flush(h, late)

        early.end()
        flushed.open()
        ending.result(timeout=3)

        assert s.kinds() == [("stream_failed", "x1"), ("stream_ended", "x2")]

    def test_announce_as_ended_a_hold_that_flushes_while_a_refused_join_ends_the_producer(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")

        def refuse() -> None:
            raise SessionError("STREAM_SETUP_FAILED")

        gate = h.hold_next_setup(refuse)
        joining = h.opening(s, "x2", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 2)
        ending, flushed = self._end_with_a_held_flush(h, first)
        gate.open()
        with pytest.raises(SessionError):
            joining.result(timeout=3)
        assert h.clients[0].ended is True

        flushed.open()
        ending.result(timeout=3)

        assert s.sent == [("stream_ended", {"exchangeId": "x1", "streamId": first.stream_id})]

    @staticmethod
    def _end_with_a_held_flush(h: Harness, stream: Any) -> Tuple[Any, Gate]:
        client = h.clients[0]
        real = client.flush
        flushing, flushed = threading.Event(), Gate()

        def held() -> None:
            client.flush = real
            flushing.set()
            flushed.wait()

        client.flush = held
        ending = spawn(stream.end)
        assert flushing.wait(3)
        return ending, flushed

    def test_keep_a_sessions_stream_tokens_while_another_exchange_still_holds_it(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        second = h.open(s, "x2", declared_stream="quotes")

        first.end()
        assert s.sent == [("stream_ended", {"exchangeId": "x1", "streamId": first.stream_id})]
        time.sleep(0.05)
        assert h.api.ends == []

        second.end()
        wait_for(lambda: len(h.api.ends) == 1)
        assert s.sent[-1] == ("stream_ended", {"exchangeId": "x2", "streamId": second.stream_id})

    def test_announce_a_stream_whose_publishes_failed_as_lost_not_ended(self, h: Harness) -> None:
        s = Holder("s-a")
        stream = h.open(s, "x1", declared_stream="report")
        h.clients[0].publish_failures = 1

        stream.end()

        assert s.sent == [
            (
                "stream_failed",
                {"exchangeId": "x1", "streamId": stream.stream_id, "reason": "producer_lost"},
            )
        ]

    def test_refuse_a_write_after_its_hold_ended(self, h: Harness) -> None:
        stream = h.open(Holder("s-a"), "x1", declared_stream="report")
        stream.end()
        stream.end()

        with pytest.raises(RuntimeError, match="has ended"):
            stream.write(b"late")

    def test_revoke_a_streams_tokens_only_once_its_consumer_had_time_to_fetch_and_drain(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        h = Harness(monkeypatch, end_call_delay_s=30)
        s = Holder("s-a")
        stream = h.open(s, "x1", declared_stream="report")

        stream.end()
        assert [kind for kind, _ in s.sent] == ["stream_ended"]
        h.scheduler.advance(29_999)
        time.sleep(0.05)
        assert h.api.ends == []

        h.scheduler.advance(1)
        wait_for(lambda: h.api.ends == [("s-a", stream.stream_id, INSTANCE)])

    def test_give_a_shared_stream_reopened_after_its_producer_ended_a_new_channel(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        first.end()

        again = h.open(s, "x2", declared_stream="quotes")

        assert again.stream_id != first.stream_id
        assert again.stream_id.rsplit("-", 1)[0] == first.stream_id.rsplit("-", 1)[0]

    def test_end_a_stream_whose_setup_was_canceled_as_the_backend_may_have_announced_it(
        self, h: Harness
    ) -> None:
        def cancel() -> None:
            raise RuntimeError("stream setup canceled")

        h.api.during.append(cancel)

        with pytest.raises(SessionError) as raised:
            h.open(Holder("s-a"), "x1", declared_stream="report")
        assert raised.value.code == "stream_setup_failed"
        wait_for(lambda: len(h.api.ends) == 1)
        assert h.clients == []

    def test_undo_a_setup_the_backend_answers_after_the_session_ended(self, h: Harness) -> None:
        s = Holder("s-a")
        s.ended = True

        with pytest.raises(SessionError) as raised:
            h.open(s, "x1", declared_stream="report")
        assert raised.value.code == "session_ended"
        assert h.clients == []
        wait_for(lambda: len(h.api.ends) == 1)

    def test_end_a_sessions_streams_with_it_announcing_nothing(self, h: Harness) -> None:
        s = Holder("s-a")
        h.open(s, "x1", declared_stream="report")

        h.streams.release_session("s-a")

        assert h.clients[0].ended is True
        time.sleep(0.05)
        assert s.sent == []
        assert h.api.ends == []

    def test_tell_every_holder_a_stream_failed_when_its_producer_loses_it(self, h: Harness) -> None:
        s = Holder("s-a")
        a = h.open(s, "x1", declared_stream="quotes")
        h.open(s, "x2", declared_stream="quotes")

        h.clients[0].fail()
        wait_for(lambda: len(s.sent) == 2)

        assert s.sent == [
            ("stream_failed", {"exchangeId": x, "streamId": a.stream_id, "reason": "producer_lost"})
            for x in ("x1", "x2")
        ]
        assert h.clients[0].ended is True

    def test_refuse_an_undeclared_stream_before_calling_the_backend(self, h: Harness) -> None:
        with pytest.raises(ValueError, match="not on the card"):
            h.open(Holder("s-a"), "x1", declared_stream="nope")
        with pytest.raises(ValueError, match="needs declared_stream"):
            h.open(Holder("s-a"), "x1")
        assert h.api.setups == []

    def test_announce_an_exchanges_end_of_a_shared_stream_only_once_its_last_hold_ends(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        second = h.open(s, "x1", declared_stream="quotes")

        first.end()
        second.write({"px": 1})
        assert s.sent == []
        assert h.clients[0].ended is False

        second.end()
        assert s.sent == [("stream_ended", {"exchangeId": "x1", "streamId": first.stream_id})]
        assert h.clients[0].writes == [{"px": 1}]

    def test_leave_the_end_to_a_hold_of_the_same_exchange_that_joins_while_the_last_one_flushes(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        first = h.open(s, "x1", declared_stream="quotes")
        flushing, flushed = threading.Event(), Gate()
        h.clients[0].flush = lambda: (flushing.set(), flushed.wait())
        ending = spawn(first.end)
        assert flushing.wait(3)

        second = h.open(s, "x1", declared_stream="quotes")
        flushed.open()
        ending.result(timeout=3)
        second.write({"px": 1})

        assert s.sent == []
        assert h.clients[0].ended is False
        assert h.clients[0].writes == [{"px": 1}]

    def test_end_a_dedicated_stream_whose_publishes_failed_without_its_clean_end_marker(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        stream = h.open(s, "x1", declared_stream="report")
        h.clients[0].publish_failures = 1

        stream.end()

        assert (h.clients[0].ended, h.clients[0].end_marker) == (True, False)
        assert [kind for kind, _ in s.sent] == ["stream_failed"]

    def test_share_one_producer_between_opens_of_a_shared_stream_whose_first_setup_is_pending(
        self, h: Harness
    ) -> None:
        s = Holder("s-a")
        gate = h.hold_next_setup()
        first = h.opening(s, "x1", declared_stream="quotes")
        wait_for(lambda: len(h.api.setups) == 1)
        second = h.opening(s, "x2", declared_stream="quotes")
        time.sleep(0.05)
        assert len(h.api.setups) == 1

        gate.open()
        a, b = first.result(timeout=3), second.result(timeout=3)

        assert a.stream_id == b.stream_id
        assert len(h.clients) == 1
        a.end()
        assert h.clients[0].ended is False
        b.end()
        assert h.clients[0].ended is True

    @pytest.mark.parametrize("declared", ["report", "quotes"])
    def test_leave_no_producer_for_a_session_that_ends_while_it_is_built(
        self, monkeypatch: pytest.MonkeyPatch, h: Harness, declared: str
    ) -> None:
        s = Holder("s-a")
        build = provider_streams.StreamClient

        def build_as_the_session_ends(**options: Any) -> Any:
            s.ended = True
            return build(**options)

        monkeypatch.setattr(provider_streams, "StreamClient", build_as_the_session_ends)

        with pytest.raises(SessionError) as raised:
            h.open(s, "x1", declared_stream=declared)
        assert raised.value.code == "session_ended"
        assert h.clients[0].ended is True
        wait_for(lambda: len(h.api.ends) == 1)

    def test_hand_the_exchanges_cancel_event_to_the_setup_call(self, h: Harness) -> None:
        cancel = threading.Event()

        h.open(Holder("s-a"), "x1", declared_stream="report", cancel_event=cancel)

        assert h.api.setups[0][2] is cancel


class FakeAuth:
    def __init__(self, answer: Callable[[], Any]) -> None:
        self.answer = answer
        self.calls: List[Tuple[str, Dict[str, Any]]] = []

    def authenticated_request(self, url: str, method: str, body: bytes, headers: Any) -> Any:
        self.calls.append((url, json.loads(body)))
        return self.answer()


class TestHttpStreamSetupApi:
    BODY = {"instanceId": INSTANCE, "exchangeId": "x1", "streamId": "q", "declaredStream": "quotes"}

    def test_keep_the_backends_documented_refusal_code(self) -> None:
        def refuse() -> Any:
            raise _HttpError(409, {"code": "STREAM_DIRECTION_UNSUPPORTED", "error": "no"})

        api = HttpStreamSetupApi(FakeAuth(refuse), "https://api.test")

        with pytest.raises(SessionError) as raised:
            api.set_up("s-a", dict(self.BODY))
        assert raised.value.code == "STREAM_DIRECTION_UNSUPPORTED"

    def test_post_setup_and_end_to_the_provider_stream_routes(self) -> None:
        grant = {
            "streamId": "q",
            "channel": "stream.quotes_agent.q",
            "token": "tok",
            "ttlMinutes": 60,
            "direction": "outbound",
            "format": "events",
            "affinity": "shared",
        }
        auth = FakeAuth(lambda: (grant, 201))
        api = HttpStreamSetupApi(auth, "https://api.test/")

        answered = api.set_up("s/a", dict(self.BODY))
        auth.answer = lambda: ({}, 200)
        api.end("s/a", "q", INSTANCE)

        assert answered.token == "tok" and answered.affinity == "shared"
        assert auth.calls == [
            ("https://api.test/api/v1/provider/sessions/s%2Fa/streams", self.BODY),
            ("https://api.test/api/v1/provider/sessions/s%2Fa/streams/q/end", {"instanceId": INSTANCE}),
        ]

    def test_give_up_on_a_setup_that_never_answers_at_its_deadline(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(provider_streams, "REQUEST_TIMEOUT_S", 0.2)
        hang = threading.Event()
        api = HttpStreamSetupApi(FakeAuth(lambda: hang.wait(10)), "https://api.test")

        with pytest.raises(TimeoutError):
            spawn(lambda: api.set_up("s-a", dict(self.BODY))).result(timeout=2)
        hang.set()

    def test_give_up_on_a_setup_the_exchange_cancels_while_its_auth_refresh_hangs(self) -> None:
        hang = threading.Event()
        api = HttpStreamSetupApi(FakeAuth(lambda: hang.wait(10)), "https://api.test")
        cancel = threading.Event()
        setting_up = spawn(lambda: api.set_up("s-a", dict(self.BODY), cancel))

        cancel.set()

        with pytest.raises(RuntimeError, match="canceled"):
            setting_up.result(timeout=2)
        hang.set()


class _Publish:
    def __init__(self, transport: "FakeTransport") -> None:
        self._transport = transport
        self._message: Any = None

    def __getattr__(self, _name: str) -> Callable[..., "_Publish"]:
        return lambda *_args: self

    def message(self, message: Any) -> "_Publish":
        self._message = message
        return self

    def sync(self) -> None:
        self._transport.publish(self._message)


class FakeTransport:
    """The PubNub under a real stream client: ``fails`` decides which publishes are lost."""

    def __init__(self) -> None:
        self.published: List[Any] = []
        self.fails: Callable[[Any], bool] = lambda _message: False
        self.gate: Optional[Gate] = None

    def __call__(self, _config: Any) -> "FakeTransport":
        return self

    def publish(self, message: Any = None) -> Any:
        if message is None:
            return _Publish(self)
        if self.fails(message):
            raise RuntimeError("network down")
        if self.gate is not None:
            self.gate.wait()
        self.published.append(message)
        return None

    def set_token(self, _token: str) -> None:
        pass

    def add_listener(self, _listener: Any) -> None:
        pass

    def remove_listener(self, _listener: Any) -> None:
        pass

    def unsubscribe_all(self) -> None:
        pass

    def stop(self) -> None:
        pass


class TestSessionStreamsOnTheRealStreamClient:
    @pytest.fixture
    def transport(self, monkeypatch: pytest.MonkeyPatch) -> FakeTransport:
        from blocks_network.stream import stream_bundle, stream_client

        fake = FakeTransport()
        monkeypatch.setattr(stream_client, "PubNub", fake)
        monkeypatch.setattr(stream_bundle, "_PUBLISH_BACKOFF_BASE_SEC", 0)
        return fake

    def streams(self, affinity: str = "dedicated") -> ProviderStreams:
        declared = "quotes" if affinity == "shared" else "report"

        class Api(FakeApi):
            def set_up(self, session_id: str, body: Dict[str, Any], cancel_event: Any = None) -> StreamGrant:
                return StreamGrant(
                    body["streamId"], f"stream.agent.{body['streamId']}", "tok", 60, "outbound", "events", affinity
                )

        return ProviderStreams(
            api=Api(),
            instance_id="AG-agent-1",
            agent_name="agent",
            card={"streams": {declared: {"direction": "outbound", "format": "events", "affinity": affinity}}},
            keys=lambda: ("pub", "sub"),
            scheduler=FakeScheduler(),
            subscribe_grace_s=0,
        )

    def test_a_stream_whose_publishes_are_all_lost_is_announced_lost_not_ended(
        self, transport: FakeTransport
    ) -> None:
        transport.fails = lambda _message: True
        s = Holder("s-a")
        stream = self.streams().open(s, "x1")

        stream.write({"i": 1})
        stream.end()

        assert s.sent == [
            ("stream_failed", {"exchangeId": "x1", "streamId": stream.stream_id, "reason": "producer_lost"})
        ]

    def test_a_stream_whose_data_was_lost_publishes_no_clean_end_marker(
        self, transport: FakeTransport
    ) -> None:
        transport.fails = lambda message: message.get("type") != "stream_end"
        s = Holder("s-a")
        stream = self.streams().open(s, "x1")

        stream.write({"i": 1})
        stream.end()

        assert [m.get("type") for m in transport.published] == []
        assert [kind for kind, _ in s.sent] == ["stream_failed"]

    def test_a_stream_that_loses_only_its_end_marker_still_ends_clean(
        self, transport: FakeTransport
    ) -> None:
        transport.fails = lambda message: message.get("type") == "stream_end"
        s = Holder("s-a")
        stream = self.streams().open(s, "x1")

        stream.write({"i": 1})
        stream.end()

        assert [kind for kind, _ in s.sent] == ["stream_ended"]

    def test_a_shared_hold_publishes_what_it_wrote_before_announcing_its_end(
        self, transport: FakeTransport
    ) -> None:
        streams = self.streams("shared")
        s = Holder("s-a")
        sent_at: List[str] = []
        s.send = lambda kind, _fields: bool(sent_at.append(f"{kind}@{len(transport.published)}")) or True  # type: ignore[method-assign]
        a = streams.open(s, "x1")
        streams.open(s, "x2")

        transport.gate = Gate()
        a.write({"i": 1})
        ending = spawn(a.end)
        time.sleep(0.05)
        assert sent_at == []
        transport.gate.open()
        ending.result(timeout=3)

        assert '"i": 1' in json.dumps(transport.published)
        assert sent_at == [f"stream_ended@{len(transport.published)}"]
