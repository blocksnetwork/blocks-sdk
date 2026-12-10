"""Session wire vocabulary shared by the consumer and provider receivers."""

from __future__ import annotations

from typing import Any, Mapping, Optional, Tuple

SESSION_OPEN = "session_open"
SESSION_READY = "session_ready"
EXCHANGE = "exchange"
EXCHANGE_CANCEL = "exchange_cancel"
EXCHANGE_PROGRESS = "exchange_progress"
EXCHANGE_ARTIFACT = "exchange_artifact"
EXCHANGE_OUTCOME = "exchange_outcome"
SESSION_CLOSE = "session_close"
SESSION_CLOSED = "session_closed"
SESSION_FAILED = "session_failed"
# The new wire's one ending, from the instance or the backend.
SESSION_END = "session_end"
STREAM_STARTED = "stream_started"
STREAM_ENDED = "stream_ended"
STREAM_FAILED = "stream_failed"
STREAM_KIND_NATIVE = "native"
PRODUCER_LOST = "producer_lost"

STATE_OPEN = "open"
STATE_READY = "ready"
STATE_CLOSING = "closing"
STATE_CLOSED = "closed"
STATE_FAILED = "failed"
STATE_CANCELED = "canceled"

TERMINAL_STATES = frozenset({STATE_CLOSED, STATE_FAILED, STATE_CANCELED})

OUTCOME_COMPLETED = "completed"
OUTCOME_FAILED = "failed"
OUTCOME_CANCELED = "canceled"
OUTCOME_STATES = frozenset({OUTCOME_COMPLETED, OUTCOME_FAILED, OUTCOME_CANCELED})

BACKEND_NOTICE_SEQ = 0
# Node reads seq as a JS number, so both SDKs stop at its largest exact integer.
MAX_SEQ = 2**53 - 1
MAX_EXCHANGE_ID_LENGTH = 64


def session_end_of(message: Mapping[str, Any]) -> Optional[Tuple[str, Optional[str]]]:
    """A ``session_end``'s terminal state and reason, or ``None`` when its state is not one."""
    state = message.get("state")
    if not isinstance(state, str) or state not in TERMINAL_STATES:
        return None
    reason = message.get("reason")
    return state, reason if isinstance(reason, str) else None
