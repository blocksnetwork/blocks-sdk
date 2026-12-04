"""Renews a session-wire instance's control token at 80% of its TTL, retrying from 5 s to 5 min until it expires."""

from __future__ import annotations

import logging
import threading
import time
from typing import Callable, Optional

from ._session.scheduler import Cancellable, Scheduler, ThreadingScheduler
from ._session.token_schedule import TOKEN_REFRESH_AT, TOKEN_RETRY_MAX_S, TOKEN_RETRY_MIN_S
from .agent_auth import AgentAuthFatalError

logger = logging.getLogger(__name__)


# Timers do not run while the host sleeps, so a due time is checked against the wall clock in slices.
WALL_CLOCK_SLICE_S = 60.0


class ControlTokenRenewal:
    """``renew`` returns True once a renewed token has been installed (and ``schedule`` called
    again)."""

    def __init__(
        self,
        *,
        renew: Callable[[], bool],
        on_fatal: Callable[[AgentAuthFatalError], None],
        on_give_up: Callable[[str], None],
        scheduler: Optional[Scheduler] = None,
        now: Optional[Callable[[], float]] = None,
    ) -> None:
        self._renew = renew
        self._on_fatal = on_fatal
        self._on_give_up = on_give_up
        self._scheduler: Scheduler = scheduler or ThreadingScheduler()
        self._now = now or time.time
        self._lock = threading.Lock()
        self._timer: Optional[Cancellable] = None
        self._due_at_s = 0.0
        self._expires_at_s = 0.0
        self._attempts = 0
        self._in_flight = False
        self._pending_now = False
        self._stopped = False

    def schedule(self, ttl_minutes: float) -> None:
        """A token lasting ``ttl_minutes`` was just installed."""
        ttl_s = ttl_minutes * 60
        with self._lock:
            if self._stopped:
                return
            self._expires_at_s = self._now() + ttl_s
            self._attempts = 0
            self._arm(ttl_s * TOKEN_REFRESH_AT)

    def renew_now(self) -> None:
        """Renews at once, as after an environment switch; after the renewal in flight, if one is."""
        with self._lock:
            if self._stopped or self._expires_at_s == 0:
                return
            if self._in_flight:
                self._pending_now = True
                return
            self._arm(0)

    def recover(self) -> bool:
        """One renewal for a token PubNub refused: True once a new one is installed."""
        if self._stopped:
            return False
        renewed = self._attempt() == "renewed"
        self._take_pending()
        return renewed

    def stop(self) -> None:
        with self._lock:
            self._stopped = True
            self._cancel_timer()

    def _cancel_timer(self) -> None:
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _arm(self, delay_s: float) -> None:
        self._due_at_s = self._now() + delay_s
        self._tick()

    def _tick(self) -> None:
        self._cancel_timer()
        remaining_s = self._due_at_s - self._now()
        if remaining_s <= 0:
            self._timer = self._scheduler.call_later(0, self._fire)
        else:
            self._timer = self._scheduler.call_later(
                min(remaining_s, WALL_CLOCK_SLICE_S), self._on_slice
            )

    def _on_slice(self) -> None:
        with self._lock:
            if not self._stopped:
                self._tick()

    def _attempt(self) -> str:
        self._in_flight = True
        try:
            return "renewed" if self._renew() else "failed"
        except AgentAuthFatalError as err:
            # A renewal still in flight at stop() must not shut down the process that replaced it.
            if self._stopped:
                return "failed"
            self.stop()
            self._on_fatal(err)
            return "fatal"
        except Exception as exc:
            logger.warning("control token renewal failed: %s", exc)
            return "failed"
        finally:
            self._in_flight = False

    def _take_pending(self) -> bool:
        with self._lock:
            if not self._pending_now or self._stopped:
                return False
            self._pending_now = False
            self._arm(0)
            return True

    def _fire(self) -> None:
        outcome = self._attempt()
        if self._take_pending() or outcome != "failed":
            return
        with self._lock:
            if self._stopped:
                return
            delay_s = min(TOKEN_RETRY_MAX_S, TOKEN_RETRY_MIN_S * 2**self._attempts)
            self._attempts += 1
            give_up = self._now() + delay_s >= self._expires_at_s
            if not give_up:
                self._arm(delay_s)
        if give_up:
            self._on_give_up("control token renewal kept failing until the token expired")
