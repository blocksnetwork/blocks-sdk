"""Following a live session as its reader: History once, then the channel from the newest
message read."""

from __future__ import annotations

import logging
import threading
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from typing import Any, Callable, List, Optional, Set, Tuple

from .._rate_limit import is_rate_limited, rate_limit_backoff_s, retry_after_of
from . import wire
from ._callbacks import invoke
from .futures import spawn
from .http import is_refusal
from .scheduler import Cancellable, Scheduler
from .session_history import HISTORY_PAGE_TIMEOUT_S, HistoryEntry, fetch_session_history
from .token_schedule import TOKEN_REFRESH_AT, TOKEN_RETRY_MAX_S, TOKEN_RETRY_MIN_S
from .transcript import SessionReadGrant, SessionTranscript, build_transcript

logger = logging.getLogger(__name__)


class TranscriptFollow:
    """A live follow of one session's transcript, returned by
    :meth:`BlocksClient.follow_transcript`.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    @property
    def transcript(self) -> SessionTranscript:
        """The transcript last passed to ``on_update``."""
        raise NotImplementedError

    def close(self) -> None:
        """Stop following and release the reader's connection. Idempotent."""
        raise NotImplementedError


@dataclass(frozen=True)
class FollowDeps:
    mint: Callable[[], SessionReadGrant]
    #: A PubNub client acting as the grant's reader, its token set.
    reader: Callable[[SessionReadGrant], Any]
    scheduler: Scheduler
    #: Seconds, on the scheduler's clock.
    clock: Callable[[], float]


def _entry_key(entry: HistoryEntry) -> Tuple[int, str]:
    return entry[0], entry[1] or ""


def _category(status: Any) -> str:
    category = getattr(status, "category", None)
    name = getattr(category, "name", category)
    return name if isinstance(name, str) else ""


def _release_client(client: Any, listener: Any = None) -> None:
    steps: List[Callable[[], Any]] = [client.unsubscribe_all, client.stop]
    if listener is not None:
        steps.insert(0, lambda: client.remove_listener(listener))
    for step in steps:
        try:
            step()
        except Exception:
            logger.debug("transcript reader release step failed", exc_info=True)


class TranscriptFollower(TranscriptFollow):
    """Each live message refolds all entries through :func:`build_transcript`, so a follow
    reads what ``read_transcript`` would.

    ``_lock`` guards state and is never held while application code runs, so a callback may
    close or destroy anything. ``_delivery`` runs ``on_update`` one call at a time; each
    transcript carries a generation, and one older than the last delivered is dropped, so
    updates arrive in fold order. Network calls run outside both."""

    def __init__(
        self,
        deps: FollowDeps,
        on_update: Callable[[SessionTranscript], None],
        on_error: Optional[Callable[[Exception], None]],
        on_stop: Callable[[], None],
    ) -> None:
        self._deps = deps
        self._on_update = on_update
        self._on_error = on_error
        self._on_stop = on_stop
        self._lock = threading.RLock()
        self._delivery = threading.RLock()
        self._generation = 0
        self._delivered = 0
        self._built: Optional[SessionTranscript] = None
        self._grant: Optional[SessionReadGrant] = None
        self._client: Any = None
        self._listener: Any = None
        self._entries: List[HistoryEntry] = []
        self._keys: Set[Tuple[int, str]] = set()
        self._cursor: Optional[int] = None
        self._current: Optional[SessionTranscript] = None
        self._timer: Optional[Cancellable] = None
        self._catch_up_timer: Optional[Cancellable] = None
        # Where History still has to be read from: set at each connect, cleared once a
        # catch-up lands.
        self._gap_from: Optional[int] = None
        self._catch_up_retry_s = TOKEN_RETRY_MIN_S
        # Only the newest catch-up may clear the gap or re-arm its retry.
        self._catch_up_seq = 0
        # A rate-limited mint holds every renewal, a denial's included, until this time.
        self._not_before = 0.0
        self._retry_s = TOKEN_RETRY_MIN_S
        # The first denial mints at once; a reader denied again before any message backs off.
        self._denied_s = 0.0
        self._renewing = False
        self._stopped = False
        self._ending = False

    @property
    def transcript(self) -> SessionTranscript:
        current = self._current
        if current is None:
            raise RuntimeError("the follow has delivered no transcript yet")
        return current

    def close(self) -> None:
        self._stop()

    def start(self) -> None:
        """Raises as ``read_transcript`` does, and leaves nothing running when it does."""
        grant = self._deps.mint()
        self._raise_if_stopped()
        client = self._deps.reader(grant)
        try:
            # Before History, so an empty channel still subscribes from a point that misses
            # nothing.
            now = spawn(lambda: int(client.time().sync().result), "blocks-session-time")
            try:
                cursor = now.result(timeout=HISTORY_PAGE_TIMEOUT_S)
            except FutureTimeout:
                raise TimeoutError(
                    f"PubNub time did not answer within {HISTORY_PAGE_TIMEOUT_S:g} s"
                ) from None
            history = fetch_session_history(
                client, grant.session_channel, None, lambda: self._stopped
            )
            self._raise_if_stopped()
        except BaseException:
            _release_client(client)
            raise
        with self._lock:
            self._grant = grant
            self._cursor = cursor
            self._add(history)
            first = self._publish(build_transcript(grant, self._entries))
        self._emit(first)
        with self._lock:
            if self._stopped or first[1].state in wire.TERMINAL_STATES:
                _release_client(client)
                # on_update may have called destroy(), which refuses the follow as any
                # destroy() does.
                self._raise_if_stopped()
                self._stop()
                return
            self._subscribe(grant, client)

    def _raise_if_stopped(self) -> None:
        if self._stopped:
            from .errors import SessionError

            raise SessionError("session_canceled", "The follow was closed")

    def _add(self, entries: List[HistoryEntry]) -> bool:
        added = False
        for entry in entries:
            key = _entry_key(entry)
            if key in self._keys:
                continue
            self._keys.add(key)
            out_of_order = bool(self._entries) and entry[0] < self._entries[-1][0]
            self._entries.append(entry)
            if out_of_order:
                self._entries.sort(key=lambda e: e[0])
            if self._cursor is None or entry[0] > self._cursor:
                self._cursor = entry[0]
            added = True
        return added

    def _publish(self, transcript: SessionTranscript) -> Tuple[int, SessionTranscript]:
        """Under the lock: the transcript, numbered for delivery."""
        self._generation += 1
        self._built = transcript
        return self._generation, transcript

    def _emit(self, numbered: Tuple[int, SessionTranscript]) -> None:
        """Outside the lock."""
        generation, transcript = numbered
        with self._delivery:
            with self._lock:
                if self._stopped or generation <= self._delivered:
                    return
                self._delivered = generation
                self._current = transcript
            invoke(self._on_update, transcript)

    def _live(self, client: Any) -> bool:
        return not self._stopped and self._client is client

    def _apply(self, entries: List[HistoryEntry]) -> Optional[Tuple[int, SessionTranscript]]:
        """Under the lock: the transcript to deliver, or ``None``. An end goes to
        :meth:`_finish`, which delivers it once."""
        if not self._add(entries) or self._grant is None:
            return None
        transcript = build_transcript(self._grant, self._entries)
        # A message the fold drops (untrusted, or a sender seq already read) changes nothing.
        if transcript == self._built:
            return None
        if transcript.state in wire.TERMINAL_STATES:
            spawn(self._finish, "blocks-session-follow-finish")
            return None
        return self._publish(transcript)

    def _receive(self, client: Any, entries: List[HistoryEntry]) -> None:
        with self._lock:
            if not self._live(client):
                return
            numbered = self._apply(entries)
        if numbered is not None:
            self._emit(numbered)

    def _subscribe(self, grant: SessionReadGrant, client: Any) -> None:
        """Under the lock."""
        from pubnub.callbacks import SubscribeCallback

        follower = self
        channel = grant.session_channel

        class _Listener(SubscribeCallback):
            def message(self, _pubnub: Any, event: Any) -> None:
                timetoken = getattr(event, "timetoken", None)
                if event.channel != channel or timetoken is None:
                    return
                follower._on_message(
                    client, (int(timetoken), getattr(event, "publisher", None), event.message)
                )

            def presence(self, _pubnub: Any, _event: Any) -> None:
                pass

            def status(self, _pubnub: Any, status: Any) -> None:
                follower._on_status(client, _category(status))

        self._grant = grant
        self._client = client
        self._listener = _Listener()
        client.add_listener(self._listener)
        builder = client.subscribe().channels([channel])
        if self._cursor is not None:
            builder = builder.with_timetoken(self._cursor)
        builder.execute()
        self._renew_in(grant.ttl_minutes * 60 * TOKEN_REFRESH_AT)

    def _on_message(self, client: Any, entry: HistoryEntry) -> None:
        with self._lock:
            if not self._live(client):
                return
            self._denied_s = 0.0
            numbered = self._apply([entry])
        if numbered is not None:
            self._emit(numbered)

    def _on_status(self, client: Any, category: str) -> None:
        with self._lock:
            if not self._live(client):
                return
            # Subscribe catch-up holds only PubNub's last 100 messages, so every connect also
            # reads History.
            if category in ("PNConnectedCategory", "PNReconnectedCategory"):
                self._catch_up(client)
            # A reader's token is not revoked at the end, so a denial is its TTL: mint a
            # fresh one.
            if category == "PNAccessDeniedCategory":
                self._renew_in(self._denied_s)
                self._denied_s = min(
                    max(self._denied_s * 2, TOKEN_RETRY_MIN_S), TOKEN_RETRY_MAX_S
                )

    def _catch_up(self, client: Any) -> None:
        """Under the lock; the read itself runs on its own thread."""
        if self._grant is None:
            return
        if self._gap_from is None:
            self._gap_from = self._cursor
        start, channel = self._gap_from, self._grant.session_channel
        self._catch_up_seq += 1
        seq = self._catch_up_seq
        if self._catch_up_timer is not None:
            self._catch_up_timer.cancel()
            self._catch_up_timer = None

        def read() -> None:
            try:
                entries = fetch_session_history(client, channel, start, lambda: self._stopped)
            except Exception as err:
                with self._lock:
                    if not self._live(client) or seq != self._catch_up_seq:
                        return
                    logger.warning("transcript catch-up failed; retrying: %s", err)
                    delay = self._catch_up_retry_s
                    self._catch_up_retry_s = min(delay * 2, TOKEN_RETRY_MAX_S)
                    self._catch_up_timer = self._deps.scheduler.call_later(
                        delay, lambda: self._retry_catch_up(client)
                    )
                return
            # The gap clears in the same step that folds what closed it, so a reader replaced
            # meanwhile cannot drop the batch after its gap is gone.
            with self._lock:
                if not self._live(client):
                    return
                if seq == self._catch_up_seq:
                    self._gap_from = None
                    self._catch_up_retry_s = TOKEN_RETRY_MIN_S
                numbered = self._apply(entries)
            if numbered is not None:
                self._emit(numbered)

        spawn(read, "blocks-session-follow-catch-up")

    def _retry_catch_up(self, client: Any) -> None:
        with self._lock:
            if self._live(client):
                self._catch_up(client)

    def _release(self) -> None:
        """Under the lock."""
        if self._client is None:
            return
        _release_client(self._client, self._listener)
        self._client = None
        self._listener = None

    def _renew_in(self, delay_s: float) -> None:
        with self._lock:
            if self._stopped:
                return
            if self._timer is not None:
                self._timer.cancel()
            delay = max(delay_s, self._not_before - self._deps.clock(), 0.0)
            self._timer = self._deps.scheduler.call_later(
                delay, lambda: spawn(self._renew, "blocks-session-follow-renew")
            )

    def _renew(self) -> None:
        """A fresh grant binds a fresh reader id, so a renewal moves to a new client from the
        cursor."""
        with self._lock:
            if self._stopped or self._ending or self._renewing:
                return
            self._renewing = True
        retry_in: Optional[float] = None
        try:
            retry_in = self._renew_once()
        finally:
            with self._lock:
                self._renewing = False
        # After the guard clears, so a retry that fires at once is not dropped by it.
        if retry_in is not None:
            self._renew_in(retry_in)

    def _renew_once(self) -> Optional[float]:
        """The delay before the next attempt, when this one failed in transit."""
        try:
            grant = self._deps.mint()
        except Exception as err:
            if self._stopped:
                return None
            if is_refusal(err):
                self._fail(err)
                return None
            logger.warning("session read token renewal failed; retrying: %s", err)
            limited = rate_limit_backoff_s(0, retry_after_of(err)) if is_rate_limited(err) else 0.0
            with self._lock:
                self._not_before = self._deps.clock() + limited
                delay = max(self._retry_s, limited)
                self._retry_s = min(self._retry_s * 2, TOKEN_RETRY_MAX_S)
            return delay
        with self._lock:
            if self._stopped or self._ending:
                return None
            self._not_before = 0.0
            if grant.ended_at is None:
                self._retry_s = TOKEN_RETRY_MIN_S
                self._release()
                self._subscribe(grant, self._deps.reader(grant))
                return None
        self._finish(grant)
        return None

    def _finish(self, minted: Optional[SessionReadGrant] = None) -> None:
        """A live cursor can pass messages its subscriber missed, so the end rereads all
        History before its one delivery."""
        with self._lock:
            if self._ending or self._stopped:
                return
            self._ending = True
            if self._timer is not None:
                self._timer.cancel()
                self._timer = None
            self._release()
            grant = minted if minted is not None else self._grant
            # Under a rate-limit hold the end rereads with the grant it has.
            mint = minted is None and self._deps.clock() >= self._not_before
        if grant is None:
            return
        reader: Any = None
        try:
            if mint:
                grant = self._deps.mint()
            if self._stopped:
                return
            reader = self._deps.reader(grant)
            history = fetch_session_history(
                reader, grant.session_channel, None, lambda: self._stopped
            )
            with self._lock:
                self._add(history)
        except Exception as err:
            if self._stopped:
                return
            # A refused mint included, as in Node: the session has ended, so its end is
            # delivered from what the follow holds rather than reported through on_error.
            logger.warning("final transcript read failed; delivering what was read: %s", err)
        finally:
            if reader is not None:
                _release_client(reader)
        with self._lock:
            if self._stopped:
                return
            self._grant = grant
            final = self._publish(build_transcript(grant, self._entries))
        self._emit(final)
        self._stop()

    def _stop(self) -> None:
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            for timer in (self._timer, self._catch_up_timer):
                if timer is not None:
                    timer.cancel()
            self._timer = self._catch_up_timer = None
            self._release()
        self._on_stop()

    def _fail(self, err: Exception) -> None:
        self._stop()
        if self._on_error is not None:
            invoke(self._on_error, err)
