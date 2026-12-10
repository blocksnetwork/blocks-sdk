"""The instance's session streams: setup over HTTPS, one stream client per stream, and their
ending (SDK contract §8b.14). Node parity: sdks/node/src/runtime/sessions/provider-streams.ts."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import threading
import time
import uuid
from concurrent.futures import TimeoutError as FutureTimeout
from dataclasses import dataclass
from decimal import Decimal
from typing import Any, Callable, Dict, List, Mapping, Optional, Protocol, Set, Tuple, Union
from urllib.parse import quote

from ..agent_auth import _HttpError
from ..stream.stream_client import StreamClient
from ..stream.validate import validate_stream_id
from . import wire
from .errors import SessionError, session_error_from_response
from .futures import spawn
from .scheduler import Scheduler

logger = logging.getLogger(__name__)

# As a task's create_stream(): the consumer subscribes on stream_started meanwhile.
SUBSCRIBE_GRACE_S = 1.0
REQUEST_TIMEOUT_S = 10.0
# The end call revokes the consumer's token too, so it waits out the consumer's first token
# fetch and drain; the session's end revokes the tokens anyway if it comes first.
END_CALL_DELAY_S = 30.0
MAX_STREAM_ID_BYTES = 92
_PARAMS_HASH_LENGTH = 16
_PRODUCER_SUFFIX_LENGTH = 8
_CANCEL_POLL_S = 0.05

StreamParams = Mapping[str, Union[str, int, float, bool]]


@dataclass(frozen=True)
class StreamGrant:
    """The answer of ``POST /api/v1/provider/sessions/{sessionId}/streams``."""

    stream_id: str
    channel: str
    token: str
    ttl_minutes: float
    direction: str
    format: str
    affinity: str


class StreamSetupApi(Protocol):
    def set_up(
        self,
        session_id: str,
        body: Dict[str, Any],
        cancel_event: Optional[threading.Event] = None,
    ) -> StreamGrant: ...

    def end(self, session_id: str, stream_id: str, instance_id: str) -> None: ...


class StreamHolderSession(Protocol):
    session_id: str

    @property
    def ended(self) -> bool:
        """True once the session has ended; a setup answered after that is undone."""
        ...

    def send(self, message_type: str, fields: Dict[str, Any]) -> bool: ...


def _refusal_of(status: int, body: Any) -> SessionError:
    """A refusal keeps the backend's code, as documented, inside the SessionError hierarchy."""
    parsed = body if isinstance(body, dict) else {}
    code, message = parsed.get("code"), parsed.get("error")
    typed = session_error_from_response(code, message)
    if typed is not None:
        return typed
    name = code if isinstance(code, str) and code else "stream_setup_failed"
    return SessionError(name, f"stream setup refused: {status} {name}")


def _bounded(call: Callable[[], Any], cancel_event: Optional[threading.Event]) -> Any:
    """Run ``call`` under the request deadline and the exchange's cancel; the whole call races
    them, an auth refresh inside it included."""
    done = spawn(call, "blocks-session-stream-call")
    deadline = time.monotonic() + REQUEST_TIMEOUT_S
    while True:
        if cancel_event is not None and cancel_event.is_set():
            raise RuntimeError("stream setup canceled")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"stream call did not answer within {REQUEST_TIMEOUT_S:g} s")
        try:
            return done.result(timeout=min(remaining, _CANCEL_POLL_S))
        except FutureTimeout:
            continue


def _grant_of(body: Any) -> StreamGrant:
    value = body if isinstance(body, dict) else {}
    try:
        return StreamGrant(
            stream_id=value["streamId"],
            channel=value["channel"],
            token=value["token"],
            ttl_minutes=value["ttlMinutes"],
            direction=value["direction"],
            format=value["format"],
            affinity=value["affinity"],
        )
    except KeyError as err:
        raise SessionError("stream_setup_failed", f"stream setup answer has no {err}") from None


class HttpStreamSetupApi:
    """The setup and end calls, under the agent's runtime credential."""

    def __init__(self, agent_auth: Any, base_url: str) -> None:
        self._agent_auth = agent_auth
        self._base_url = base_url.rstrip("/")

    def _streams(self, session_id: str) -> str:
        return f"{self._base_url}/api/v1/provider/sessions/{quote(session_id, safe='')}/streams"

    def _post(self, url: str, body: Dict[str, Any], cancel_event: Optional[threading.Event]) -> Any:
        def call() -> Any:
            try:
                data, _status = self._agent_auth.authenticated_request(
                    url,
                    method="POST",
                    body=json.dumps(body).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
            except _HttpError as exc:
                raise _refusal_of(exc.status, exc.body) from exc
            return data

        return _bounded(call, cancel_event)

    def set_up(
        self,
        session_id: str,
        body: Dict[str, Any],
        cancel_event: Optional[threading.Event] = None,
    ) -> StreamGrant:
        return _grant_of(self._post(self._streams(session_id), body, cancel_event))

    def end(self, session_id: str, stream_id: str, instance_id: str) -> None:
        url = f"{self._streams(session_id)}/{quote(stream_id, safe='')}/end"
        self._post(url, {"instanceId": instance_id}, None)


# -- Shared stream ids: hashed as Node's JSON.stringify writes them, so both SDKs agree --------


def _js_number(value: Union[int, float]) -> str:
    if isinstance(value, int):
        return str(value)
    if not math.isfinite(value):
        return "null"
    # Below 2**53 every integer is exact; above it Node prints the shortest round-trip digits.
    if value == int(value) and abs(value) < 2**53:
        return str(int(value))
    if value == int(value) and abs(value) < 1e21:
        return str(int(Decimal(repr(value))))
    if abs(value) >= 1e21 or abs(value) < 1e-6:
        mantissa, exponent = repr(value).split("e")
        return f"{mantissa}e{'-' if exponent.startswith('-') else '+'}{exponent.lstrip('+-').lstrip('0')}"
    return format(Decimal(repr(value)), "f")


def _js_json(value: Any) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    if isinstance(value, (int, float)):
        return _js_number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(_js_json(item) for item in value) + "]"
    raise TypeError(f"stream params values must be strings, numbers or booleans, not {value!r}")


def _canonical_params(params: StreamParams) -> str:
    # JavaScript sorts keys by UTF-16 code unit, which UTF-16BE bytes order the same way.
    keys = sorted(params, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
    return _js_json([[key, params[key]] for key in keys])


def _params_hash(scope: List[str], params: StreamParams) -> str:
    """SHA-256 over the scope ids and the canonical params, base64url, cut to 16 characters."""
    digest = hashlib.sha256(_js_json([*scope, _canonical_params(params)]).encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii")[:_PARAMS_HASH_LENGTH]


def _producer_suffix() -> str:
    """A shared stream reopened after its producer ended gets a new channel: reusing the old
    one would replay its cached messages under the sequence numbers the new one restarts."""
    return uuid.uuid4().hex[:_PRODUCER_SUFFIX_LENGTH]


def shared_stream_base(
    declared_stream: str,
    params: Optional[StreamParams],
    instance_id: str,
    session_id: str,
) -> str:
    """One base per instance, session, declared key and params: exchanges of one session asking
    for ``quotes`` with the same symbols share it; other symbols, another session or another
    instance never do."""
    base = f"{declared_stream}-{_params_hash([instance_id, session_id], params or {})}"
    try:
        validate_stream_id(f"{base}-{_producer_suffix()}")
    except ValueError:
        raise ValueError(
            f'declared stream "{declared_stream}" cannot name a shared stream: with its hash the '
            f'stream id must be at most {MAX_STREAM_ID_BYTES} letters, digits, "-" or "_"'
        ) from None
    return base


def _card_streams(card: Any) -> Dict[str, Any]:
    streams = card.get("streams") if isinstance(card, dict) else getattr(card, "streams", None)
    return streams if isinstance(streams, dict) else {}


def _resolve_declared(
    card_streams: Dict[str, Any], declared_stream: Optional[str]
) -> Tuple[str, str]:
    keys = list(card_streams)
    key = declared_stream if declared_stream is not None else (keys[0] if len(keys) == 1 else None)
    if key is None or key not in card_streams:
        raise ValueError(
            f"create_stream needs declared_stream; the card declares: {', '.join(keys) or 'none'}"
            if declared_stream is None
            else f'declared stream "{declared_stream}" is not on the card'
        )
    declared = card_streams[key]
    affinity = declared.get("affinity") if isinstance(declared, dict) else None
    return key, "shared" if affinity == "shared" else "dedicated"


class _Hold:
    """One exchange's hold on a stream. Compared by identity: two holds are never equal."""

    def __init__(self, exchange_id: str, failures_before: int) -> None:
        self.exchange_id = exchange_id
        # The client's publish failures when the hold began; only later ones are this hold's.
        self.failures_before = failures_before


class _StreamEntry:
    """One stream client of one session, held by every exchange of that session that opened
    it. Its token is the first setup's: every setup's token is bound to the same session and
    instance."""

    def __init__(
        self,
        session: StreamHolderSession,
        stream_id: str,
        client: StreamClient,
        base: Optional[str],
    ) -> None:
        self.session = session
        self.stream_id = stream_id
        self.client = client
        self.base = base
        self.holds: List[_Hold] = []
        # The exchange of each join whose setup call is in flight; the client outlives its last
        # hold until they settle.
        self.joining: List[str] = []
        # An exchange's end its in-flight join now announces, as the earliest failures_before of
        # its ended holds.
        self.owed_ends: Dict[str, int] = {}
        self.ended = False
        # Set only when the producer lost the stream; a clean teardown also sets ended.
        self.lost = False


class SessionStream:
    """An outbound stream opened from an exchange; it outlives the exchange and ends with its
    session.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    def __init__(
        self,
        stream_id: str,
        channel: str,
        format: str,
        write: Callable[[Any], None],
        end: Callable[[], None],
    ) -> None:
        self.stream_id = stream_id
        self.channel = channel
        self.format = format
        self._write = write
        self._end = end

    def write(self, data: Any) -> None:
        """As a task stream's ``write()``: bytes or str on a bytes stream, any JSON on an
        events one."""
        self._write(data)

    def end(self) -> None:
        """Flush, end the stream and tell the consumer (``stream_ended``). Idempotent."""
        self._end()


def _spawn_daemon(fn: Callable[[], None]) -> None:
    def run() -> None:
        try:
            fn()
        except Exception:
            logger.exception("session stream worker raised")

    threading.Thread(target=run, name="blocks-session-stream", daemon=True).start()


class ProviderStreams:
    """The instance's session streams. A shared stream is shared within its session only;
    shared streams across sessions or instances are not served in this release.

    ``_lock`` is never held across a setup call, a flush, a client end or a session publish."""

    def __init__(
        self,
        *,
        api: StreamSetupApi,
        instance_id: str,
        agent_name: str,
        card: Any,
        keys: Callable[[], Tuple[str, str]],
        scheduler: Scheduler,
        subscribe_grace_s: float = SUBSCRIBE_GRACE_S,
        end_call_delay_s: float = END_CALL_DELAY_S,
    ) -> None:
        self._api = api
        self._instance_id = instance_id
        self._agent_name = agent_name
        self._card_streams = _card_streams(card)
        # (publish_key, subscribe_key) of the keyset the instance is on now.
        self._keys = keys
        self._scheduler = scheduler
        self._subscribe_grace_s = subscribe_grace_s
        self._end_call_delay_s = end_call_delay_s
        self._lock = threading.Lock()
        # The live shared stream of each "{sessionId}/{base}".
        self._shared: Dict[str, _StreamEntry] = {}
        # Shared streams whose first setup is in flight, set when it settles.
        self._reserving: Dict[str, threading.Event] = {}
        self._entries: Set[_StreamEntry] = set()

    def open(
        self,
        session: StreamHolderSession,
        exchange_id: str,
        *,
        declared_stream: Optional[str] = None,
        params: Optional[StreamParams] = None,
        metadata: Optional[Dict[str, Any]] = None,
        cancel_event: Optional[threading.Event] = None,
    ) -> SessionStream:
        session_id = session.session_id
        key, affinity = _resolve_declared(self._card_streams, declared_stream)
        base = (
            shared_stream_base(key, params, self._instance_id, session_id)
            if affinity == "shared"
            else None
        )
        shared_key = f"{session_id}/{base}" if base is not None else None
        live, stream_id = self._claim(shared_key, base, exchange_id, cancel_event)
        try:
            return self._open(
                session, exchange_id, key, live, stream_id, base, metadata, cancel_event
            )
        finally:
            if live is None and shared_key is not None:
                with self._lock:
                    self._reserving.pop(shared_key).set()

    def _claim(
        self,
        shared_key: Optional[str],
        base: Optional[str],
        exchange_id: str,
        cancel_event: Optional[threading.Event],
    ) -> Tuple[Optional[_StreamEntry], str]:
        """Join the session's live producer of a shared stream, or reserve its first setup so
        a concurrent open of the same stream waits for it instead of making a second one."""
        while True:
            with self._lock:
                live = self._shared.get(shared_key) if shared_key is not None else None
                if live is not None:
                    live.joining.append(exchange_id)
                    return live, live.stream_id
                pending = self._reserving.get(shared_key) if shared_key is not None else None
                if pending is None:
                    if shared_key is not None:
                        self._reserving[shared_key] = threading.Event()
                    stream_id = str(uuid.uuid4()) if base is None else f"{base}-{_producer_suffix()}"
                    return None, stream_id
            while not pending.wait(_CANCEL_POLL_S):
                if cancel_event is not None and cancel_event.is_set():
                    raise SessionError("stream_setup_failed", "stream setup canceled")

    def _open(
        self,
        session: StreamHolderSession,
        exchange_id: str,
        key: str,
        live: Optional[_StreamEntry],
        stream_id: str,
        base: Optional[str],
        metadata: Optional[Dict[str, Any]],
        cancel_event: Optional[threading.Event],
    ) -> SessionStream:
        session_id = session.session_id
        body: Dict[str, Any] = {
            "instanceId": self._instance_id,
            "exchangeId": exchange_id,
            "streamId": stream_id,
            "declaredStream": key,
        }
        if metadata:
            body["metadata"] = metadata
        try:
            grant = self._api.set_up(session_id, body, cancel_event)
        except Exception as err:
            if live is not None:
                self._leave_join(live, exchange_id)
            else:
                # A cancel or deadline may land after the backend granted and announced it.
                self._end_call(session, stream_id)
            if isinstance(err, SessionError):
                raise
            raise SessionError(
                "stream_setup_failed", f"stream setup did not complete: {err}"
            ) from err
        if session.ended:
            if live is not None:
                self._leave_join(live, exchange_id)
            else:
                self._end_call(session, stream_id, 0)
            raise SessionError("session_ended", f"session {session_id} ended during stream setup")
        lost = False
        if live is not None:
            with self._lock:
                lost = live.ended
                if lost:
                    live.joining.remove(exchange_id)
                    live.owed_ends.pop(exchange_id, None)
        if lost:
            # The producer was lost while this exchange joined; the caller may open it again.
            session.send(
                wire.STREAM_FAILED,
                {"exchangeId": exchange_id, "streamId": stream_id, "reason": wire.PRODUCER_LOST},
            )
            self._end_call(session, stream_id)
            raise SessionError("stream_failed", f"stream {stream_id} lost its producer during setup")
        entry = live if live is not None else self._create_entry(session, grant, base)
        with self._lock:
            if live is not None:
                live.joining.remove(exchange_id)
            owed = entry.owed_ends.pop(exchange_id, None)
            failures = entry.client.publish_failures
            hold = _Hold(exchange_id, failures if owed is None else min(failures, owed))
            entry.holds.append(hold)
        # The session may have ended after the check above, its cleanup missing this producer.
        if session.ended:
            with self._lock:
                entry.holds = [h for h in entry.holds if h is not hold]
                orphaned = not entry.holds and not entry.joining
            if orphaned:
                self._finish(entry)
                self._end_call(session, stream_id, 0)
            raise SessionError("session_ended", f"session {session_id} ended during stream setup")
        if live is None and self._subscribe_grace_s > 0:
            time.sleep(self._subscribe_grace_s)

        def write(data: Any) -> None:
            with self._lock:
                held = any(h is hold for h in entry.holds)
            if not held:
                raise RuntimeError(f"stream {stream_id} has ended")
            entry.client.write(data)

        return SessionStream(
            stream_id,
            grant.channel,
            grant.format,
            write,
            lambda: self._end_hold(entry, hold),
        )

    def release_session(self, session_id: str) -> None:
        """End every stream the session holds, without a ``stream_ended``: the session's end
        covers them."""
        with self._lock:
            ending = [e for e in self._entries if e.session.session_id == session_id]
        for entry in ending:
            self._finish(entry)

    def _lose(self, entry: _StreamEntry) -> None:
        """The producer lost its stream: each exchange holding it learns it failed."""
        with self._lock:
            holds, entry.holds = entry.holds, []
            entry.lost = True
        self._finish(entry, end_marker=False)
        for hold in holds:
            entry.session.send(
                wire.STREAM_FAILED,
                {
                    "exchangeId": hold.exchange_id,
                    "streamId": entry.stream_id,
                    "reason": wire.PRODUCER_LOST,
                },
            )
        self._end_call(entry.session, entry.stream_id)

    def _create_entry(
        self, session: StreamHolderSession, grant: StreamGrant, base: Optional[str]
    ) -> _StreamEntry:
        publish_key, subscribe_key = self._keys()
        client = StreamClient(
            subscribe_key=subscribe_key,
            publish_key=publish_key,
            token=grant.token,
            agent_name=self._agent_name,
            stream_id=grant.stream_id,
            channel=grant.channel,
            format=grant.format,
            direction="outbound",
            affinity=grant.affinity,
            user_id=self._instance_id,
        )
        entry = _StreamEntry(session, grant.stream_id, client, base)

        def on_error(err: Any) -> None:
            # Off the PubNub thread: losing the stream publishes and waits.
            if getattr(err, "fatal", False):
                _spawn_daemon(lambda: self._lose(entry))

        client.on_error(on_error)
        with self._lock:
            self._entries.add(entry)
            if base is not None:
                self._shared[f"{session.session_id}/{base}"] = entry
        return entry

    def _end_hold(self, entry: _StreamEntry, hold: _Hold) -> None:
        with self._lock:
            if not any(h is hold for h in entry.holds):
                return
            entry.holds = [h for h in entry.holds if h is not hold]
            handed_on = self._hand_end_to_sibling_locked(
                entry, hold.exchange_id, hold.failures_before
            )
        entry.client.flush()
        # Checked after the flush too: the exchange may have acquired the stream again meanwhile.
        with self._lock:
            if handed_on or self._hand_over_locked(entry, hold.exchange_id, hold.failures_before):
                return
        self._announce_end(entry, hold.exchange_id, hold.failures_before)

    @staticmethod
    def _hand_end_to_sibling_locked(
        entry: _StreamEntry, exchange_id: str, failures_before: int
    ) -> bool:
        sibling = next((h for h in entry.holds if h.exchange_id == exchange_id), None)
        if sibling is None:
            return False
        sibling.failures_before = min(sibling.failures_before, failures_before)
        return True

    @classmethod
    def _hand_over_locked(cls, entry: _StreamEntry, exchange_id: str, failures_before: int) -> bool:
        """The consumer keys a stream by exchange, so the exchange's last hold or join announces
        its end; the one left carries any loss of the ended hold."""
        if cls._hand_end_to_sibling_locked(entry, exchange_id, failures_before):
            return True
        if exchange_id not in entry.joining:
            return False
        owed = entry.owed_ends.get(exchange_id, failures_before)
        entry.owed_ends[exchange_id] = min(owed, failures_before)
        return True

    def _announce_end(self, entry: _StreamEntry, exchange_id: str, failures_before: int) -> None:
        with self._lock:
            keep = bool(entry.holds) or bool(entry.joining)
            failed = entry.lost or entry.client.publish_failures > failures_before
        if not keep:
            # A clean end marker would complete the consumer's read before it learns of the loss.
            self._finish(entry, end_marker=not failed)
        fields: Dict[str, Any] = {"exchangeId": exchange_id, "streamId": entry.stream_id}
        if failed:
            fields["reason"] = wire.PRODUCER_LOST
        entry.session.send(wire.STREAM_FAILED if failed else wire.STREAM_ENDED, fields)
        if entry.ended:
            self._end_call(entry.session, entry.stream_id)

    def _leave_join(self, entry: _StreamEntry, exchange_id: str) -> None:
        """A join whose setup failed: it announces the end it owes, and the client ends if
        nothing else holds it."""
        with self._lock:
            entry.joining.remove(exchange_id)
            owed = entry.owed_ends.pop(exchange_id, None)
            if owed is not None and self._hand_over_locked(entry, exchange_id, owed):
                return
            finish = not entry.holds and not entry.joining and not entry.ended
        if owed is not None:
            self._announce_end(entry, exchange_id, owed)
            return
        if finish:
            self._finish(entry)
            self._end_call(entry.session, entry.stream_id)

    def _finish(self, entry: _StreamEntry, end_marker: bool = True) -> None:
        with self._lock:
            if entry.ended:
                return
            entry.ended = True
            self._entries.discard(entry)
            key = f"{entry.session.session_id}/{entry.base}"
            if entry.base is not None and self._shared.get(key) is entry:
                del self._shared[key]
        try:
            if end_marker:
                entry.client.end()
            else:
                entry.client._end(publish_end_marker=False)
        except Exception:
            logger.warning("session stream client end failed", exc_info=True)

    def _end_call(
        self, session: StreamHolderSession, stream_id: str, delay_s: Optional[float] = None
    ) -> None:
        """Revokes the stream's tokens once its consumer has fetched and drained. A reopen after
        its producer ended gets a new stream id, so nothing can still need these tokens."""

        def call() -> None:
            try:
                self._api.end(session.session_id, stream_id, self._instance_id)
            except Exception as err:
                logger.warning(
                    "stream end call failed; the session end revokes its tokens (session %s): %s",
                    session.session_id,
                    err,
                )

        delay = self._end_call_delay_s if delay_s is None else delay_s
        if delay <= 0:
            _spawn_daemon(call)
        else:
            self._scheduler.call_later(delay, lambda: _spawn_daemon(call))
