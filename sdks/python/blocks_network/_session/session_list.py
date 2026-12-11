"""``GET /api/v1/sessions``: the caller's session list."""

from __future__ import annotations

import urllib.parse
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, Iterable, List, Optional, Union

from . import wire

_ALL_STATES = frozenset(
    {wire.STATE_OPEN, wire.STATE_READY, wire.STATE_CLOSING, *wire.TERMINAL_STATES}
)

_REQUIRED_STRINGS = (
    ("sessionId", "session_id"),
    ("agentId", "agent_id"),
    ("agentName", "agent_name"),
    ("state", "state"),
    ("createdAt", "created_at"),
)
_SCOPES = frozenset({"owned", "provider"})


@dataclass(frozen=True)
class SessionListRow:
    """One row of the session list. Timestamps are ISO 8601 strings."""

    session_id: str
    agent_id: str
    agent_name: str
    org_id: Optional[str]
    state: str
    reason: Optional[str]
    result: Optional[str]
    created_at: str
    ended_at: Optional[str]
    close_requested_at: Optional[str]
    # ``owned`` scope only: pass it to ``open_session`` to replay the open after a restart.
    # ``None`` when the open had none, and in ``provider`` scope.
    idempotency_key: Optional[str] = None


@dataclass(frozen=True)
class SessionListPage:
    sessions: List[SessionListRow]
    # Pass as ``cursor`` for the following page; ``None`` on the last.
    next: Optional[str]


def _time_param(value: Union[datetime, str]) -> str:
    if not isinstance(value, datetime):
        return value
    # The backend takes UTC with a trailing Z; a naive datetime is read as UTC.
    utc = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    return utc.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def list_sessions_query(
    *,
    scope: Optional[str] = None,
    state: Union[None, str, Iterable[str]] = None,
    agent_name: Optional[str] = None,
    counterparty_org_id: Optional[str] = None,
    created_at_start: Union[None, datetime, str] = None,
    created_at_end: Union[None, datetime, str] = None,
    limit: Optional[int] = None,
    cursor: Optional[str] = None,
) -> str:
    """The query string of the list call; an option left out is left to the backend's default."""
    if scope is not None and scope not in _SCOPES:
        raise ValueError(f"scope must be 'owned' or 'provider', got {scope!r}")
    states = [state] if isinstance(state, str) else list(state or [])
    unknown = [s for s in states if s not in _ALL_STATES]
    if unknown:
        raise ValueError(f"unknown session state: {', '.join(unknown)}")
    if limit is not None and not 1 <= limit <= 100:
        raise ValueError("limit must be between 1 and 100")
    params: Dict[str, str] = {}
    for name, value in (
        ("scope", scope),
        ("state", ",".join(states) if states else None),
        ("agentName", agent_name),
        ("counterpartyOrgId", counterparty_org_id),
        ("createdAtStart", None if created_at_start is None else _time_param(created_at_start)),
        ("createdAtEnd", None if created_at_end is None else _time_param(created_at_end)),
        ("limit", None if limit is None else str(limit)),
        ("cursor", cursor),
    ):
        if value is not None:
            params[name] = value
    return f"?{urllib.parse.urlencode(params)}" if params else ""


def parse_session_list_page(body: Any) -> SessionListPage:
    value = body if isinstance(body, dict) else {}
    rows = value.get("sessions")
    if not isinstance(rows, list):
        raise ValueError("GET /api/v1/sessions returned an invalid page: sessions")
    next_cursor = value.get("next")
    if next_cursor is not None and not isinstance(next_cursor, str):
        raise ValueError("GET /api/v1/sessions returned an invalid page: next")
    parsed: List[SessionListRow] = []
    for index, row in enumerate(rows):
        row = row if isinstance(row, dict) else {}
        invalid = [
            wire_name
            for wire_name, _ in _REQUIRED_STRINGS
            if not isinstance(row.get(wire_name), str) or not row.get(wire_name)
        ]
        if invalid:
            raise ValueError(
                f"GET /api/v1/sessions returned an invalid row {index}: {', '.join(invalid)}"
            )
        key = row.get("idempotencyKey")
        parsed.append(
            SessionListRow(
                session_id=row["sessionId"],
                agent_id=row["agentId"],
                agent_name=row["agentName"],
                org_id=row.get("orgId"),
                state=row["state"],
                reason=row.get("reason"),
                result=row.get("result"),
                created_at=row["createdAt"],
                ended_at=row.get("endedAt"),
                close_requested_at=row.get("closeRequestedAt"),
                idempotency_key=key if isinstance(key, str) else None,
            )
        )
    return SessionListPage(parsed, next_cursor)
