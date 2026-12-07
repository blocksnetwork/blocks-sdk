"""A provider-served session's idle and exchange limits.

The instance's option, else the default, never past the card's maximum or the lifetime.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Optional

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
