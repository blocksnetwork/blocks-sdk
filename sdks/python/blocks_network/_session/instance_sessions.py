"""The sessions one agent instance serves: offers from its instance channel, one worker each."""

from __future__ import annotations

import logging
import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Dict, List, Optional, Sequence

from . import wire
from ..connections import UnavailableConnectionsClient
from .exchange_input import DeclaredInput
from .provider_session import ProviderSession, SessionOffer, spawn_daemon
from .provider_transport import SessionClient
from .provider_types import SessionHandlers
from .scheduler import Cancellable, Scheduler
from .session_limits import SessionLimits

logger = logging.getLogger(__name__)

SESSION_NEW = "session_new"
INSTANCE_ENDED = "instance_ended"

HISTORY_CATCH_UP = 25
# A session whose channel cannot be subscribed in this long fails rather than holding its seat.
SESSION_CONNECT_TIMEOUT_S = 10.0
_ENDED_SESSION_LIMIT = 1_024

_OFFER_STRINGS = (
    ("sessionId", "session_id"),
    ("channel", "channel"),
    ("pamToken", "pam_token"),
    ("creatorId", "creator_id"),
    ("backendId", "backend_id"),
    ("agentName", "agent_name"),
    ("ownerId", "owner_id"),
)


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and len(value) > 0


def parse_session_offer(value: Any) -> Optional[SessionOffer]:
    if not isinstance(value, dict) or value.get("type") != SESSION_NEW:
        return None
    if not all(_is_text(value.get(key)) for key, _ in _OFFER_STRINGS):
        return None
    org_id = value.get("orgId")
    if org_id is not None and not _is_text(org_id):
        return None
    ttl = value.get("ttlMinutes")
    if not isinstance(ttl, (int, float)) or isinstance(ttl, bool) or not ttl > 0:
        return None
    claims = value.get("callerClaims")
    return SessionOffer(
        **{field: value[key] for key, field in _OFFER_STRINGS},
        ttl_minutes=ttl,
        org_id=org_id,
        caller_claims=claims if isinstance(claims, dict) else {},
    )


class _SessionWorker:
    """One session on its own client: the instance id, the offer's token, its channel alone."""

    def __init__(
        self,
        offer: SessionOffer,
        handlers: SessionHandlers,
        limits: SessionLimits,
        create_client: Callable[[], SessionClient],
        scheduler: Scheduler,
        clock: Callable[[], float],
        inputs: Sequence[DeclaredInput],
        connections: Any,
        on_ended: Callable[[], None],
    ) -> None:
        self._offer = offer
        self._scheduler = scheduler
        self._lock = threading.RLock()
        self._started = False
        self._released = False
        self._connect_timer: Optional[Cancellable] = None
        self.ended = threading.Event()
        self._client = create_client()
        self._client.set_token(offer.pam_token)

        def ended() -> None:
            self._release()
            on_ended()
            self.ended.set()

        self.session = ProviderSession(
            offer=offer,
            client=self._client,
            handlers=handlers,
            limits=limits,
            on_ended=ended,
            scheduler=scheduler,
            clock=clock,
            inputs=inputs,
            connections=connections,
        )

    def start(self) -> None:
        # Under the lock release takes, so a stop either finds the subscription or prevents it.
        with self._lock:
            if self._released or self.session.ending:
                return
            self._client.listen(self._on_message, self._on_status)
            self._connect_timer = self._scheduler.call_later(
                SESSION_CONNECT_TIMEOUT_S, self._on_connect_timeout
            )
            self._client.subscribe(self._offer.channel)

    def refuse_at_capacity(self) -> None:
        """A full instance answers on the channel without subscribing to it."""
        self.session.fail_open("provider_at_capacity")

    def _on_connect_timeout(self) -> None:
        with self._lock:
            if self._started:
                return
        logger.warning(
            "session channel did not subscribe in %g s; failing session %s",
            SESSION_CONNECT_TIMEOUT_S,
            self._offer.session_id,
        )
        self.session.fail_open("provider_error")

    def _on_message(self, channel: Optional[str], publisher: Optional[str], message: Any) -> None:
        if channel == self._offer.channel and isinstance(publisher, str):
            self.session.receive(publisher, message)

    def _on_status(self, category: str) -> None:
        # A refused token: nothing more can be published or heard on this session.
        if category == "access_denied":
            self.session.end_locally("session_access_revoked", wire.STATE_FAILED)
            return
        if category != "connected":
            return
        with self._lock:
            if self._started:
                return
            self._started = True
            timer, self._connect_timer = self._connect_timer, None
        if timer is not None:
            timer.cancel()
        spawn_daemon(self._catch_up_then_start)

    def _catch_up_then_start(self) -> None:
        """Read History first: a close sent before this subscription ends the session unopened."""
        try:
            history = self._client.fetch_history(self._offer.channel, HISTORY_CATCH_UP)
        except Exception as err:
            logger.warning(
                "session history read at open failed (session %s): %s", self._offer.session_id, err
            )
            history = []
        for _, publisher, message in history:
            if isinstance(publisher, str):
                self.session.receive(publisher, message)
        self.session.start()

    def _release(self) -> None:
        with self._lock:
            if self._released:
                return
            self._released = True
            timer, self._connect_timer = self._connect_timer, None
        if timer is not None:
            timer.cancel()
        try:
            self._client.close(self._offer.channel)
        except Exception:
            logger.debug("session client release failed", exc_info=True)


class InstanceSessions:
    """Implements :class:`OpenSessions` for one instance."""

    def __init__(
        self,
        *,
        max_sessions: Any,
        handlers: SessionHandlers,
        limits: SessionLimits,
        create_client: Callable[[], SessionClient],
        scheduler: Scheduler,
        clock: Callable[[], float] = time.monotonic,
        inputs: Sequence[DeclaredInput] = (),
        connections_for: Callable[[str], Any] = lambda _session_id: UnavailableConnectionsClient(),
        on_instance_ended: Callable[[], None] = lambda: None,
    ) -> None:
        self._max_sessions = (
            max_sessions
            if isinstance(max_sessions, int) and not isinstance(max_sessions, bool)
            and max_sessions >= 1
            else 1
        )
        self._handlers = handlers
        self._limits = limits
        self._create_client = create_client
        self._scheduler = scheduler
        self._clock = clock
        self._inputs = inputs
        self._connections_for = connections_for
        self._on_instance_ended = on_instance_ended
        self._lock = threading.Lock()
        self._workers: Dict[str, _SessionWorker] = {}
        self._ended: "OrderedDict[str, None]" = OrderedDict()
        self._listeners: List[Callable[[], None]] = []
        self._last_count = 0
        self._draining = False
        self._stopped = False

    @property
    def open_session_count(self) -> int:
        """Sessions accepted and not yet finished ending, so a drain waits for their endings."""
        with self._lock:
            return len(self._workers)

    def _seats_taken_locked(self) -> int:
        """A session that has started ending no longer holds a seat."""
        return sum(1 for worker in self._workers.values() if not worker.session.ending)

    def on_session_count_change(self, listener: Callable[[], None]) -> None:
        self._listeners.append(listener)

    def receive(self, message: Any) -> None:
        """A message from the instance channel, which only the backend can publish on."""
        if self._stopped:
            return
        if isinstance(message, dict) and message.get("type") == INSTANCE_ENDED:
            self._on_instance_ended()
            return
        offer = parse_session_offer(message)
        if offer is None:
            return
        with self._lock:
            # Deduped first: a repeated offer must never publish a second ending.
            if self._stopped or offer.session_id in self._workers or offer.session_id in self._ended:
                return
            worker = _SessionWorker(
                offer,
                self._handlers,
                self._limits,
                self._create_client,
                self._scheduler,
                self._clock,
                self._inputs,
                self._connections_for(offer.session_id),
                lambda: self._mark_ended(offer.session_id),
            )
            self._workers[offer.session_id] = worker
            # Counted with this session in; a draining instance refuses every offer.
            refuse = self._draining or self._seats_taken_locked() > self._max_sessions
        if refuse:
            worker.refuse_at_capacity()
            return
        worker.start()
        self._count_changed()

    def close_sessions(self) -> None:
        """Close every open session from the provider side, ``provider_closed``, without waiting."""
        with self._lock:
            self._draining = True
            workers = list(self._workers.values())
        for worker in workers:
            spawn_daemon(worker.session.ctx.close)

    def stop(self) -> None:
        """End every session locally and publish nothing; the backend fails them ``route_lost``."""
        with self._lock:
            if self._stopped:
                return
            self._stopped = True
            workers = list(self._workers.values())
        for worker in workers:
            worker.session.end_locally("route_lost", wire.STATE_FAILED)

    def _mark_ended(self, session_id: str) -> None:
        with self._lock:
            self._workers.pop(session_id, None)
            self._ended[session_id] = None
            if len(self._ended) > _ENDED_SESSION_LIMIT:
                self._ended.popitem(last=False)
        self._count_changed()

    def _count_changed(self) -> None:
        with self._lock:
            count = len(self._workers)
            if count == self._last_count:
                return
            self._last_count = count
            listeners = list(self._listeners)
        for listener in listeners:
            try:
                listener()
            except Exception:
                logger.exception("on_session_count_change raised")
