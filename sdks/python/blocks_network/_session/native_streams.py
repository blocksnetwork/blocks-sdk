"""The consumer's reading side of the streams an agent opens from a session exchange (SDK
contract §8b.14). Node parity: sdks/node/src/runtime/sessions/native-streams.ts."""

from __future__ import annotations

import logging
import random
import threading
import time
from collections import OrderedDict
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from .._rate_limit import retry_after_of
from ..stream.stream_client import StreamClient
from .errors import STREAM_NOT_FOUND, SessionError, SessionStreamError
from .futures import spawn
from .http import is_refusal
from .scheduler import Cancellable, Scheduler
from .token_schedule import TOKEN_REFRESH_AT

logger = logging.getLogger(__name__)

STREAM_TOKEN_BUDGET_S = 10.0
# A shared stream has no stream_end marker: stream_ended ends it after the reorder wait.
DRAIN_S = 0.75
# A dedicated stream ends on its stream_end marker; stream_ended stops it if the marker never comes.
END_MARKER_WAIT_S = 5.0
MAX_TRACKED_EXCHANGES = 256
_BACKOFF_INITIAL_S = 0.25
_BACKOFF_CAP_S = 4.0
_STOP_POLL_S = 0.05

ACCESS_LOST = "stream_access_lost"
CREDENTIALS_UNAVAILABLE = "stream_credentials_unavailable"
KEYS_UNAVAILABLE = "stream_keys_unavailable"


@dataclass(frozen=True)
class NativeStreamStarted:
    exchange_id: str
    stream_id: str
    format: str
    affinity: str
    declared_stream: Optional[str] = None
    metadata: Optional[Dict[str, Any]] = None


@dataclass(frozen=True)
class NativeStreamCredentials:
    stream_id: str
    channel: str
    token: str
    ttl_minutes: float


@dataclass(frozen=True)
class NativeStreamsHost:
    session_id: str
    consumer_transport_uuid: str
    # (subscribe_key, publish_key); None when the client has no keyset to read streams on.
    keys: Optional[Tuple[str, str]]
    fetch_token: Callable[[str], NativeStreamCredentials]
    scheduler: Scheduler


class _Stopped(Exception):
    """The reader stopped while its token was being fetched."""


def _retryable(err: BaseException) -> bool:
    """A failure in transit, or a stream the backend has not recorded yet."""
    return not is_refusal(err) or (isinstance(err, SessionError) and err.code == STREAM_NOT_FOUND)


class SessionStreamReader:
    """One stream an agent opened from an exchange, as :meth:`Exchange.on_stream` hands it
    over. Iterate one of :meth:`bytes` or :meth:`events`, once.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    stream_id: str
    format: str
    declared_stream: Optional[str]
    metadata: Optional[Dict[str, Any]]

    def __init__(
        self,
        host: NativeStreamsHost,
        started: NativeStreamStarted,
        on_done: Callable[[], None],
        on_read: Callable[[], None],
    ) -> None:
        self.stream_id = started.stream_id
        self.format = started.format
        self.declared_stream = started.declared_stream
        self.metadata = started.metadata
        self._host = host
        self._started = started
        self._on_done = on_done
        self._on_read = on_read
        self._lock = threading.Lock()
        self._stopped = False
        self._stop_event = threading.Event()
        self._iterated = False
        self._failure: Optional[BaseException] = None
        self._client: Any = None
        self._refresh_timer: Optional[Cancellable] = None
        self._ready = threading.Event()
        self._after_ready: List[Callable[[], None]] = []

    @property
    def _done(self) -> bool:
        return self._stopped

    @property
    def _read(self) -> bool:
        """Its output has been handed to an iterator, which drains it."""
        return self._iterated

    def bytes(self) -> Iterator[bytes]:
        """Decoded bytes, for a ``bytes`` stream."""
        return self._iterate(lambda client: client.bytes())

    def events(self) -> Iterator[Any]:
        """Events, for an ``events`` stream."""
        return self._iterate(lambda client: client.events())

    def stop(self) -> None:
        """Stop reading; the session stays open. Idempotent."""
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            timer, self._refresh_timer = self._refresh_timer, None
        self._stop_event.set()
        if timer is not None:
            timer.cancel()
        self._ready.wait()
        if self._client is not None:
            try:
                self._client.end()
            except Exception:
                logger.debug("session stream client end failed", exc_info=True)
        self._on_done()

    def _begin(self) -> None:
        spawn(self._run_start, "blocks-session-stream-start")

    def _ended(self) -> None:
        """The wait runs from the later of stream_ended and the client's start, so a slow first
        token fetch still delivers."""
        wait = DRAIN_S if self._started.affinity == "shared" else END_MARKER_WAIT_S
        self._when_ready(
            lambda: self._host.scheduler.call_later(
                wait, lambda: spawn(self.stop, "blocks-session-stream-stop")
            )
        )

    def _failed(self, reason: str) -> None:
        with self._lock:
            if self._failure is None:
                self._failure = SessionStreamError(reason, "failed")
        spawn(self.stop, "blocks-session-stream-stop")

    def _iterate(self, read: Callable[[Any], Iterator[Any]]) -> Iterator[Any]:
        self._iterated = True
        self._on_read()
        self._ready.wait()
        if self._client is not None:
            yield from read(self._client)
        if self._failure is not None:
            raise self._failure

    def _when_ready(self, callback: Callable[[], None]) -> None:
        with self._lock:
            if not self._ready.is_set():
                self._after_ready.append(callback)
                return
        callback()

    def _run_start(self) -> None:
        failed = False
        try:
            self._start()
        except _Stopped:
            pass
        except Exception as err:
            failed = True
            with self._lock:
                # A failure the stream already reported wins over the one its startup hit.
                if self._failure is None:
                    self._failure = err
                self._stopped = True
        with self._lock:
            self._ready.set()
            callbacks, self._after_ready = self._after_ready, []
        for callback in callbacks:
            callback()
        if failed:
            self._on_done()

    def _start(self) -> None:
        keys = self._host.keys
        if keys is None:
            raise SessionStreamError(KEYS_UNAVAILABLE, "failed")
        credentials = self._fetch()
        if self._stopped:
            return
        subscribe_key, publish_key = keys
        client = StreamClient(
            subscribe_key=subscribe_key,
            publish_key=publish_key,
            token=credentials.token,
            agent_name="session",
            stream_id=credentials.stream_id,
            channel=credentials.channel,
            format=self._started.format,
            direction="inbound",
            affinity=self._started.affinity,
            user_id=self._host.consumer_transport_uuid,
        )

        # The client ends itself on a fatal error; iteration then raises instead of ending clean.
        def on_error(err: Any) -> None:
            if getattr(err, "fatal", False):
                self._failed(ACCESS_LOST)

        client.on_error(on_error)
        self._client = client
        self._schedule_refresh(credentials.ttl_minutes)

    def _fetch(self) -> NativeStreamCredentials:
        until = time.monotonic() + STREAM_TOKEN_BUDGET_S
        attempt = 0
        while True:
            if self._stopped:
                raise _Stopped()
            try:
                return self._attempt(until)
            except _Stopped:
                raise
            except Exception as err:
                remaining = until - time.monotonic()
                asked = retry_after_of(err) or 0.0
                # A wait the server asks past the budget cannot be honored, so the failure is final.
                if not _retryable(err) or remaining <= 0 or asked > remaining:
                    raise SessionStreamError(CREDENTIALS_UNAVAILABLE, "failed") from err
                # Jitter for spreading retries, not security.
                backoff = random.random() * min(_BACKOFF_CAP_S, _BACKOFF_INITIAL_S * 2**attempt)  # nosec B311
                self._stop_event.wait(min(max(backoff, asked), remaining))
                attempt += 1

    def _attempt(self, until: float) -> NativeStreamCredentials:
        """One token request, abandoned at the budget's end or as soon as the reader stops."""
        pending = spawn(
            lambda: self._host.fetch_token(self.stream_id), "blocks-session-stream-token"
        )
        while True:
            remaining = until - time.monotonic()
            if remaining <= 0:
                raise SessionStreamError(CREDENTIALS_UNAVAILABLE, "failed")
            try:
                return pending.result(timeout=min(remaining, _STOP_POLL_S))
            except FutureTimeout:
                if self._stopped:
                    raise _Stopped() from None

    def _schedule_refresh(self, ttl_minutes: float) -> None:
        with self._lock:
            if self._stopped:
                return
            self._refresh_timer = self._host.scheduler.call_later(
                ttl_minutes * 60 * TOKEN_REFRESH_AT, self._refresh
            )

    def _refresh(self) -> None:
        if self._stopped:
            return
        try:
            credentials = self._fetch()
        except Exception as err:
            if self._stopped:
                return
            logger.warning(
                "stream token refresh failed; ending the stream (session %s, stream %s): %s",
                self._host.session_id,
                self.stream_id,
                err,
            )
            self._failed(CREDENTIALS_UNAVAILABLE)
            return
        if self._stopped:
            return
        self._client.set_token(credentials.token)
        self._schedule_refresh(credentials.ttl_minutes)


StreamKey = Tuple[str, str]


class NativeStreams:
    """The readers of one consumer session, keyed by (exchange_id, stream_id)."""

    def __init__(self, host: NativeStreamsHost) -> None:
        self._host = host
        self._lock = threading.Lock()
        self._by_exchange: "OrderedDict[str, List[SessionStreamReader]]" = OrderedDict()
        self._by_stream: Dict[StreamKey, SessionStreamReader] = {}
        self._listeners: "OrderedDict[str, List[Callable[[SessionStreamReader], None]]]" = (
            OrderedDict()
        )
        self._over = False

    def on_stream(
        self, exchange_id: str, callback: Callable[[SessionStreamReader], None]
    ) -> Callable[[], None]:
        with self._lock:
            self._listeners.setdefault(exchange_id, []).append(callback)
            self._evict_oldest()
            readers = list(self._by_exchange.get(exchange_id, []))
        for reader in readers:
            callback(reader)

        def unsubscribe() -> None:
            with self._lock:
                listeners = self._listeners.get(exchange_id)
                if listeners is not None and callback in listeners:
                    listeners.remove(callback)

        return unsubscribe

    def started(self, started: NativeStreamStarted) -> None:
        key = (started.exchange_id, started.stream_id)
        with self._lock:
            if self._over or key in self._by_stream:
                return
            reader: SessionStreamReader

            def done() -> None:
                with self._lock:
                    if self._by_stream.get(key) is reader:
                        del self._by_stream[key]
                    self._retire_if_spent_locked(started.exchange_id, reader)

            def read() -> None:
                with self._lock:
                    self._retire_if_spent_locked(started.exchange_id, reader)

            reader = SessionStreamReader(self._host, started, done, read)
            self._by_stream[key] = reader
            # A reader stays for a late on_stream() until it has finished and been read.
            self._by_exchange.setdefault(started.exchange_id, []).append(reader)
            self._evict_oldest()
            listeners = list(self._listeners.get(started.exchange_id, []))
        reader._begin()
        if listeners:
            # Off the receive thread: a callback that reads the stream must not stall the session.
            spawn(lambda: self._hand_over(reader, listeners), "blocks-session-stream-callback")

    @staticmethod
    def _hand_over(
        reader: SessionStreamReader, listeners: List[Callable[[SessionStreamReader], None]]
    ) -> None:
        for callback in listeners:
            try:
                callback(reader)
            except Exception:
                logger.exception("on_stream callback raised")

    def ended(self, exchange_id: str, stream_id: str) -> None:
        with self._lock:
            reader = self._by_stream.get((exchange_id, stream_id))
        if reader is not None:
            reader._ended()

    def failed(self, exchange_id: str, stream_id: str, reason: str) -> None:
        with self._lock:
            reader = self._by_stream.get((exchange_id, stream_id))
        if reader is not None:
            reader._failed(reason)

    def session_ended(self) -> None:
        with self._lock:
            self._over = True
            readers = list(self._by_stream.values())
        for reader in readers:
            spawn(reader.stop, "blocks-session-stream-stop")

    def _retire_if_spent_locked(self, exchange_id: str, reader: SessionStreamReader) -> None:
        if not reader._done or not reader._read:
            return
        readers = self._by_exchange.get(exchange_id)
        if readers is None:
            return
        left = [r for r in readers if r is not reader]
        if left:
            self._by_exchange[exchange_id] = left
        else:
            del self._by_exchange[exchange_id]

    def _evict_oldest(self) -> None:
        for tracked in (self._by_exchange, self._listeners):
            while len(tracked) > MAX_TRACKED_EXCHANGES:
                tracked.popitem(last=False)
