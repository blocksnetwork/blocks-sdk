"""One provider session: runs its exchanges one at a time and publishes what they produce."""

from __future__ import annotations

import logging
import queue
import threading
import time
from collections import OrderedDict, deque
from concurrent.futures import Future
from dataclasses import dataclass, field
from typing import Any, Callable, Deque, Dict, List, Optional, Sequence, Set, Tuple

from ..artifacts import build_artifact_ref, should_inline_artifact
from ..auth_required_terminal import AUTH_REQUIRED_OUTCOME_ERROR, exchange_auth_required_details
from ..config import ARTIFACT_INLINE_LIMIT_BYTES
from ..file_upload import presigned_upload_flow
from ..protocol_version import CURRENT_PROTOCOL_VERSION
from ..types import RequestPart
from . import wire
from .consumer_receiver import GAP_RECOVERY_DELAY_S
from .counterpart import InboundKind, classify_inbound, provider_counterparts
from .exchange_input import INVALID_INPUT, DeclaredInput, invalid_input_reason
from .policy_refusal import policy_refusal_error
from .publish_retry import publish_with_retry
from .provider_receiver import BackendNotice, ProviderReceiver, StartedExchange
from .provider_streams import ProviderStreams, SessionStream
from .provider_transport import SessionClient
from .provider_types import (
    SESSIONS_UNAVAILABLE,
    ExchangeContext,
    ExchangeSessions,
    SessionContext,
    SessionDelegation,
    SessionHandlers,
)
from .scheduler import Cancellable, Scheduler
from .sequencing import InOrderBuffer
from .session_limits import SessionLimits, SessionTimer

logger = logging.getLogger(__name__)

# In flight plus queued, per session.
MAX_PENDING_EXCHANGES = 8
# Settled exchange IDs remembered per session, so a re-sent exchange is not run twice.
MAX_SETTLED_EXCHANGE_IDS = 256
# Held creator messages past which the session fails; a conforming creator holds about 25.
MAX_HELD_CREATOR_MESSAGES = MAX_SETTLED_EXCHANGE_IDS
STATUS_THROTTLE_S = 1.0
# The longest ready wait a consumer may set, so no consumer is still waiting when it expires.
SESSION_OPEN_TIMEOUT_S = 120.0
# An unsent session_end is retried, these waits doubling, until it is sent or the session ends.
END_RETRY_MIN_S = 1.0
END_RETRY_MAX_S = 60.0
_DEFAULT_MIME_TYPE = "application/octet-stream"


@dataclass(frozen=True)
class SessionOffer:
    """A ``session_new`` from the backend: the session, its channel, and this instance's token."""

    session_id: str
    # The session channel, used verbatim.
    channel: str
    pam_token: str
    ttl_minutes: float
    # The creator's PubNub user id: the only party whose exchanges and close count.
    creator_id: str
    # The backend's PubNub user id: the only other party whose session_end counts.
    backend_id: str
    agent_name: str
    org_id: Optional[str]
    owner_id: str
    caller_claims: Dict[str, Any]
    delegation: Optional[SessionDelegation] = None


# (session_id, exchange_id) of the calling exchange -> the sessions it may open.
SessionsForExchange = Callable[[str, str], ExchangeSessions]


def spawn_daemon(fn: Callable[[], None]) -> None:
    def run() -> None:
        try:
            fn()
        except Exception:
            logger.exception("session provider worker %s raised", getattr(fn, "__qualname__", fn))

    threading.Thread(target=run, daemon=True).start()


def _resolved(value: bool) -> "Future[bool]":
    future: "Future[bool]" = Future()
    future.set_result(value)
    return future


class _Outbox:
    """Runs publishes one at a time, in submission order, on a daemon thread."""

    def __init__(self) -> None:
        self._jobs: "queue.Queue[Optional[Callable[[], None]]]" = queue.Queue()
        self._worker: Optional[threading.Thread] = None

    def submit(self, job: Callable[[], bool]) -> "Future[bool]":
        future: "Future[bool]" = Future()

        def run() -> None:
            try:
                future.set_result(job())
            except Exception as exc:
                future.set_exception(exc)

        self._jobs.put(run)
        if self._worker is None:
            self._worker = threading.Thread(target=self._work, daemon=True)
            self._worker.start()
        return future

    def stop(self) -> None:
        self._jobs.put(None)

    def _work(self) -> None:
        while True:
            job = self._jobs.get()
            if job is None:
                return
            job()


class _StatusThrottle:
    """Emits under the session's lock, so a status cannot be queued behind its outcome."""

    def __init__(
        self,
        emit: Callable[[str], None],
        scheduler: Scheduler,
        clock: Callable[[], float],
        lock: threading.RLock,
    ) -> None:
        self._emit = emit
        self._scheduler = scheduler
        self._clock = clock
        self._lock = lock
        self._last: Optional[float] = None
        self._pending: Optional[str] = None
        self._timer: Optional[Cancellable] = None

    def report(self, message: str) -> None:
        with self._lock:
            now = self._clock()
            wait = 0.0 if self._last is None else self._last + STATUS_THROTTLE_S - now
            if wait > 0 or self._timer is not None:
                self._pending = message
                if self._timer is None:
                    self._timer = self._scheduler.call_later(max(wait, 0.0), self.flush)
                return
            self._last = now
            self._emit(message)

    def flush(self) -> None:
        with self._lock:
            self._cancel_timer()
            message, self._pending = self._pending, None
            if message is None:
                return
            self._last = self._clock()
            self._emit(message)

    def discard(self) -> None:
        with self._lock:
            self._cancel_timer()
            self._pending = None

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None


@dataclass(frozen=True)
class _Inbound:
    publisher: str
    seq: int
    message: Any
    timetoken: Optional[int]


@dataclass
class _Running:
    exchange_id: str
    status: _StatusThrottle
    cancel_event: threading.Event = field(default_factory=threading.Event)
    settled: bool = False
    deadline: Optional[Cancellable] = None


def _as_bytes(data: Any) -> bytes:
    if isinstance(data, str):
        return data.encode("utf-8")
    if isinstance(data, (bytes, bytearray)):
        return bytes(data)
    raise TypeError("artifact data must be str or bytes")


def _artifacts_of(result: Any) -> List[Dict[str, Any]]:
    artifacts = result.get("artifacts") if isinstance(result, dict) else None
    return [a for a in artifacts if isinstance(a, dict)] if isinstance(artifacts, list) else []


def _request_parts(parts: List[Any]) -> List[Any]:
    return [RequestPart.from_dict(p) if isinstance(p, dict) else p for p in parts]


def _artifact_ref_of(part: Any) -> Any:
    if isinstance(part, dict):
        return part.get("artifactRef")
    return getattr(part, "artifact_ref", None)


class ProviderSession:
    """``_lock`` is never held across a handler or a publish wait; both run off the subscribe
    thread."""

    def __init__(
        self,
        *,
        offer: SessionOffer,
        client: SessionClient,
        handlers: SessionHandlers,
        limits: SessionLimits,
        on_ended: Callable[[], None],
        scheduler: Scheduler,
        clock: Callable[[], float] = time.monotonic,
        inputs: Sequence[DeclaredInput] = (),
        connections: Any = None,
        sessions_for: Optional[SessionsForExchange] = None,
        upload: Optional[Tuple[str, Any]] = None,
        streams: Optional[ProviderStreams] = None,
        read_history: Callable[[], None] = lambda: None,
    ) -> None:
        # Run when a creator seq gap outlasts the reorder window.
        self._read_history = read_history
        # None when the instance cannot reach the backend; create_stream() then raises.
        self._streams = streams
        self._connections = connections
        # (base_url, agent_auth) for an artifact over the inline limit.
        self._upload = upload
        self._sessions_for = sessions_for
        self._channel = offer.channel
        self._inputs = inputs
        self._client = client
        self._handlers = handlers
        self._limits = limits
        self._on_ended = on_ended
        self._scheduler = scheduler
        self._clock = clock
        self.session_id = offer.session_id
        self.ctx = self._context(offer)
        self._lock = threading.RLock()
        self._outbox = _Outbox()
        self._queue: Deque[StartedExchange] = deque()
        self._settled_ids: "OrderedDict[str, None]" = OrderedDict()
        self._outcomes_in_flight: "Set[Future[bool]]" = set()
        self._outcome_undelivered = False
        self._current: Optional[_Running] = None
        self._seq = 0
        self._ready = False
        self._open_pending = False
        self._open_timer: Optional[Cancellable] = None
        self._refusals_in_flight = 0
        self._deferred_close: Optional[str] = None
        self._open_returned = False
        self._ending = False
        self._silenced = False
        self._close_handled = False
        self._finished = False
        self._end_reason = ""
        self._last_outcome: Optional[str] = None
        # Exchanges the policy gate refused a publish for, with the refusal's error; each ends failed with it.
        self._policy_refused: Dict[str, str] = {}
        # Exchanges whose outcome has gone out, so a late refusal leaves no mark behind.
        self._outcomes_sent: "OrderedDict[str, None]" = OrderedDict()
        # Set by any local end, which cuts a session_end retry wait short.
        self._local_end = threading.Event()
        self._idle = SessionTimer(scheduler, clock, self._lock, self._idle_out)
        # The creator's messages, applied in seq order; one above a gap waits for History.
        self._intake: "InOrderBuffer[_Inbound]" = InOrderBuffer(self._apply)
        self._gap_timers: Dict[str, Tuple[object, Cancellable]] = {}
        self._reads_in_flight = 0
        self._newest_applied: Optional[int] = None
        self._applied_seq: Dict[str, int] = {}
        # Set by an exchange queued during a delivery, which pumps once the delivery ends.
        self._pump_due = False
        self._counterparts = provider_counterparts(
            session_id=offer.session_id,
            consumer_uuid=offer.creator_id,
            backend_uuid=offer.backend_id,
            new_wire=True,
        )
        self._receiver = self._receiver_for()

    def _context(self, offer: SessionOffer) -> SessionContext:
        return SessionContext(
            session_id=offer.session_id,
            agent_name=offer.agent_name,
            org_id=offer.org_id,
            owner_id=offer.owner_id,
            caller_claims=offer.caller_claims,
            close=lambda: self._close("provider_closed"),
            connections=self._connections,
            delegation=offer.delegation,
        )

    def _receiver_for(self) -> ProviderReceiver:
        return ProviderReceiver(
            counterparts=self._counterparts,
            # The offer opened it: exchanges queue at once and run after session_ready.
            state=wire.STATE_READY,
            on_exchange=self._enqueue,
            on_cancel=self._cancel_exchange,
            on_close_requested=lambda _: self._close_soon("consumer_closed"),
            on_backend_notice=self._on_backend_notice,
        )

    @property
    def ending(self) -> bool:
        """An ending session still receives (a backend notice during closing must land) but
        holds no seat."""
        return self._ending

    def receive(
        self, publisher: Optional[str], message: Any, timetoken: Optional[int] = None
    ) -> bool:
        """Backend notices apply at once; the creator's messages go through the in-order intake.
        True when the message was applied or held."""
        with self._lock:
            accepted = self._receive_locked(publisher, message, timetoken, replayed=False)
        self._pump_if_due()
        return accepted

    @property
    def history_cursor(self) -> Optional[int]:
        """History replays back to here, the newest creator message applied: the intake applies
        them contiguously, so no seq below it is still missing."""
        with self._lock:
            return self._newest_applied

    def begin_history_read(self) -> Dict[str, int]:
        """Returns the gaps open now; pass them to :meth:`end_history_read`."""
        with self._lock:
            self._reads_in_flight += 1
            self._sync_idle_locked()
            return self._intake.held_cutoffs()

    def end_history_read(
        self, open_at_start: Dict[str, int], entries: Sequence[Tuple[int, Any, Any]] = ()
    ) -> None:
        """Apply what the read returned, then skip every seq still missing below the gaps open
        when it began and below any held message it returned, and apply what they held. One
        delivery: an exchange queued here pumps only after all of it."""
        with self._lock:
            for timetoken, publisher, message in entries:
                if isinstance(publisher, str):
                    self._receive_locked(publisher, message, timetoken, replayed=True)
            cutoffs = dict(open_at_start)
            for publisher, seq in self._intake.replayed_cutoffs().items():
                cutoffs[publisher] = max(seq, cutoffs.get(publisher, 0))
            for publisher, through in cutoffs.items():
                released = self._intake.skip_gaps(publisher, through)
                # What is still held waits behind a newer gap, which gets its own window.
                self._sync_gap_timer_locked(publisher, restart=released)
            self._reads_in_flight -= 1
            self._sync_idle_locked()
        self._pump_if_due()

    def _receive_locked(
        self, publisher: Optional[str], message: Any, timetoken: Optional[int], replayed: bool
    ) -> bool:
        inbound = classify_inbound(self._counterparts, publisher, message)
        if inbound.kind is InboundKind.DROP or publisher is None:
            return False
        if inbound.kind is InboundKind.NOTICE:
            return self._receiver.deliver(publisher, message)
        accepted = self._intake.accept(
            publisher, inbound.seq, _Inbound(publisher, inbound.seq, message, timetoken), replayed
        )
        if self._holds_more_than_a_conforming_creator_locked():
            logger.warning(
                "more creator messages held above a seq gap than a conforming creator sends; "
                "failing session %s",
                self.session_id,
            )
            self._fail_soon("provider_error")
        self._sync_gap_timer_locked(publisher)
        self._sync_idle_locked()
        return accepted

    def _holds_more_than_a_conforming_creator_locked(self) -> bool:
        held = self._intake.held_items()
        exchanges = sum(1 for inbound in held if inbound.message.get("type") == wire.EXCHANGE)
        return exchanges > MAX_PENDING_EXCHANGES or len(held) > MAX_HELD_CREATOR_MESSAGES

    def _apply(self, inbound: _Inbound) -> None:
        """The intake's delivery, under the lock."""
        last = self._applied_seq.get(inbound.publisher, 0)
        if inbound.seq > last + 1:
            logger.warning(
                "session %s seq %d..%d from %s missing from History; skipped",
                self.session_id,
                last + 1,
                inbound.seq - 1,
                inbound.publisher,
            )
        self._applied_seq[inbound.publisher] = inbound.seq
        if self._receiver.deliver(inbound.publisher, inbound.message) and (
            inbound.timetoken is not None
        ):
            self._newest_applied = max(self._newest_applied or 0, inbound.timetoken)

    def _sync_idle_locked(self) -> None:
        # A History read or a held message may still bring a turn, so the idle clock waits.
        if self._reads_in_flight > 0 or self._intake.holding:
            self._idle.pause()
        else:
            self._idle.resume()

    def _sync_gap_timer_locked(self, publisher: str, restart: bool = False) -> None:
        gapped = self._intake.has_gap(publisher) and not self._ending
        entry = self._gap_timers.get(publisher)
        if entry is not None and (restart or not gapped):
            self._gap_timers.pop(publisher)[1].cancel()
            entry = None
        if gapped and entry is None:
            token = object()
            handle = self._scheduler.call_later(
                GAP_RECOVERY_DELAY_S, lambda: self._on_gap_timeout(publisher, token)
            )
            self._gap_timers[publisher] = (token, handle)

    def _on_gap_timeout(self, publisher: str, token: object) -> None:
        with self._lock:
            entry = self._gap_timers.get(publisher)
            if entry is None or entry[0] is not token:
                return
            del self._gap_timers[publisher]
        self._read_history()

    def _drop_held_locked(self) -> None:
        """At an ending: held messages are dropped and no gap waits for History."""
        self._intake.dispose()
        for _, handle in self._gap_timers.values():
            handle.cancel()
        self._gap_timers.clear()

    def _pump_if_due(self) -> None:
        with self._lock:
            due, self._pump_due = self._pump_due, False
        if due:
            self._pump()

    def start(self) -> None:
        """Run ``on_session_open``, then publish ``session_ready``. Call only once the channel
        is subscribed."""
        with self._lock:
            # A close replayed from History before the subscription came up already ended it.
            if self._ending:
                return
            self._open_pending = True
            # A close waits for the handler, so one that never returns would hold the seat.
            self._open_timer = self._scheduler.call_later(
                SESSION_OPEN_TIMEOUT_S, self._on_open_timeout
            )
        spawn_daemon(self._open)

    def fail_open(self, error: str) -> None:
        """``provider_at_capacity`` or ``provider_error``, published without opening."""
        self._fail_soon(error)

    def end_locally(self, reason: str, state: str = wire.STATE_FAILED) -> None:
        """End without publishing: cancel the in-flight exchange and run ``on_session_close``."""
        with self._lock:
            if self._silenced:
                return
            self._ending = True
            self._silenced = True
            self._end_reason = reason
            self._local_end.set()
            self._stop_idle_locked()
            self._drop_held_locked()
            self._queue.clear()
            current = self._current
            if current is not None:
                current.settled = True
                current.status.discard()
                current.cancel_event.set()
        spawn_daemon(lambda: self._after_local_end(reason, state))

    def _after_local_end(self, reason: str, state: str) -> None:
        self._receiver.terminate(state)
        self._run_session_close(reason)
        self._finish()

    def _on_backend_notice(self, notice: BackendNotice) -> None:
        self.end_locally(notice.detail or notice.state, notice.state)

    def _on_open_timeout(self) -> None:
        with self._lock:
            # The timer may fire just as on_session_open returns and cancels it.
            if not self._open_pending:
                return
            logger.error(
                "on_session_open did not return in %ss; failing session %s",
                SESSION_OPEN_TIMEOUT_S,
                self.session_id,
            )
            self._fail_soon("provider_error")

    def _open(self) -> None:
        with self._lock:
            # A notice or route loss may have ended it before this worker started.
            if self._ending:
                self._cancel_open_timer()
                self._open_pending = False
                return
        try:
            if self._handlers.on_session_open is not None:
                self._handlers.on_session_open(self.ctx)
        except Exception:
            with self._lock:
                self._cancel_open_timer()
                self._open_pending = False
            logger.exception("on_session_open raised; failing session %s", self.session_id)
            self._fail("provider_error")
            return
        ready: "Optional[Future[bool]]" = None
        with self._lock:
            self._cancel_open_timer()
            self._open_pending = False
            self._open_returned = True
            ending, deferred, reason = self._ending, self._deferred_close, self._end_reason
            if not ending and deferred is None:
                # Queued with the checks above, so a close arriving now publishes after it.
                ready = self._send(wire.SESSION_READY, {})
        # Before the deferred close, which does nothing once a notice or the timeout ended it.
        if ending:
            self._run_session_close(reason)
            return
        if deferred is not None:
            self._close(deferred)
            return
        if ready is None or not ready.result():
            self._fail("provider_error")
            return
        with self._lock:
            self._ready = True
        self._pump()

    def _fail(self, error: str) -> None:
        if self._begin_fail(error):
            self._complete_fail(error)

    def _fail_soon(self, error: str) -> None:
        """Fail now, but run the handlers and publishes off this thread."""
        if self._begin_fail(error):
            spawn_daemon(lambda: self._complete_fail(error))

    def _begin_fail(self, error: str) -> bool:
        with self._lock:
            if self._ending:
                return False
            self._ending = True
            self._end_reason = error
            self._stop_idle_locked()
            self._drop_held_locked()
            # Unstarted exchanges are the consumer's to settle with the session's error.
            if not self._ready:
                self._queue.clear()
            return True

    def _complete_fail(self, error: str) -> None:
        self._cancel_all()
        self._run_session_close(error)
        self._send_end(wire.STATE_FAILED, error)
        self._receiver.terminate(wire.STATE_FAILED)
        self._finish()

    def _close(self, reason: str) -> None:
        if self._begin_close(reason):
            self._complete_close(reason)

    def _close_soon(self, reason: str) -> None:
        if self._begin_close(reason):
            spawn_daemon(lambda: self._complete_close(reason))

    def _begin_close(self, reason: str) -> bool:
        with self._lock:
            if self._ending:
                return False
            # on_session_close must follow a returned on_session_open.
            if self._open_pending:
                if self._deferred_close is None:
                    self._deferred_close = reason
                return False
            self._ending = True
            self._end_reason = reason
            self._stop_idle_locked()
            self._drop_held_locked()
            return True

    def _complete_close(self, reason: str) -> None:
        if not self._cancel_all():
            with self._lock:
                # A backend notice ended it meanwhile, and its own handling reports that reason.
                if self._silenced:
                    return
                # An outcome the consumer never got makes this a failure, not a close.
                self._end_reason = "provider_error"
            self._complete_fail("provider_error")
            return
        self._run_session_close(reason)
        self._send_end(wire.STATE_CLOSED, reason)
        self._receiver.terminate(wire.STATE_CLOSED)
        self._finish()

    def _enqueue(self, exchange: StartedExchange) -> None:
        with self._lock:
            if self._ending:
                return
            if self._is_known_exchange(exchange.exchange_id):
                logger.warning(
                    "dropping a re-sent exchange %s in session %s",
                    exchange.exchange_id,
                    self.session_id,
                )
                return
            pending = len(self._queue) + (1 if self._current is not None else 0)
            if pending >= MAX_PENDING_EXCHANGES:
                self._refuse(exchange.exchange_id)
                return
            invalid = invalid_input_reason(exchange.request_parts, self._inputs)
            if invalid is not None:
                # A refused turn is still a turn: the idle clock restarts once its outcome is out.
                self._stop_idle_locked()
                self._refuse(exchange.exchange_id, INVALID_INPUT, invalid, then=self._pump)
                return
            self._queue.append(exchange)
            self._stop_idle_locked()
            # Pumped after the delivery, so a cancel in the same delivery settles it unrun.
            self._pump_due = True

    def _is_known_exchange(self, exchange_id: str) -> bool:
        return (
            (self._current is not None and self._current.exchange_id == exchange_id)
            or any(queued.exchange_id == exchange_id for queued in self._queue)
            or exchange_id in self._settled_ids
        )

    def _remember_settled(self, exchange_id: str) -> None:
        self._settled_ids[exchange_id] = None
        if len(self._settled_ids) > MAX_SETTLED_EXCHANGE_IDS:
            self._settled_ids.popitem(last=False)

    def _refuse(
        self,
        exchange_id: str,
        error: str = "session_backpressure",
        reason: Optional[str] = None,
        then: Callable[[], None] = lambda: None,
    ) -> None:
        """A consumer outrunning its refusals fails the session (``provider_error``), so every
        exchange still settles without the outbox growing."""
        with self._lock:
            if self._refusals_in_flight >= MAX_PENDING_EXCHANGES:
                overflow = True
            else:
                overflow = False
                self._refusals_in_flight += 1
                sent = self._begin_outcome(exchange_id, wire.OUTCOME_FAILED, error, reason)
        if overflow:
            logger.warning(
                "consumer keeps exceeding the pending-exchange bound; failing session %s",
                self.session_id,
            )
            self._fail_soon("provider_error")
            return

        def finish() -> None:
            try:
                self._finish_outcome(sent)
            finally:
                with self._lock:
                    self._refusals_in_flight -= 1
            then()

        spawn_daemon(finish)

    def _pump(self) -> None:
        with self._lock:
            if not self._ready or self._ending or self._current is not None:
                return
            if not self._queue:
                self._arm_idle_locked()
                return
            # No handler starts while an outcome publishes: its failure would fail the session.
            publishing = [sent for sent in self._outcomes_in_flight if not sent.done()]
            if not publishing:
                exchange = self._queue.popleft()
                running = self._start_running_locked(exchange)
        if publishing:
            spawn_daemon(lambda: self._pump_after(publishing))
            return
        spawn_daemon(lambda: self._run_then_pump(running, exchange.request_parts))

    def _pump_after(self, publishing: "List[Future[bool]]") -> None:
        """A failed publish fails the session, so the next exchange starts only if all went out."""
        try:
            delivered = all([sent.result() for sent in publishing])
        except Exception:
            delivered = False
        if delivered:
            self._pump()

    def _start_running_locked(self, exchange: StartedExchange) -> _Running:
        self._stop_idle_locked()
        running = _Running(
            exchange_id=exchange.exchange_id,
            status=_StatusThrottle(
                lambda message: self._progress(exchange.exchange_id, message),
                self._scheduler,
                self._clock,
                self._lock,
            ),
        )
        self._current = running
        running.deadline = self._scheduler.call_later(
            self._limits.exchange_s, lambda: self._time_out(running)
        )
        return running

    def _time_out(self, running: _Running) -> None:
        """The next exchange still waits for the handler to return."""
        with self._lock:
            if running.settled:
                return
            logger.warning(
                "exchange %s in session %s exceeded its %g s limit; failing it",
                running.exchange_id,
                self.session_id,
                self._limits.exchange_s,
            )
            running.settled = True
            running.status.flush()
            # Queued before the signal fires, so nothing the handler does next can precede it.
            sent = self._begin_outcome(running.exchange_id, wire.OUTCOME_FAILED, "exchange_timeout")
            running.cancel_event.set()
        spawn_daemon(lambda: self._finish_outcome(sent))

    def _arm_idle_locked(self) -> None:
        self._idle.start(self._limits.idle_s)

    def _stop_idle_locked(self) -> None:
        self._idle.stop()

    def _idle_out(self) -> None:
        logger.info(
            "session %s idle past its %g s limit; closing it", self.session_id, self._limits.idle_s
        )
        self._close_soon("idle_timeout")

    def _progress(self, exchange_id: str, message: str) -> None:
        self._send(wire.EXCHANGE_PROGRESS, {"exchangeId": exchange_id, "message": message})

    def _cancel_exchange(self, exchange_id: str) -> None:
        with self._lock:
            if self._current is not None and self._current.exchange_id == exchange_id:
                self._current.cancel_event.set()
                return
            queued = next((q for q in self._queue if q.exchange_id == exchange_id), None)
            if queued is None:
                return
            self._queue.remove(queued)
            sent = self._begin_outcome(exchange_id, wire.OUTCOME_CANCELED, None)
        spawn_daemon(lambda: self._finish_outcome(sent))

    def _cancel_all(self) -> bool:
        """Settle the in-flight exchange and every queued one as canceled, without waiting for
        handlers. False when any outcome, including one already publishing, was not delivered."""
        with self._lock:
            publishing = list(self._outcomes_in_flight)
            settling = []
            current = self._current
            if current is not None:
                current.cancel_event.set()
                if not current.settled:
                    current.settled = True
                    current.status.discard()
                    settling.append(current.exchange_id)
            settling.extend(queued.exchange_id for queued in self._queue)
            self._queue.clear()
            sent = [
                self._begin_outcome(exchange_id, wire.OUTCOME_CANCELED, None)
                for exchange_id in settling
            ]
        delivered = all(
            [future.result() for future in publishing]
            + [self._finish_outcome(future) for future in sent]
        )
        return delivered and not self._outcome_undelivered

    def _run_then_pump(self, running: _Running, request_parts: List[Any]) -> None:
        try:
            self._run(running, request_parts)
        finally:
            with self._lock:
                if running.deadline is not None:
                    running.deadline.cancel()
                if self._current is running:
                    self._current = None
            self._pump()

    def _run(self, running: _Running, request_parts: List[Any]) -> None:
        cancelled = running.cancel_event.is_set
        with self._lock:
            # A close or notice may have settled it before this worker started.
            if running.settled:
                return
        try:
            exchange = self._exchange_context(running, request_parts)
            result = self._handlers.on_exchange(self.ctx, exchange)
            if cancelled():
                self._settle(running, wire.OUTCOME_CANCELED)
                return
            for artifact in _artifacts_of(result):
                if cancelled():
                    break
                self._publish_artifact(running, artifact)
            self._settle(running, wire.OUTCOME_CANCELED if cancelled() else wire.OUTCOME_COMPLETED)
        except Exception as exc:
            if cancelled():
                self._settle(running, wire.OUTCOME_CANCELED)
                return
            logger.exception(
                "on_exchange raised (session %s, exchange %s)",
                self.session_id,
                running.exchange_id,
            )
            details = exchange_auth_required_details(exc)
            self._settle(
                running,
                wire.OUTCOME_FAILED,
                AUTH_REQUIRED_OUTCOME_ERROR if details else "handler_error",
                details,
            )

    def _settle(
        self,
        running: _Running,
        state: str,
        error: Optional[str] = None,
        details: Optional[Dict[str, str]] = None,
    ) -> None:
        with self._lock:
            if running.settled:
                return
            running.settled = True
            if state == wire.OUTCOME_CANCELED:
                running.status.discard()
            else:
                running.status.flush()
            sent = self._begin_outcome(running.exchange_id, state, error, details=details)
        self._finish_outcome(sent)

    def _begin_outcome(
        self,
        exchange_id: str,
        state: str,
        error: Optional[str],
        reason: Optional[str] = None,
        *,
        details: Optional[Dict[str, str]] = None,
    ) -> "Future[bool]":
        """Remembered as settled before the publish, so a duplicate arriving meanwhile is known."""
        with self._lock:
            self._remember_settled(exchange_id)
            self._last_outcome = state
            fields: Dict[str, Any] = {"exchangeId": exchange_id, "state": state}
            if error:
                fields["error"] = error
            if reason:
                fields["reason"] = reason
            if details:
                fields["details"] = dict(details)
            sent = self._send(
                wire.EXCHANGE_OUTCOME,
                fields,
                lambda message: self._apply_policy_refusal(exchange_id, message),
            )
            self._outcomes_in_flight.add(sent)
            sent.add_done_callback(self._outcome_done)
            return sent

    def _outcome_done(self, sent: "Future[bool]") -> None:
        with self._lock:
            self._outcomes_in_flight.discard(sent)
            if not sent.result():
                self._outcome_undelivered = True

    def _finish_outcome(self, sent: "Future[bool]") -> bool:
        if sent.result():
            return True
        self._fail_soon("provider_error")
        return False

    def _exchange_context(self, running: _Running, request_parts: List[Any]) -> ExchangeContext:
        def report_status(message: str) -> None:
            with self._lock:
                if not running.settled:
                    running.status.report(message)

        def publish_artifact(
            data: Any,
            *,
            mime_type: Optional[str] = None,
            file_name: Optional[str] = None,
            output_id: Optional[str] = None,
        ) -> None:
            if running.settled:
                raise RuntimeError(f"exchange {running.exchange_id} has already settled")
            artifact = {
                "data": data,
                "mimeType": mime_type or _DEFAULT_MIME_TYPE,
                "fileName": file_name,
                "outputId": output_id,
            }
            self._publish_artifact(running, artifact)

        def download_input_artifact(part: Any) -> bytes:
            ref = _artifact_ref_of(part)
            if ref is None:
                raise ValueError("Request part has no artifactRef")
            return self._client.download_artifact(ref)

        def create_stream(**options: Any) -> SessionStream:
            if self._streams is None:
                raise RuntimeError("Session streams need the agent credential and a base_url")
            if running.settled:
                raise RuntimeError(f"exchange {running.exchange_id} has already settled")
            return self._streams.open(
                _StreamHolder(self),
                running.exchange_id,
                cancel_event=running.cancel_event,
                **options,
            )

        return ExchangeContext(
            exchange_id=running.exchange_id,
            request_parts=_request_parts(request_parts),
            cancel_event=running.cancel_event,
            report_status=report_status,
            publish_artifact=publish_artifact,
            download_input_artifact=download_input_artifact,
            create_stream=create_stream,
            sessions=(
                self._sessions_for(self.session_id, running.exchange_id)
                if self._sessions_for is not None
                else SESSIONS_UNAVAILABLE
            ),
        )

    def _publish_artifact(self, running: _Running, artifact: Dict[str, Any]) -> None:
        data = _as_bytes(artifact.get("data"))
        mime_type = artifact.get("mimeType") or _DEFAULT_MIME_TYPE
        if running.settled:
            raise RuntimeError(f"exchange {running.exchange_id} has already settled")
        ref = (
            build_artifact_ref(data=data, mime_type=mime_type, file_name=artifact.get("fileName"))
            if should_inline_artifact(len(data))
            else self._upload_artifact(running, data, mime_type, artifact)
        )
        fields: Dict[str, Any] = {"exchangeId": running.exchange_id, "artifactRef": ref}
        if artifact.get("outputId"):
            fields["outputId"] = artifact["outputId"]
        # Checked and queued together, so an artifact cannot follow its exchange's outcome.
        with self._lock:
            if running.settled:
                return
            sent = self._send(wire.EXCHANGE_ARTIFACT, fields)
        if not sent.result():
            raise RuntimeError(f"artifact publish failed for exchange {running.exchange_id}")

    def _upload_artifact(
        self, running: _Running, data: bytes, mime_type: str, artifact: Dict[str, Any]
    ) -> Any:
        """Uploaded into the session channel; the confirm answers the reference, which this
        instance then publishes."""
        if self._upload is None:
            raise ValueError(
                f"an artifact over {ARTIFACT_INLINE_LIMIT_BYTES} bytes needs a backend base_url "
                "to upload it"
            )
        base_url, agent_auth = self._upload
        result = presigned_upload_flow(
            base_url,
            data,
            role="session-output",
            file_name=artifact.get("fileName") or f"{running.exchange_id}-artifact",
            mime_type=mime_type,
            output_id=artifact.get("outputId"),
            agent_auth=agent_auth,
            session_id=self.session_id,
            exchange_id=running.exchange_id,
        )
        ref = result.get("artifactRef")
        if ref is None:
            raise RuntimeError("confirm-upload returned no artifactRef")
        return ref

    def _apply_policy_refusal(self, exchange_id: str, message: Dict[str, Any]) -> None:
        """Decided in the outbox, as the outcome goes out: every earlier publish of the exchange
        has resolved by then, so a refusal among them is known whichever path settled it. Runs on
        the outbox thread and takes no lock; the set and attribute writes are atomic."""
        self._outcomes_sent[exchange_id] = None
        if len(self._outcomes_sent) > MAX_SETTLED_EXCHANGE_IDS:
            self._outcomes_sent.popitem(last=False)
        refusal = self._policy_refused.pop(exchange_id, None)
        if refusal:
            message["state"] = wire.OUTCOME_FAILED
            message["error"] = refusal
            message.pop("details", None)
        self._last_outcome = message["state"]

    def _send(
        self,
        message_type: str,
        fields: Dict[str, Any],
        finalize: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> "Future[bool]":
        """Publish in call order; ``seq`` is assigned when the publish is requested. ``finalize``
        edits the message on the outbox thread, once every earlier publish has resolved. The
        future resolves True once delivered."""
        with self._lock:
            if self._silenced:
                return _resolved(False)
            self._seq += 1
            message = {
                "type": message_type,
                "protocolVersion": CURRENT_PROTOCOL_VERSION,
                "sessionId": self.session_id,
                "seq": self._seq,
                "ts": int(time.time() * 1000),
                **fields,
            }
            return self._outbox.submit(lambda: self._deliver(message, finalize))

    def _deliver(
        self,
        message: Dict[str, Any],
        finalize: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> bool:
        if finalize is not None:
            finalize(message)
        meta = {"sessionId": self.session_id, "protocolVersion": CURRENT_PROTOCOL_VERSION}
        # A backend notice may have ended the session while this publish waited behind a slow
        # one; one that ends it while this publish is failing cuts the retry wait short.
        if self._silenced:
            return False
        try:
            publish_with_retry(
                lambda: self._client.publish(self._channel, message, meta), self._local_end
            )
        except Exception as exc:
            refusal = policy_refusal_error(exc)
            if refusal:
                # A refusal is final: a retry is refused again and only costs the gate a check.
                exchange_id = message.get("exchangeId")
                # No lock: the outbox thread must never wait on one a caller may hold;
                # the dict write is atomic, and the mark is set before this publish resolves.
                # Once its outcome is out, the exchange is over: a late refusal changes nothing.
                if isinstance(exchange_id, str) and exchange_id not in self._outcomes_sent:
                    # The gate refuses an exchange's publishes with one code: the first stands.
                    self._policy_refused.setdefault(exchange_id, refusal)
                logger.warning(
                    "session publish refused by policy (session %s, %s seq %s)",
                    self.session_id,
                    message["type"],
                    message["seq"],
                )
                return False
            if self._silenced:
                return False
            logger.warning(
                "session publish failed (session %s, %s seq %s): %s",
                self.session_id,
                message["type"],
                message["seq"],
                exc,
            )
            return False
        return True

    def _send_end(self, state: str, reason: str) -> bool:
        """``result`` is the last turn's outcome, the in-flight one included. This publish is
        the only way the creator and the backend learn of the ending, so it is retried until
        it is sent, the backend ends the session, or the instance stops; the client stays."""
        fields: Dict[str, Any] = {"state": state, "reason": reason}

        def with_result(message: Dict[str, Any]) -> None:
            # Read on the outbox thread, after the last outcome's refusal check.
            if self._last_outcome is not None:
                message["result"] = self._last_outcome

        wait_s = 0.0
        while True:
            if wait_s > 0:
                self._local_end.wait(wait_s)
            if self._silenced:
                return False
            if self._send(wire.SESSION_END, dict(fields), with_result).result():
                return True
            logger.warning(
                "session_end publish failed (session %s, %s); retrying", self.session_id, state
            )
            wait_s = min(max(wait_s * 2, END_RETRY_MIN_S), END_RETRY_MAX_S)

    def _run_session_close(self, reason: str) -> None:
        with self._lock:
            if not self._open_returned or self._close_handled:
                return
            self._close_handled = True
        if self._handlers.on_session_close is None:
            return
        try:
            self._handlers.on_session_close(self.ctx, reason)
        except Exception:
            logger.exception("on_session_close raised (session %s)", self.session_id)

    def _cancel_open_timer(self) -> None:
        if self._open_timer is not None:
            self._open_timer.cancel()
            self._open_timer = None

    def _finish(self) -> None:
        with self._lock:
            if self._finished:
                return
            self._finished = True
            self._silenced = True
            self._local_end.set()
            self._cancel_open_timer()
            self._stop_idle_locked()
            self._drop_held_locked()
            if self._current is not None and self._current.deadline is not None:
                self._current.deadline.cancel()
        streams = self._streams
        if streams is not None:
            spawn_daemon(lambda: streams.release_session(self.session_id))
        self._outbox.stop()
        self._on_ended()


class _StreamHolder:
    """The session as its streams see it."""

    def __init__(self, session: ProviderSession) -> None:
        self._session = session
        self.session_id = session.session_id

    @property
    def ended(self) -> bool:
        return self._session._finished

    def send(self, message_type: str, fields: Dict[str, Any]) -> bool:
        return self._session._send(message_type, fields).result()
