"""The consumer client for sessions: open a session with an agent, or make one call."""

from __future__ import annotations

import logging
import random
import threading
import time
from concurrent.futures import Future
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Callable, Dict, Iterable, List, Optional, Set, Tuple, Union, cast

from .._consumer_endpoints import resolve_consumer_endpoints
from ..protocol_version import CURRENT_PROTOCOL_VERSION
from ..pubnub_client import create_pubnub_client
from . import wire
from .errors import ALREADY_OPEN, SessionAgentBusyError, SessionError
from .futures import spawn
from .http import OpenedSession, SessionHttp, SessionParent
from .provider_types import ExchangeSessions
from .publish_retry import publish_with_retry
from .session_history import fetch_session_history
from .session_list import SessionListPage, list_sessions_query
from .transcript import SessionReadGrant, SessionTranscript, build_transcript
from .transcript_follow import FollowDeps, TranscriptFollow, TranscriptFollower
from .scheduler import Scheduler, ThreadingScheduler
from .session import (
    SESSION_READY_TIMEOUT_S,
    Exchange,
    ExchangeOutcome,
    ReadyDeadline,
    Session,
    SessionInput,
    SessionLifecycle,
    SessionTransport,
    ready_deadline,
    ready_timeout_error,
    session_idle_timeout,
    to_request_parts,
)

logger = logging.getLogger(__name__)

_CREATE = "BlocksClient.create()"
MAX_IDEMPOTENCY_KEY_LENGTH = 256
# How long an open every instance is too full for waits before each retry, each ±20%.
# How long a list call waits for the backend, authentication included; Node's LIST_TIMEOUT_MS.
LIST_TIMEOUT_S = 30.0
# How long a read-token mint waits, authentication included; Node's READ_TOKEN_TIMEOUT_MS.
READ_TOKEN_TIMEOUT_S = 10.0
OPEN_BUSY_DELAYS_S = (1.0, 2.0, 4.0)


def _destroyed_error() -> SessionError:
    return SessionError("session_canceled", "The BlocksClient was destroyed")


def _default_timing() -> Tuple[Scheduler, Callable[[], float]]:
    """Delayed callbacks (gap recovery, token rotation) and the clock they run against."""
    return ThreadingScheduler(), time.monotonic


def _check_idempotency_key(key: Any) -> None:
    if key is not None and (not isinstance(key, str) or len(key) > MAX_IDEMPOTENCY_KEY_LENGTH):
        raise ValueError(
            f"idempotency_key must be a string of at most {MAX_IDEMPOTENCY_KEY_LENGTH} characters"
        )


@dataclass
class _KeyHold:
    """How an open under an idempotency key reports the session it holds the key for."""

    free: Callable[[], None]
    created: bool = False
    # The open request was abandoned; this settles once its late answer has been handled.
    abandoned: Optional["Future[None]"] = None


@dataclass(frozen=True)
class _ClientConfig:
    subscribe_key: str
    publish_key: str
    http: SessionHttp
    owned_auth: Any = None


class BlocksClient:
    """The consumer client for sessions: open a session with an agent, or make one call.

    Build one with :meth:`create`.

    .. warning:: Experimental: sessions are a preview, refused with ``SESSIONS_DISABLED``
       until enabled for your org, and may change before general availability.
    """

    def __init__(self, config: _ClientConfig) -> None:
        self._config = config
        self._lock = threading.Lock()
        self._sessions: Set[Session] = set()
        self._destroyed = False
        # Open requests still in flight, abandoned by destroy().
        self._pending_opens: Set[threading.Event] = set()
        # Keys whose session this client opened and has not released. A key names one open,
        # and the backend may still report its session open, so a second open
        # under it would join the same session as another holder.
        self._keys_held: Set[str] = set()
        self._follows: Set[TranscriptFollower] = set()

    @classmethod
    def create(
        cls,
        billing_mode: str,
        *,
        cdm_url: Optional[str] = None,
        subscribe_key: Optional[str] = None,
        publish_key: Optional[str] = None,
        base_url: Optional[str] = None,
        api_key: Optional[str] = None,
        token_endpoint: Any = None,
        token_provider: Optional[Callable[[], Any]] = None,
        auth_provider: Any = None,
        on_auth_error: Optional[Callable[[Exception], None]] = None,
        rpc_headers: Optional[Dict[str, str]] = None,
    ) -> "BlocksClient":
        """Resolve endpoints as :meth:`TaskClient.create` does, from exactly one credential:
        ``api_key``, ``token_endpoint``, ``token_provider`` or ``auth_provider``.

        ``rpc_headers`` are sent on every session call, under the SDK's own headers.
        """
        credentials = sum(
            1 for c in (api_key, token_endpoint, token_provider, auth_provider) if c
        )
        if credentials != 1:
            raise ValueError(
                f"{_CREATE} requires exactly one of api_key, token_endpoint, "
                "token_provider or auth_provider"
            )
        endpoints = resolve_consumer_endpoints(
            billing_mode,
            cdm_url=cdm_url,
            subscribe_key=subscribe_key,
            publish_key=publish_key,
            base_url=base_url,
        )
        if not endpoints.publish_key:
            raise ValueError(f"{_CREATE} could not resolve publish_key from options, env, or CDM")
        owned_auth = None
        if auth_provider is None:
            from ..consumer_auth import ConsumerAuth

            owned_auth = ConsumerAuth(
                api_key=api_key,
                token_endpoint=token_endpoint,
                token_provider=token_provider,
                base_url=endpoints.base_url,
                on_auth_error=on_auth_error,
            )
            owned_auth.init()
        http = SessionHttp(endpoints.base_url, auth_provider or owned_auth, rpc_headers)
        return cls(_ClientConfig(endpoints.subscribe_key, endpoints.publish_key, http, owned_auth))

    def open_session(
        self,
        agent_name: str,
        *,
        idempotency_key: Optional[str] = None,
        ready_timeout: float = SESSION_READY_TIMEOUT_S,
        idle_timeout: Optional[float] = None,
    ) -> Session:
        """Return once the session is ready, or raise the refusal or terminal error.

        ``ready_timeout`` bounds the wait, in seconds, from the open request to the agent
        reporting ready: greater than 0 and at most 120. An open every instance is too full
        for is retried after about 1, 2 and 4 s, never past that wait, then raises
        :class:`SessionAgentBusyError`. ``idle_timeout`` closes the session once it has sat
        that many seconds with no exchange unsettled; unset by default, at most 30 days, and
        the agent's own idle limit still applies. ``idempotency_key`` (at most 256
        characters) makes the open safe to retry from this client, which refuses a second
        open under a key with ``session_already_open`` until the first has torn down. Reuse
        a key from another client only once the earlier open's process is gone.
        """
        session, _ = self._open(agent_name, idempotency_key, ready_timeout, idle_timeout)
        return session

    def list_sessions(
        self,
        *,
        scope: Optional[str] = None,
        state: Union[None, str, Iterable[str]] = None,
        agent_name: Optional[str] = None,
        counterparty_org_id: Optional[str] = None,
        created_at_start: Union[None, datetime, str] = None,
        created_at_end: Union[None, datetime, str] = None,
        limit: Optional[int] = None,
        cursor: Optional[str] = None,
    ) -> SessionListPage:
        """The caller's sessions, newest first, one page at a time: pass the returned ``next``
        as ``cursor`` for the following page.

        ``scope`` is ``"owned"`` (default: sessions the caller opened) or ``"provider"``
        (sessions on agents whose received tasks the caller sees). ``state`` is one state or
        several. ``counterparty_org_id`` is the agent's org for ``owned`` and the billing org
        for ``provider``. ``limit`` is 1 to 100 (backend default 50). In ``owned`` scope each
        row carries the open's ``idempotency_key``, so a restarted process can reopen a session
        it started. Raises :class:`SessionsDisabledError` when sessions are off for the
        deployment or the caller's org.

        .. warning:: Experimental, as the rest of the session surface.
        """
        query = list_sessions_query(
            scope=scope,
            state=state,
            agent_name=agent_name,
            counterparty_org_id=counterparty_org_id,
            created_at_start=created_at_start,
            created_at_end=created_at_end,
            limit=limit,
            cursor=cursor,
        )
        http = self._config.http
        wake = threading.Event()
        with self._lock:
            if self._destroyed:
                raise _destroyed_error()
            self._pending_opens.add(wake)
        try:
            listing = spawn(lambda: http.list_sessions(query), "blocks-session-list")
            listing.add_done_callback(lambda _: wake.set())
            wake.wait(LIST_TIMEOUT_S)
            if listing.done():
                return listing.result()
            if self._destroyed:
                raise _destroyed_error()
            raise TimeoutError(f"session list did not answer within {LIST_TIMEOUT_S:g} s")
        finally:
            with self._lock:
                self._pending_opens.discard(wake)

    def read_transcript(self, session_id: str) -> SessionTranscript:
        """The session's exchanges as its channel's History holds them, live or ended, for its
        creator, the agent's provider side or an admin. Messages from any other publisher, or
        of a type their sender may not send, are dropped. It subscribes to nothing: a live
        session is read up to now.

        .. warning:: Experimental, as the rest of the session surface.
        """
        grant = self._mint_read_grant(session_id)
        reader = self._reader(grant, follows=False)
        try:
            history = fetch_session_history(
                reader, grant.session_channel, None, lambda: self._destroyed
            )
            if self._destroyed:
                raise _destroyed_error()
            return build_transcript(grant, history)
        finally:
            reader.stop()

    def follow_transcript(
        self,
        session_id: str,
        on_update: Callable[[SessionTranscript], None],
        *,
        on_error: Optional[Callable[[Exception], None]] = None,
    ) -> TranscriptFollow:
        """Follow a session as its reader: read the transcript as :meth:`read_transcript` does,
        then subscribe from the newest message read and call ``on_update`` with the whole
        transcript again on every message the read keeps. ``on_update`` receives the first
        transcript before this returns, and is called one update at a time.

        Once the session ends, its History is read once more so the recorded end wins, a final
        transcript in its terminal ``state`` is delivered, and the follow stops by itself; an
        ended session is delivered once and nothing is subscribed. The read token is renewed
        before it expires. Raises as :meth:`read_transcript` does; after it returns, a refused
        renewal stops the follow and calls ``on_error`` once. ``close()`` or :meth:`destroy`
        stops it.

        .. warning:: Experimental, as the rest of the session surface.
        """
        scheduler, clock = _default_timing()
        follower: TranscriptFollower

        def stopped() -> None:
            with self._lock:
                self._follows.discard(follower)

        follower = TranscriptFollower(
            FollowDeps(
                mint=lambda: self._mint_read_grant(session_id),
                reader=lambda grant: self._reader(grant, follows=True),
                scheduler=scheduler,
                clock=clock,
            ),
            on_update,
            on_error,
            stopped,
        )
        with self._lock:
            # destroy() takes the same lock, so it either closes this follow or refuses it here.
            if self._destroyed:
                raise _destroyed_error()
            self._follows.add(follower)
        try:
            follower.start()
        except BaseException:
            follower.close()
            if self._destroyed:
                raise _destroyed_error() from None
            raise
        return follower

    def call(
        self,
        agent_name: str,
        request: SessionInput,
        *,
        timeout: Optional[float] = None,
        idempotency_key: Optional[str] = None,
        ready_timeout: float = SESSION_READY_TIMEOUT_S,
        idle_timeout: Optional[float] = None,
    ) -> ExchangeOutcome:
        """Open a session, send ``request`` once it is ready, wait for its outcome, and close it.

        ``timeout`` bounds the wait for the outcome, in seconds, once the session is ready.
        """
        session, exchange = self._open(
            agent_name, idempotency_key, ready_timeout, idle_timeout, request
        )
        try:
            # Present whenever a first input is given.
            return cast(Exchange, exchange).wait_for_outcome(timeout)
        finally:
            session.close()

    @classmethod
    def for_agent(
        cls, *, subscribe_key: str, publish_key: str, base_url: str, auth_provider: Any
    ) -> "BlocksClient":
        """The agent's own client for sessions its exchanges open, on its consumer credential."""
        return cls(_ClientConfig(subscribe_key, publish_key, SessionHttp(base_url, auth_provider)))

    def sessions_for(self, parent: SessionParent) -> ExchangeSessions:
        """The sessions one provider exchange opens: each open names the exchange's session as
        its parent, so the backend admits it as the same user's."""

        def open_session(
            agent_name: str,
            *,
            idempotency_key: Optional[str] = None,
            ready_timeout: float = SESSION_READY_TIMEOUT_S,
            idle_timeout: Optional[float] = None,
        ) -> Session:
            session, _ = self._open(
                agent_name, idempotency_key, ready_timeout, idle_timeout, parent=parent
            )
            return session

        def call(
            agent_name: str,
            request: SessionInput,
            *,
            timeout: Optional[float] = None,
            idempotency_key: Optional[str] = None,
            ready_timeout: float = SESSION_READY_TIMEOUT_S,
            idle_timeout: Optional[float] = None,
        ) -> ExchangeOutcome:
            session, exchange = self._open(
                agent_name, idempotency_key, ready_timeout, idle_timeout, request, parent=parent
            )
            try:
                return cast(Exchange, exchange).wait_for_outcome(timeout)
            finally:
                session.close()

        return ExchangeSessions(open_session, call)

    def destroy(self) -> None:
        """Close every session, including any still opening, without waiting; stop credential
        refresh. Later opens are refused with ``session_canceled``."""
        with self._lock:
            self._destroyed = True
            pending = list(self._pending_opens)
            sessions = list(self._sessions)
            follows = list(self._follows)
        for abandon in pending:
            abandon.set()
        for follow in follows:
            follow.close()
        for session in sessions:
            # Now, not when the close thread starts: a session_ready landing first must still
            # fail its open.
            session._request_close()
            spawn(lambda s=session: self._close_quietly(s), "blocks-session-close")
        if self._config.owned_auth is not None:
            self._config.owned_auth.destroy()

    def __enter__(self) -> "BlocksClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.destroy()

    # -- internals ----------------------------------------------------------------------

    @staticmethod
    def _close_quietly(session: Session) -> None:
        try:
            session.close()
        except Exception as err:
            logger.warning("session close on destroy failed: %s", err)

    def _open(
        self,
        agent_name: str,
        idempotency_key: Optional[str],
        ready_timeout: float,
        idle_timeout: Optional[float],
        first_input: Optional[SessionInput] = None,
        *,
        parent: Optional[SessionParent] = None,
    ) -> Tuple[Session, Optional[Exchange]]:
        first_parts = None if first_input is None else to_request_parts(first_input)
        _check_idempotency_key(idempotency_key)
        ready = ready_deadline(ready_timeout)
        idle = session_idle_timeout(idle_timeout)
        if self._destroyed:
            raise _destroyed_error()
        key = idempotency_key
        if key is None:
            return self._open_once(agent_name, None, ready, idle, first_parts, None, parent)
        with self._lock:
            if key in self._keys_held:
                raise SessionError(
                    ALREADY_OPEN,
                    f"idempotency_key {key} already names a session on this client; "
                    "open again under a new key",
                )
            self._keys_held.add(key)
        hold = _KeyHold(free=lambda: self._free_key(key))
        try:
            return self._open_once(agent_name, key, ready, idle, first_parts, hold, parent)
        except BaseException:
            # A session created before the failure is still tearing down, and its release
            # frees the key; an abandoned request may yet open one, so the key waits for it.
            if not hold.created:
                if hold.abandoned is None:
                    hold.free()
                else:
                    hold.abandoned.add_done_callback(lambda _: hold.free())
            raise

    def _free_key(self, key: str) -> None:
        with self._lock:
            self._keys_held.discard(key)

    def _open_once(
        self,
        agent_name: str,
        key: Optional[str],
        ready: ReadyDeadline,
        idle: Optional[float],
        first_parts: Optional[List[Dict[str, Any]]],
        hold: Optional[_KeyHold],
        parent: Optional[SessionParent] = None,
    ) -> Tuple[Session, Optional[Exchange]]:
        config = self._config
        opened = self._request_open_while_busy(agent_name, key, ready, hold, parent)
        if opened.idempotent and opened.state != wire.STATE_OPEN:
            if self._destroyed:
                raise _destroyed_error()
            # Another client holds this session past its open, under the same transport
            # identity and its own seq, so joining it would collide; closing it would end it
            # for that holder.
            raise SessionError(
                ALREADY_OPEN,
                f"idempotency_key {key} names a session that is already {opened.state}; "
                "open again under a new key",
            )
        if self._destroyed:
            # destroy() ran during the open request: the backend holds a session nobody uses,
            # unless it is a replay, whose session may be another holder's.
            if not opened.idempotent:
                self._close_unheld_in_background(opened)
            raise _destroyed_error()
        pubnub = create_pubnub_client(
            subscribe_key=config.subscribe_key,
            publish_key=config.publish_key,
            user_id=opened.consumer_transport_uuid,
            subscribe_retry_unbounded=True,
        )
        scheduler, clock = _default_timing()

        def created(session: Session) -> None:
            with self._lock:
                self._sessions.add(session)
                # destroy() takes the same lock, so it either saw this session or set this flag.
                destroyed = self._destroyed
            if hold is not None:
                hold.created = True
            if destroyed:
                session._request_close()
                spawn(lambda: self._close_quietly(session), "blocks-session-close")

        def released(session: Session) -> None:
            with self._lock:
                self._sessions.discard(session)
            if hold is not None:
                hold.free()

        return Session._open(
            opened,
            SessionTransport(
                pubnub, config.http, scheduler, clock, (config.subscribe_key, config.publish_key)
            ),
            SessionLifecycle(created, released),
            ready=ready,
            first_parts=first_parts,
            idle_timeout=idle,
            parent=parent,
        )

    def _request_open_while_busy(
        self,
        agent_name: str,
        key: Optional[str],
        ready: ReadyDeadline,
        hold: Optional[_KeyHold],
        parent: Optional[SessionParent] = None,
    ) -> OpenedSession:
        """Each wait ±20%, never past the ready deadline."""
        for attempt in range(len(OPEN_BUSY_DELAYS_S) + 1):
            try:
                return self._request_open(agent_name, key, ready, hold, parent)
            except SessionAgentBusyError:
                if attempt == len(OPEN_BUSY_DELAYS_S):
                    raise
                # Jitter for spreading retries, not security.
                wait = OPEN_BUSY_DELAYS_S[attempt] * (0.8 + random.random() * 0.4)  # nosec B311
                if self._destroyed or wait >= ready.remaining():
                    raise
                logger.info(
                    "every instance of %s is at its session maximum; retrying the open in %.1f s",
                    agent_name,
                    wait,
                )
                self._sleep_unless_destroyed(wait)
                if self._destroyed:
                    raise _destroyed_error() from None
        raise AssertionError("unreachable")

    def _mint_read_grant(self, session_id: str) -> SessionReadGrant:
        """``POST /api/v1/sessions/{sessionId}/read-token``, abandoned past
        ``READ_TOKEN_TIMEOUT_S`` or when the client is destroyed."""
        http = self._config.http
        wake = threading.Event()
        with self._lock:
            if self._destroyed:
                raise _destroyed_error()
            self._pending_opens.add(wake)
        try:
            minting = spawn(lambda: http.read_token(session_id), "blocks-session-read-token")
            minting.add_done_callback(lambda _: wake.set())
            wake.wait(READ_TOKEN_TIMEOUT_S)
            if self._destroyed:
                raise _destroyed_error()
            if minting.done():
                return minting.result()
            raise TimeoutError(
                f"session read token did not answer within {READ_TOKEN_TIMEOUT_S:g} s"
            )
        finally:
            with self._lock:
                self._pending_opens.discard(wake)

    def _reader(self, grant: SessionReadGrant, *, follows: bool) -> Any:
        """A PubNub client acting as the grant's reader; a follow keeps retrying its subscribe."""
        pubnub = create_pubnub_client(
            subscribe_key=self._config.subscribe_key,
            publish_key=self._config.publish_key,
            user_id=grant.reader_transport_uuid,
            subscribe_retry_unbounded=follows,
        )
        pubnub.set_token(grant.pam_token)
        return pubnub

    def _sleep_unless_destroyed(self, seconds: float) -> None:
        wake = threading.Event()
        with self._lock:
            if self._destroyed:
                return
            self._pending_opens.add(wake)
        try:
            wake.wait(seconds)
        finally:
            with self._lock:
                self._pending_opens.discard(wake)

    def _request_open(
        self,
        agent_name: str,
        key: Optional[str],
        ready: ReadyDeadline,
        hold: Optional[_KeyHold],
        parent: Optional[SessionParent] = None,
    ) -> OpenedSession:
        """``POST /api/v1/sessions``, abandoned when the ready deadline passes or the client
        is destroyed. Auth preparation runs inside it, so a stalled refresh is bounded too."""
        http = self._config.http
        wake = threading.Event()
        with self._lock:
            if self._destroyed:
                raise _destroyed_error()
            self._pending_opens.add(wake)
        try:
            opening = spawn(
                lambda: http.open_session(agent_name, key, parent), "blocks-session-open"
            )
            opening.add_done_callback(lambda _: wake.set())
            wake.wait(ready.remaining())
            if opening.done():
                return opening.result()
            # An open that completes after being abandoned still leaves a session on the
            # backend. A replay names a session someone else may hold, even one still open
            # while its holder waits for the agent, so it is left alone.
            settled: "Future[None]" = Future()

            def late(done: "Future[OpenedSession]") -> None:
                try:
                    if done.exception() is None and not done.result().idempotent:
                        self._close_unheld(done.result())
                except Exception as err:
                    logger.debug("closing an abandoned open failed: %s", err)
                finally:
                    settled.set_result(None)

            opening.add_done_callback(late)
            if hold is not None:
                hold.abandoned = settled
            raise _destroyed_error() if self._destroyed else ready_timeout_error(ready)
        finally:
            with self._lock:
                self._pending_opens.discard(wake)

    def _close_unheld(self, opened: OpenedSession) -> None:
        """An open nobody will use: its creator's close goes on the channel, from a client
        made for it, since the instance already holds its offer."""
        config = self._config
        pubnub = create_pubnub_client(
            subscribe_key=config.subscribe_key,
            publish_key=config.publish_key,
            user_id=opened.consumer_transport_uuid,
        )
        try:
            pubnub.set_token(opened.pam_token)
            meta = {"sessionId": opened.session_id, "protocolVersion": CURRENT_PROTOCOL_VERSION}
            message = {
                "type": wire.SESSION_CLOSE,
                **meta,
                "seq": 1,
                "ts": int(time.time() * 1000),
            }
            publish_with_retry(
                lambda: (
                    pubnub.publish()
                    .channel(opened.session_channel)
                    .message(message)
                    .meta(meta)
                    .should_store(True)
                    .sync()
                )
            )
        finally:
            pubnub.stop()

    def _close_unheld_in_background(self, opened: OpenedSession) -> None:
        def send() -> None:
            try:
                self._close_unheld(opened)
            except Exception as err:
                logger.debug("closing an abandoned open failed: %s", err)

        spawn(send, "blocks-session-close")
