"""A provider-served session's idle and exchange limits.

The instance's option, else the default, never past the card's maximum or the lifetime.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from typing import Any, Callable, Optional

from .scheduler import Cancellable, Scheduler

SESSION_LIFETIME_S = 30 * 24 * 60 * 60
DEFAULT_SESSION_IDLE_S = 600
DEFAULT_EXCHANGE_S = 3_600


@dataclass(frozen=True)
class SessionLimits:
    idle_s: float
    exchange_s: float


def _is_limit(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 1


def session_limit_s(option: Any, card_max: Any, fallback: int) -> int:
    chosen = option if _is_limit(option) else fallback
    ceiling = card_max if _is_limit(card_max) else SESSION_LIFETIME_S
    return min(chosen, ceiling, SESSION_LIFETIME_S)


def _card_runtime_value(card: Any, key: str) -> Any:
    runtime = card.get("runtime") if isinstance(card, dict) else getattr(card, "runtime", None)
    if isinstance(runtime, dict):
        return runtime.get(key)
    return getattr(runtime, key, None) if runtime is not None else None


def card_max_sessions(card: Any) -> Optional[int]:
    value = _card_runtime_value(card, "maxSessions")
    return value if _is_limit(value) else None


def resolve_session_limits(
    max_session_idle_sec: Any, max_exchange_sec: Any, card: Any
) -> SessionLimits:
    return SessionLimits(
        idle_s=session_limit_s(
            max_session_idle_sec,
            _card_runtime_value(card, "maxSessionIdleSec"),
            DEFAULT_SESSION_IDLE_S,
        ),
        exchange_s=session_limit_s(
            max_exchange_sec, _card_runtime_value(card, "maxExchangeSec"), DEFAULT_EXCHANGE_S
        ),
    )


class SessionTimer:
    """A one-shot limit that can pause and resume with the time it had left.

    The owner calls every method under ``lock``; ``on_expired`` runs outside it.
    """

    def __init__(
        self,
        scheduler: Scheduler,
        clock: Callable[[], float],
        lock: "threading.RLock",
        on_expired: Callable[[], None],
    ) -> None:
        self._scheduler = scheduler
        self._clock = clock
        self._lock = lock
        self._on_expired = on_expired
        self._handle: Optional[Cancellable] = None
        self._generation = 0
        self._due = 0.0
        self._paused = False
        self._remaining: Optional[float] = None

    def start(self, delay_s: float) -> None:
        """While paused this sets the time left, which :meth:`resume` then runs."""
        self.stop()
        if self._paused:
            self._remaining = delay_s
        else:
            self._schedule(delay_s)

    def stop(self) -> None:
        self._cancel()
        self._remaining = None

    def pause(self) -> None:
        if self._paused:
            return
        self._paused = True
        if self._handle is None:
            return
        self._cancel()
        self._remaining = max(0.0, self._due - self._clock())

    def resume(self) -> None:
        if not self._paused:
            return
        self._paused = False
        remaining, self._remaining = self._remaining, None
        if remaining is not None:
            self._schedule(remaining)

    def _cancel(self) -> None:
        if self._handle is not None:
            self._handle.cancel()
            self._handle = None

    def _schedule(self, delay_s: float) -> None:
        self._generation += 1
        generation = self._generation
        self._due = self._clock() + delay_s
        self._handle = self._scheduler.call_later(delay_s, lambda: self._fire(generation))

    def _fire(self, generation: int) -> None:
        with self._lock:
            # Stopped or rescheduled while this callback waited for the lock.
            if self._handle is None or generation != self._generation:
                return
            self._handle = None
        self._on_expired()
