"""A session's exchanges, folded from its channel's History as a reader sees them."""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Set

from ..auth_required_terminal import auth_required_details_of_outcome
from . import wire
from .consumer_receiver import ExchangeOutcome
from .counterpart import READER_ACCEPTS
from .session_history import HistoryEntry
from .sequencing import is_sender_seq

_KNOWN_STATES = frozenset(
    {wire.STATE_OPEN, wire.STATE_READY, wire.STATE_CLOSING, *wire.TERMINAL_STATES}
)


@dataclass(frozen=True)
class TranscriptTurn:
    """One exchange of a transcript.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    exchange_id: str
    #: The creator's input, as sent.
    request_parts: List[Any]
    #: Every ``exchange_progress`` message, in order.
    progress: List[str] = field(default_factory=list)
    artifacts: List[Dict[str, Any]] = field(default_factory=list)
    #: ``None`` while the exchange is unsettled. One the end left unsettled reads failed when
    #: the session failed, else canceled.
    outcome: Optional[ExchangeOutcome] = None
    cancel_requested: bool = False


@dataclass(frozen=True)
class SessionTranscript:
    """A session's exchanges as its channel's History holds them. Timestamps are ISO 8601.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    session_id: str
    agent_name: str
    state: str
    created_at: str
    turns: List[TranscriptTurn]
    reason: Optional[str] = None
    ended_at: Optional[str] = None


@dataclass(frozen=True)
class SessionReadGrant:
    """What ``POST /api/v1/sessions/{sessionId}/read-token`` answers."""

    session_id: str
    agent_name: str
    session_channel: str
    pam_token: str
    ttl_minutes: float
    reader_transport_uuid: str
    consumer_transport_uuid: str
    provider_transport_uuid: str
    backend_transport_uuid: str
    state: str
    created_at: str
    reason: Optional[str] = None
    ended_at: Optional[str] = None


_GRANT_STRINGS = (
    ("sessionId", "session_id"),
    ("agentName", "agent_name"),
    ("sessionChannel", "session_channel"),
    ("pamToken", "pam_token"),
    ("readerTransportUuid", "reader_transport_uuid"),
    ("consumerTransportUuid", "consumer_transport_uuid"),
    ("providerTransportUuid", "provider_transport_uuid"),
    ("backendTransportUuid", "backend_transport_uuid"),
    ("createdAt", "created_at"),
)
_READ_GRANT_ROUTE = "POST /api/v1/sessions/{sessionId}/read-token"


def parse_read_grant(body: Any, session_id: str) -> SessionReadGrant:
    value = body if isinstance(body, dict) else {}
    invalid = [
        wire_name
        for wire_name, _ in _GRANT_STRINGS
        if not isinstance(value.get(wire_name), str) or not value.get(wire_name)
    ]
    ttl = value.get("ttlMinutes")
    if not isinstance(ttl, (int, float)) or isinstance(ttl, bool):
        invalid.append("ttlMinutes")
    state = value.get("state")
    if not isinstance(state, str) or state not in _KNOWN_STATES:
        invalid.append("state")
    if invalid:
        raise ValueError(f"{_READ_GRANT_ROUTE} returned an invalid grant: {', '.join(invalid)}")
    if value["sessionId"] != session_id:
        raise ValueError(
            f"{_READ_GRANT_ROUTE} returned the grant of another session ({value['sessionId']})"
        )
    reason, ended_at = value.get("reason"), value.get("endedAt")
    return SessionReadGrant(
        **{attr: value[wire_name] for wire_name, attr in _GRANT_STRINGS},
        ttl_minutes=ttl,
        state=value["state"],
        reason=reason if isinstance(reason, str) else None,
        ended_at=ended_at if isinstance(ended_at, str) else None,
    )


Body = Dict[str, Any]


def _party_of(grant: SessionReadGrant, publisher: Optional[str]) -> Optional[str]:
    if publisher == grant.consumer_transport_uuid:
        return "creator"
    if publisher == grant.provider_transport_uuid:
        return "instance"
    if publisher == grant.backend_transport_uuid:
        return "backend"
    return None


def _trusted(grant: SessionReadGrant, entry: HistoryEntry, seen: Set[str]) -> Optional[Body]:
    """The trust check and dedup: the message if its publisher may send its type on this
    session, once."""
    _, publisher, message = entry
    if not isinstance(message, dict):
        return None
    message_type = message.get("type")
    if not isinstance(message_type, str) or message.get("sessionId") != grant.session_id:
        return None
    party = _party_of(grant, publisher)
    if party is None or message_type not in READER_ACCEPTS[party]:
        return None
    seq = message.get("seq")
    # As the receiver classifies it: the backend's ``session_end`` carries no ``seq``, or the
    # notice ``seq`` 0.
    if party == "backend":
        if "seq" in message and not (
            isinstance(seq, int) and not isinstance(seq, bool) and seq == wire.BACKEND_NOTICE_SEQ
        ):
            return None
    else:
        if not is_sender_seq(seq):
            return None
        key = f"{party}:{seq}"
        if key in seen:
            return None
        seen.add(key)
    return message


def _text(body: Body, key: str) -> Optional[str]:
    value = body.get(key)
    return value if isinstance(value, str) else None


@dataclass
class _Turn:
    exchange_id: str
    request_parts: List[Any]
    progress: List[str] = field(default_factory=list)
    artifacts: List[Dict[str, Any]] = field(default_factory=list)
    outcome: Optional[ExchangeOutcome] = None
    cancel_requested: bool = False


@dataclass
class _Fold:
    turns: Dict[str, _Turn] = field(default_factory=dict)
    state: str = wire.STATE_OPEN
    reason: Optional[str] = None

    def pending(self, exchange_id: Any) -> Optional[_Turn]:
        """The turn an exchange message names, while it is still unsettled."""
        turn = self.turns.get(exchange_id) if isinstance(exchange_id, str) else None
        return turn if turn is not None and turn.outcome is None else None


def _fold_exchange(fold: _Fold, body: Body) -> None:
    exchange_id = body.get("exchangeId")
    if not isinstance(exchange_id, str) or exchange_id in fold.turns:
        return
    parts = body.get("requestParts")
    fold.turns[exchange_id] = _Turn(exchange_id, list(parts) if isinstance(parts, list) else [])


def _fold_cancel(fold: _Fold, body: Body) -> None:
    turn = fold.pending(body.get("exchangeId"))
    if turn is not None:
        turn.cancel_requested = True


def _fold_progress(fold: _Fold, body: Body) -> None:
    turn = fold.pending(body.get("exchangeId"))
    message = _text(body, "message")
    if turn is not None and message is not None:
        turn.progress.append(message)


def _fold_artifact(fold: _Fold, body: Body) -> None:
    turn = fold.pending(body.get("exchangeId"))
    if turn is not None and body.get("artifactRef"):
        turn.artifacts.append(body["artifactRef"])


def _fold_outcome(fold: _Fold, body: Body) -> None:
    turn = fold.pending(body.get("exchangeId"))
    state = _text(body, "state")
    if turn is None or state not in wire.OUTCOME_STATES:
        return
    turn.outcome = ExchangeOutcome(
        turn.exchange_id,
        state,
        error=_text(body, "error"),
        reason=_text(body, "reason"),
        artifacts=turn.artifacts,
        details=auth_required_details_of_outcome(body),
    )


def _fold_ready(fold: _Fold, _body: Body) -> None:
    if fold.state == wire.STATE_OPEN:
        fold.state = wire.STATE_READY


def _fold_close(fold: _Fold, _body: Body) -> None:
    # The creator asked to close; the instance's ``session_end`` still decides how it ended.
    if fold.state in (wire.STATE_OPEN, wire.STATE_READY):
        fold.state = wire.STATE_CLOSING


def _fold_end(fold: _Fold, body: Body) -> None:
    state = _text(body, "state")
    if fold.state in wire.TERMINAL_STATES or state not in wire.TERMINAL_STATES:
        return
    fold.state = state
    fold.reason = _text(body, "reason")


_FOLDS: Mapping[str, Callable[[_Fold, Body], None]] = {
    wire.EXCHANGE: _fold_exchange,
    wire.EXCHANGE_CANCEL: _fold_cancel,
    wire.EXCHANGE_PROGRESS: _fold_progress,
    wire.EXCHANGE_ARTIFACT: _fold_artifact,
    wire.EXCHANGE_OUTCOME: _fold_outcome,
    wire.SESSION_READY: _fold_ready,
    wire.SESSION_CLOSE: _fold_close,
    wire.SESSION_END: _fold_end,
}


def _settled_by_end(turn: _Turn, state: str, reason: Optional[str]) -> ExchangeOutcome:
    """As the consumer's receiver settles them: failed with the session's reason, otherwise
    canceled."""
    if state == wire.STATE_FAILED:
        return ExchangeOutcome(
            turn.exchange_id, wire.OUTCOME_FAILED, error=reason or None, artifacts=turn.artifacts
        )
    return ExchangeOutcome(turn.exchange_id, wire.OUTCOME_CANCELED, artifacts=turn.artifacts)


def _frozen(turn: _Turn, outcome: Optional[ExchangeOutcome]) -> TranscriptTurn:
    if outcome is not None:
        outcome = dataclasses.replace(outcome, artifacts=list(outcome.artifacts))
    return TranscriptTurn(
        exchange_id=turn.exchange_id,
        request_parts=list(turn.request_parts),
        progress=list(turn.progress),
        artifacts=list(turn.artifacts),
        outcome=outcome,
        cancel_requested=turn.cancel_requested,
    )


def build_transcript(
    grant: SessionReadGrant, history: Sequence[HistoryEntry]
) -> SessionTranscript:
    """History, oldest first, folded into turns; the row's end, once recorded, wins over
    History's."""
    seen: Set[str] = set()
    fold = _Fold()
    for entry in history:
        body = _trusted(grant, entry, seen)
        if body is None:
            continue
        # After the first end only the creator's late input is kept, and the end settles it as
        # it settles every unsettled turn: nothing else changes a turn the receiver would
        # already have settled.
        if fold.state in wire.TERMINAL_STATES and body["type"] != wire.EXCHANGE:
            continue
        apply = _FOLDS.get(body["type"])
        if apply is not None:
            apply(fold, body)
    recorded = grant.ended_at is not None
    state = grant.state if recorded else fold.state
    reason = grant.reason if recorded else fold.reason
    ended = state in wire.TERMINAL_STATES
    return SessionTranscript(
        session_id=grant.session_id,
        agent_name=grant.agent_name,
        state=state,
        reason=reason or None,
        created_at=grant.created_at,
        ended_at=grant.ended_at,
        turns=[
            _frozen(
                turn,
                _settled_by_end(turn, state, reason)
                if ended and turn.outcome is None
                else turn.outcome,
            )
            for turn in fold.turns.values()
        ],
    )
