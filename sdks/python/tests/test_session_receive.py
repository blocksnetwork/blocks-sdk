"""Receive-pipeline behavior the shared session fixtures cannot reach.

The fixtures (test_session_fixtures_parity.py) own the per-case protocol rules. These
cover multi-gap skipping, late gap fills, a recover() that actually supplies history,
failure isolation, envelope checks and the provider's close handshake.
"""

from __future__ import annotations

from typing import Any, Dict, List

import pytest

from blocks_network._session.consumer_receiver import ConsumerReceiver, ExchangeOutcome
from blocks_network._session.counterpart import consumer_counterparts, provider_counterparts
from blocks_network._session.provider_receiver import ProviderReceiver, StartedExchange
from blocks_network._session.sequencing import InOrderBuffer, SeqTracker, SeqVerdict

from tests.manual_scheduler import ManualScheduler

SESSION = "s-1"
CONSUMER = "uuid-consumer"
PROVIDER = "uuid-provider"
BACKEND = "uuid-backend"
MAX_SEQ = 2**53 - 1


def _message(message_type: str, seq: int, **fields: Any) -> Dict[str, Any]:
    return {"type": message_type, "sessionId": SESSION, "seq": seq, **fields}


def _outcome(seq: int, exchange_id: str) -> Dict[str, Any]:
    return _message("exchange_outcome", seq, exchangeId=exchange_id, state="completed")


def _progress(seq: int) -> Dict[str, Any]:
    return _message("exchange_progress", seq, exchangeId="ex-1", message=str(seq))


def _exchange(seq: int, exchange_id: Any) -> Dict[str, Any]:
    return _message("exchange", seq, exchangeId=exchange_id, requestParts=[])


def _buffer() -> "tuple[InOrderBuffer[int], List[int]]":
    released: List[int] = []
    return InOrderBuffer(released.append), released


class TestInOrderBuffer:
    def test_skip_gaps_releases_across_every_gap_in_order(self) -> None:
        buffer, released = _buffer()
        for seq in (3, 6, 4):
            assert buffer.accept("p", seq, seq) is True
        assert released == []
        assert buffer.skip_gaps("p", through=6) is True
        assert released == [3, 4, 6]
        assert not buffer.has_gap("p")

    def test_skip_gaps_leaves_gaps_above_the_ceiling_open(self) -> None:
        buffer, released = _buffer()
        for seq in (3, 6):
            buffer.accept("p", seq, seq)
        buffer.skip_gaps("p", through=3)
        assert released == [3]
        buffer.accept("p", 5, 5)
        assert released == [3]
        buffer.accept("p", 4, 4)
        assert released == [3, 4, 5, 6]

    def test_skipped_seq_arriving_late_is_dropped(self) -> None:
        buffer, released = _buffer()
        buffer.accept("p", 2, 2)
        buffer.skip_gaps("p", through=2)
        assert buffer.accept("p", 1, 1) is False
        assert buffer.accept("p", 3, 3) is True
        assert released == [2, 3]


class TestSeqTracker:
    def test_late_gap_fill_is_new_once(self) -> None:
        tracker = SeqTracker()
        assert tracker.observe("c", 1) is SeqVerdict.IN_ORDER
        assert tracker.observe("c", 3) is SeqVerdict.AFTER_GAP
        assert tracker.observe("c", 2) is SeqVerdict.IN_ORDER
        assert tracker.observe("c", 2) is SeqVerdict.DUPLICATE
        assert tracker.observe("c", 3) is SeqVerdict.DUPLICATE

    def test_large_seq_jump_is_tracked_as_one_range(self) -> None:
        tracker = SeqTracker()
        tracker.observe("c", 1)
        assert tracker.observe("c", 10**15) is SeqVerdict.AFTER_GAP
        assert tracker.observe("c", 500) is SeqVerdict.IN_ORDER
        assert tracker.observe("c", 500) is SeqVerdict.DUPLICATE
        assert tracker.observe("c", 499) is SeqVerdict.IN_ORDER
        assert tracker.observe("c", 501) is SeqVerdict.IN_ORDER

    def test_fill_touches_only_the_gap_holding_it(self) -> None:
        tracker = SeqTracker()
        for seq in (1, 4, 5, 8):
            tracker.observe("c", seq)
        assert tracker.observe("c", 5) is SeqVerdict.DUPLICATE
        for seq in (3, 6, 2, 7):
            assert tracker.observe("c", seq) is SeqVerdict.IN_ORDER
        for seq in range(1, 9):
            assert tracker.observe("c", seq) is SeqVerdict.DUPLICATE

    def test_publishers_are_tracked_independently(self) -> None:
        tracker = SeqTracker()
        tracker.observe("a", 1)
        assert tracker.observe("b", 1) is SeqVerdict.IN_ORDER


class TestConsumerReceiverRecovery:
    def _receiver(self, recover: Any, **callbacks: Any) -> tuple:
        scheduler = ManualScheduler()
        receiver = ConsumerReceiver(
            counterparts=consumer_counterparts(
                session_id=SESSION, provider_uuid=PROVIDER, backend_uuid=BACKEND
            ),
            scheduler=scheduler,
            recover=recover,
            state="ready",
            **callbacks,
        )
        receiver.track_exchange("ex-1")
        return receiver, scheduler

    def test_recover_that_replays_history_fills_the_gap_in_order(self) -> None:
        delivered: List[str] = []
        holder: Dict[str, ConsumerReceiver] = {}

        def recover() -> None:
            holder["r"].deliver(PROVIDER, _progress(2))

        receiver, scheduler = self._receiver(
            recover, on_progress=lambda p: delivered.append(p.message)
        )
        holder["r"] = receiver
        receiver.deliver(PROVIDER, _progress(1))
        receiver.deliver(PROVIDER, _progress(3))
        scheduler.advance(751)
        assert delivered == ["1", "2", "3"]

    def test_gap_opened_during_recovery_gets_its_own_window(self) -> None:
        delivered: List[str] = []
        recover_calls: List[int] = []
        holder: Dict[str, ConsumerReceiver] = {}

        def recover() -> None:
            recover_calls.append(1)
            if len(recover_calls) == 1:
                holder["r"].deliver(PROVIDER, _progress(5))

        receiver, scheduler = self._receiver(
            recover, on_progress=lambda p: delivered.append(p.message)
        )
        holder["r"] = receiver
        receiver.deliver(PROVIDER, _progress(1))
        receiver.deliver(PROVIDER, _progress(3))
        scheduler.advance(751)
        assert delivered == ["1", "3"]
        scheduler.advance(751)
        assert (delivered, len(recover_calls)) == (["1", "3", "5"], 2)

    def test_failing_recover_still_skips_the_gap(self) -> None:
        delivered: List[str] = []

        def recover() -> None:
            raise RuntimeError("history unavailable")

        receiver, scheduler = self._receiver(
            recover, on_progress=lambda p: delivered.append(p.message)
        )
        receiver.deliver(PROVIDER, _progress(2))
        scheduler.advance(751)
        assert delivered == ["2"]

    def test_raising_callback_does_not_block_later_messages(self) -> None:
        outcomes: List[ExchangeOutcome] = []

        def on_progress(_: Any) -> None:
            raise RuntimeError("app bug")

        receiver, _ = self._receiver(
            lambda: None, on_progress=on_progress, on_outcome=outcomes.append
        )
        receiver.deliver(PROVIDER, _progress(1))
        receiver.deliver(PROVIDER, _outcome(2, "ex-1"))
        assert [o.state for o in outcomes] == ["completed"]

    def test_callback_may_reenter_the_receiver(self) -> None:
        holder: Dict[str, ConsumerReceiver] = {}
        outcomes: List[str] = []

        def on_outcome(outcome: ExchangeOutcome) -> None:
            outcomes.append(outcome.exchange_id)
            if outcome.exchange_id == "ex-1":
                holder["r"].track_exchange("ex-2")

        receiver, _ = self._receiver(lambda: None, on_outcome=on_outcome)
        holder["r"] = receiver
        receiver.deliver(PROVIDER, _outcome(1, "ex-1"))
        receiver.deliver(BACKEND, _message("session_closed", 0, reason="idle_timeout"))
        assert outcomes == ["ex-1", "ex-2"]


def _consumer() -> ConsumerReceiver:
    return ConsumerReceiver(
        counterparts=consumer_counterparts(
            session_id=SESSION, provider_uuid=PROVIDER, backend_uuid=BACKEND
        ),
        scheduler=ManualScheduler(),
        recover=lambda: None,
        state="ready",
    )


class _Provider:
    def __init__(self, state: str = "ready") -> None:
        self.started: List[StartedExchange] = []
        self.canceled: List[str] = []
        self.close_requests = 0
        self.receiver = ProviderReceiver(
            counterparts=provider_counterparts(
                session_id=SESSION, consumer_uuid=CONSUMER, backend_uuid=BACKEND
            ),
            state=state,
            on_exchange=self.started.append,
            on_cancel=self.canceled.append,
            on_close_requested=self._close_requested,
        )

    def _close_requested(self, _: None) -> None:
        self.close_requests += 1


class TestEnvelopeChecks:
    @pytest.mark.parametrize(
        "publisher, message",
        [
            (PROVIDER, _progress(MAX_SEQ + 1)),
            (PROVIDER, {**_progress(1), "sessionId": "s-other"}),
            (PROVIDER, {k: v for k, v in _progress(1).items() if k != "sessionId"}),
            (BACKEND, _message("session_failed", 1, error="route_lost")),
            (PROVIDER, {**_progress(1), "type": ["exchange_progress"]}),
        ],
        ids=[
            "seq-beyond-safe-integer",
            "other-session",
            "no-session-id",
            "backend-notice-nonzero-seq",
            "unhashable-type",
        ],
    )
    def test_consumer_drops(self, publisher: str, message: Dict[str, Any]) -> None:
        receiver = _consumer()
        assert receiver.deliver(publisher, message) is False
        assert receiver.state == "ready"

    def test_consumer_accepts_the_largest_safe_seq_after_a_gap(self) -> None:
        assert _consumer().deliver(PROVIDER, _progress(MAX_SEQ)) is True

    def test_provider_drops_a_message_for_another_session(self) -> None:
        provider = _Provider()
        message = {**_exchange(1, "ex-1"), "sessionId": "s-other"}
        assert provider.receiver.deliver(CONSUMER, message) is False
        assert provider.started == []

    @pytest.mark.parametrize("exchange_id", ["", "x" * 65, 7], ids=["empty", "too-long", "not-str"])
    def test_provider_ignores_an_invalid_exchange_id(self, exchange_id: Any) -> None:
        provider = _Provider(state="open")
        inline = {"exchangeId": exchange_id, "requestParts": []}
        provider.receiver.deliver(CONSUMER, _message("session_open", 1, exchange=inline))
        provider.receiver.deliver(CONSUMER, _exchange(2, exchange_id))
        provider.receiver.deliver(CONSUMER, _message("exchange_cancel", 3, exchangeId=exchange_id))
        assert (provider.started, provider.canceled) == ([], [])

    @pytest.mark.parametrize(
        "exchange",
        [{"exchangeId": "ex-1"}, {"exchangeId": "ex-1", "requestParts": "hello"}],
        ids=["missing", "not-a-list"],
    )
    def test_provider_ignores_an_exchange_without_a_request_parts_list(
        self, exchange: Dict[str, Any]
    ) -> None:
        provider = _Provider(state="open")
        provider.receiver.deliver(CONSUMER, _message("session_open", 1, exchange=exchange))
        provider.receiver.deliver(CONSUMER, _message("exchange", 2, **exchange))
        assert provider.started == []

    def test_provider_accepts_a_64_character_exchange_id(self) -> None:
        provider = _Provider()
        provider.receiver.deliver(CONSUMER, _exchange(1, "x" * 64))
        assert [e.exchange_id for e in provider.started] == ["x" * 64]


class TestOutcomeState:
    def test_an_unknown_state_settles_nothing_so_a_later_valid_outcome_still_settles(self) -> None:
        outcomes: List[ExchangeOutcome] = []
        receiver = ConsumerReceiver(
            counterparts=consumer_counterparts(
                session_id=SESSION, provider_uuid=PROVIDER, backend_uuid=BACKEND
            ),
            scheduler=ManualScheduler(),
            recover=lambda: None,
            state="ready",
            on_outcome=outcomes.append,
        )
        receiver.track_exchange("ex-1")
        receiver.deliver(PROVIDER, {**_outcome(1, "ex-1"), "state": "done"})
        assert outcomes == []
        receiver.deliver(PROVIDER, _outcome(2, "ex-1"))
        assert [(o.exchange_id, o.state) for o in outcomes] == [("ex-1", "completed")]


class TestAfterTerminal:
    def test_consumer_drops_counterpart_messages_but_not_backend_notices(self) -> None:
        receiver = _consumer()
        receiver.deliver(BACKEND, _message("session_failed", 0, error="route_lost"))
        assert receiver.deliver(PROVIDER, _progress(1)) is False
        assert receiver.deliver(BACKEND, _message("session_closed", 0, reason="idle_timeout"))

    def test_provider_drops_counterpart_messages_but_not_backend_notices(self) -> None:
        provider = _Provider()
        provider.receiver.terminate("closed")
        assert provider.receiver.deliver(CONSUMER, _exchange(1, "ex-1")) is False
        assert provider.receiver.deliver(BACKEND, _message("session_failed", 0, error="route_lost"))


class TestProviderClose:
    def test_session_close_waits_in_closing_for_terminate(self) -> None:
        provider = _Provider()
        provider.receiver.deliver(CONSUMER, _message("session_close", 1))
        provider.receiver.deliver(CONSUMER, _exchange(2, "ex-1"))
        assert (provider.receiver.state, provider.close_requests, provider.started) == (
            "closing",
            1,
            [],
        )
        provider.receiver.terminate("closed")
        assert provider.receiver.state == "closed"

    def test_backend_failure_during_close_wins_over_terminate(self) -> None:
        provider = _Provider()
        provider.receiver.deliver(CONSUMER, _message("session_close", 1))
        provider.receiver.deliver(BACKEND, _message("session_failed", 0, error="route_lost"))
        provider.receiver.terminate("closed")
        assert provider.receiver.state == "failed"


class TestNativeSessionStream:
    """Streams an agent opens from an exchange, as the new wire announces and ends them."""

    STARTED = {
        **_message("stream_started", 0),
        "exchangeId": "ex-1",
        "streamId": "quotes-abc",
        "kind": "native",
        "direction": "outbound",
        "format": "events",
        "affinity": "shared",
        "declaredStream": "quotes",
    }

    def _receiving(self) -> "tuple[ConsumerReceiver, List[Any]]":
        events: List[Any] = []
        receiver = ConsumerReceiver(
            counterparts=consumer_counterparts(
                session_id=SESSION, provider_uuid=PROVIDER, backend_uuid=BACKEND, new_wire=True
            ),
            scheduler=ManualScheduler(),
            recover=lambda: None,
            state="ready",
            on_native_stream_started=lambda started: events.append(("started", started)),
            on_stream_ended=lambda key: events.append(("ended", *key)),
            on_stream_failed=lambda failure: events.append(("failed", *failure)),
        )
        receiver.track_exchange("ex-1")
        return receiver, events

    def _from_instance(self, message_type: str, seq: int, **fields: Any) -> Dict[str, Any]:
        return _message(message_type, seq, **{"exchangeId": "ex-1", "streamId": "quotes-abc", **fields})

    def test_starts_only_when_the_backend_announces_it_never_the_instance(self) -> None:
        receiver, events = self._receiving()
        receiver.deliver(PROVIDER, {**self.STARTED, "seq": 1})
        assert events == []

        receiver.deliver(BACKEND, self.STARTED)
        [(kind, started)] = events
        assert kind == "started"
        assert (
            started.exchange_id,
            started.stream_id,
            started.format,
            started.affinity,
            started.declared_stream,
            started.metadata,
        ) == ("ex-1", "quotes-abc", "events", "shared", "quotes", None)

    def test_ignores_a_stream_announced_for_an_exchange_this_session_never_sent(self) -> None:
        receiver, events = self._receiving()
        receiver.deliver(BACKEND, {**self.STARTED, "exchangeId": "ex-other"})
        assert events == []

    def test_ignores_a_stream_of_another_kind_format_or_affinity(self) -> None:
        receiver, events = self._receiving()
        for override in ({"kind": "foreign_subscribe"}, {"format": "video"}, {"affinity": "x"}):
            receiver.deliver(BACKEND, {**self.STARTED, **override})
        assert events == []

    def test_ends_from_the_instance_after_its_exchange_settled_as_a_stream_outlives_it(self) -> None:
        receiver, events = self._receiving()
        receiver.deliver(BACKEND, self.STARTED)
        receiver.deliver(PROVIDER, self._from_instance("exchange_outcome", 1, state="completed"))
        receiver.deliver(PROVIDER, self._from_instance("stream_ended", 2))
        assert events[-1] == ("ended", "ex-1", "quotes-abc")

    def test_starts_the_same_shared_stream_again_for_a_later_exchange_and_ends_each_alone(
        self,
    ) -> None:
        receiver, events = self._receiving()
        receiver.track_exchange("ex-2")
        receiver.deliver(BACKEND, self.STARTED)
        receiver.deliver(PROVIDER, self._from_instance("stream_ended", 1))
        receiver.deliver(BACKEND, {**self.STARTED, "exchangeId": "ex-2"})
        receiver.deliver(PROVIDER, {**self._from_instance("stream_ended", 2), "exchangeId": "ex-2"})

        assert [(e[0], e[1].exchange_id if e[0] == "started" else e[1]) for e in events] == [
            ("started", "ex-1"),
            ("ended", "ex-1"),
            ("started", "ex-2"),
            ("ended", "ex-2"),
        ]

    def test_discovers_a_stream_announced_after_its_exchange_settled_never_replaying_an_ended_one(
        self,
    ) -> None:
        receiver, events = self._receiving()
        receiver.deliver(PROVIDER, self._from_instance("exchange_outcome", 1, state="completed"))
        receiver.deliver(BACKEND, self.STARTED)
        receiver.deliver(PROVIDER, self._from_instance("stream_ended", 2))
        receiver.deliver(BACKEND, self.STARTED)

        assert [e[0] for e in events] == ["started", "ended"]

    def test_keeps_tracking_a_long_lived_stream_however_many_short_ones_come_and_go(self) -> None:
        receiver, events = self._receiving()
        receiver.deliver(BACKEND, self.STARTED)
        seq = 0
        for i in range(1_100):
            receiver.deliver(BACKEND, {**self.STARTED, "streamId": f"short-{i}"})
            seq += 1
            receiver.deliver(PROVIDER, self._from_instance("stream_ended", seq, streamId=f"short-{i}"))
        receiver.deliver(PROVIDER, self._from_instance("stream_ended", seq + 1))

        assert events[-1] == ("ended", "ex-1", "quotes-abc")

    def test_fails_with_the_reason_given_and_ignores_an_ending_for_a_stream_never_started(
        self,
    ) -> None:
        receiver, events = self._receiving()
        receiver.deliver(
            PROVIDER, self._from_instance("stream_failed", 1, streamId="other", reason="producer_lost")
        )
        assert events == []
        receiver.deliver(BACKEND, self.STARTED)
        receiver.deliver(PROVIDER, self._from_instance("stream_failed", 2, reason="producer_lost"))
        assert events[-1] == ("failed", "ex-1", "quotes-abc", "producer_lost")

    def test_fails_a_stream_on_the_backends_stream_failed(self) -> None:
        receiver, events = self._receiving()
        receiver.deliver(BACKEND, self.STARTED)
        receiver.deliver(BACKEND, {**self._from_instance("stream_failed", 0), "reason": "revoked"})
        assert events[-1] == ("failed", "ex-1", "quotes-abc", "revoked")

    @pytest.mark.parametrize(
        "ending, expected",
        [
            ({"type": "stream_ended"}, ("ended", "ex-1", "quotes-abc")),
            (
                {"type": "stream_failed", "reason": "producer_lost"},
                ("failed", "ex-1", "quotes-abc", "producer_lost"),
            ),
        ],
    )
    def test_applies_an_ending_that_arrived_before_its_announcement_once_recovery_replays_it(
        self, ending: Dict[str, Any], expected: tuple
    ) -> None:
        receiver, events = self._receiving()
        stop = {**self._from_instance(ending["type"], 1), **ending}
        receiver.deliver(PROVIDER, stop)
        assert events == []

        receiver.deliver(BACKEND, self.STARTED, replayed=True)
        receiver.deliver(PROVIDER, stop, replayed=True)

        assert [e[0] for e in events] == ["started", expected[0]]
        assert events[-1] == expected

    def test_keeps_reading_a_stream_whose_id_an_earlier_setup_refusal_named(self) -> None:
        receiver, events = self._receiving()
        refusal = {**self._from_instance("stream_failed", 0), "reason": "unknown_declared_stream"}
        receiver.deliver(BACKEND, refusal)

        receiver.deliver(BACKEND, self.STARTED)

        assert [e[0] for e in events] == ["started"]
