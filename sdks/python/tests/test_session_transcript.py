"""build_transcript: the reader's trust check and fold. Node mirror: tests/session-transcript.test.ts."""

from __future__ import annotations

import dataclasses
import itertools
import json
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional

from blocks_network._session.consumer_receiver import ExchangeOutcome
from blocks_network._session.counterpart import READER_ACCEPTS
from blocks_network._session.session_history import HistoryEntry
from blocks_network._session.transcript import (
    TranscriptTurn,
    build_transcript,
    parse_read_grant,
)

GRANT = parse_read_grant(
    {
        "sessionId": "s1",
        "agentName": "session_echo",
        "sessionChannel": "sess.s1",
        "pamToken": "read-token",
        "ttlMinutes": 60,
        "readerTransportUuid": "obs-1",
        "consumerTransportUuid": "con-1",
        "providerTransportUuid": "AG-session_echo-1",
        "backendTransportUuid": "blocks-backend-playground",
        "state": "open",
        "reason": None,
        "createdAt": "2026-12-04T14:00:00.000Z",
        "endedAt": None,
    },
    "s1",
)
REPLY = {"kind": "inline", "mimeType": "text/plain", "size": 2, "data": "aGk="}

_timetokens = itertools.count(17_000_000_000_000_000, 10)
_seqs: Dict[str, int] = defaultdict(int)


def frm(uuid: Optional[str], type_: str, **fields: Any) -> HistoryEntry:
    _seqs[uuid or ""] += 1
    message = {"type": type_, "sessionId": "s1", "seq": _seqs[uuid or ""], **fields}
    return next(_timetokens), uuid, message


def creator(type_: str, **fields: Any) -> HistoryEntry:
    return frm(GRANT.consumer_transport_uuid, type_, **fields)


def instance(type_: str, **fields: Any) -> HistoryEntry:
    return frm(GRANT.provider_transport_uuid, type_, **fields)


def backend_end(state: str, reason: str) -> HistoryEntry:
    message = {"type": "session_end", "sessionId": "s1", "state": state, "reason": reason}
    return next(_timetokens), GRANT.backend_transport_uuid, message


def with_seq(entry: HistoryEntry, seq: Any) -> HistoryEntry:
    timetoken, uuid, message = entry
    message = {k: v for k, v in message.items() if k != "seq"}
    if seq is not _ABSENT:
        message["seq"] = seq
    return timetoken, uuid, message


_ABSENT = object()


def parts(text: str) -> List[Dict[str, str]]:
    return [{"partId": "text", "text": text}]


def test_reads_turns_their_outcomes_and_the_ending_from_history() -> None:
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            creator("exchange", exchangeId="e1", requestParts=parts("hello")),
            instance("exchange_progress", exchangeId="e1", message="thinking"),
            instance("exchange_artifact", exchangeId="e1", artifactRef=REPLY),
            instance("exchange_outcome", exchangeId="e1", state="completed"),
            creator("exchange", exchangeId="e2", requestParts=parts("stop")),
            creator("exchange_cancel", exchangeId="e2"),
            instance("exchange_outcome", exchangeId="e2", state="canceled", reason="consumer_canceled"),
            creator("session_close"),
            instance("session_end", state="closed", reason="consumer_closed"),
        ],
    )

    assert (transcript.session_id, transcript.state, transcript.reason) == (
        "s1",
        "closed",
        "consumer_closed",
    )
    assert transcript.turns == [
        TranscriptTurn(
            exchange_id="e1",
            request_parts=parts("hello"),
            progress=["thinking"],
            artifacts=[REPLY],
            outcome=ExchangeOutcome("e1", "completed", artifacts=[REPLY]),
        ),
        TranscriptTurn(
            exchange_id="e2",
            request_parts=parts("stop"),
            outcome=ExchangeOutcome("e2", "canceled", reason="consumer_canceled"),
            cancel_requested=True,
        ),
    ]


def test_drops_what_a_publisher_may_not_send() -> None:
    """Input from the instance, replies or endings from the creator, anything from a stranger
    or another session."""
    tt, uuid, message = instance("exchange_outcome", exchangeId="e1", state="failed")
    other_session = (tt, uuid, {**message, "sessionId": "s2"})
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            instance("exchange", exchangeId="forged", requestParts=parts("injected")),
            creator("exchange", exchangeId="e1", requestParts=parts("hello")),
            creator("exchange_artifact", exchangeId="e1", artifactRef=REPLY),
            creator("exchange_outcome", exchangeId="e1", state="completed"),
            instance("exchange_cancel", exchangeId="e1"),
            frm("obs-2", "exchange_outcome", exchangeId="e1", state="completed"),
            (1, None, {"type": "session_end", "sessionId": "s1", "state": "failed"}),
            other_session,
            creator("session_end", state="failed", reason="provider_error"),
        ],
    )

    assert transcript.state == "ready"
    assert transcript.turns == [TranscriptTurn(exchange_id="e1", request_parts=parts("hello"))]


def test_reads_a_message_history_holds_twice_once() -> None:
    progress = instance("exchange_progress", exchangeId="e1", message="once")
    transcript = build_transcript(
        GRANT,
        [
            creator("exchange", exchangeId="e1", requestParts=[]),
            progress,
            (progress[0] + 1, progress[1], progress[2]),
        ],
    )
    assert transcript.turns[0].progress == ["once"]


def test_a_failed_end_settles_an_unsettled_turn_failed_and_the_recorded_end_wins() -> None:
    history = [
        instance("session_ready"),
        creator("exchange", exchangeId="e1", requestParts=[]),
        backend_end("failed", "instance_lost"),
    ]

    from_history = build_transcript(GRANT, history)
    recorded = build_transcript(
        dataclasses.replace(
            GRANT, state="failed", reason="route_lost", ended_at="2026-12-04T15:00:00.000Z"
        ),
        history,
    )

    assert (from_history.state, from_history.reason) == ("failed", "instance_lost")
    assert from_history.turns[0].outcome == ExchangeOutcome("e1", "failed", error="instance_lost")
    assert (recorded.state, recorded.reason, recorded.ended_at) == (
        "failed",
        "route_lost",
        "2026-12-04T15:00:00.000Z",
    )


def test_leaves_a_live_sessions_unsettled_turn_without_an_outcome() -> None:
    transcript = build_transcript(
        GRANT, [instance("session_ready"), creator("exchange", exchangeId="e1", requestParts=[])]
    )
    assert transcript.state == "ready"
    assert transcript.turns[0].outcome is None


def test_a_close_settles_an_unsettled_turn_canceled() -> None:
    transcript = build_transcript(
        GRANT,
        [
            creator("exchange", exchangeId="e1", requestParts=[]),
            instance("session_end", state="closed", reason="provider_closed"),
        ],
    )
    assert transcript.turns[0].outcome == ExchangeOutcome("e1", "canceled")


def test_keeps_a_failed_outcomes_error_and_every_output_in_order() -> None:
    second = {**REPLY, "data": "aGkh"}
    transcript = build_transcript(
        GRANT,
        [
            creator("exchange", exchangeId="e1", requestParts=[]),
            instance("exchange_artifact", exchangeId="e1", artifactRef=REPLY),
            instance("exchange_artifact", exchangeId="e1", artifactRef=second),
            instance("exchange_outcome", exchangeId="e1", state="failed", error="handler_error"),
        ],
    )
    assert transcript.turns[0].outcome == ExchangeOutcome(
        "e1", "failed", error="handler_error", artifacts=[REPLY, second]
    )


def test_keeps_an_auth_required_outcomes_connect_details() -> None:
    details = {
        "integration": "salesforce",
        "reason": "not_connected",
        "connectUrl": "https://app.example/connect/o/salesforce",
    }
    transcript = build_transcript(
        GRANT,
        [
            creator("exchange", exchangeId="e1", requestParts=[]),
            instance(
                "exchange_outcome", exchangeId="e1", state="failed", error="auth_required", details=details
            ),
        ],
    )
    assert transcript.turns[0].outcome == ExchangeOutcome(
        "e1", "failed", error="auth_required", details=details
    )


def test_changes_nothing_about_a_turn_once_its_outcome_is_in() -> None:
    transcript = build_transcript(
        GRANT,
        [
            creator("exchange", exchangeId="e1", requestParts=[]),
            instance("exchange_outcome", exchangeId="e1", state="completed"),
            instance("exchange_progress", exchangeId="e1", message="late"),
            instance("exchange_artifact", exchangeId="e1", artifactRef=REPLY),
            instance("exchange_outcome", exchangeId="e1", state="failed", error="late"),
            creator("exchange_cancel", exchangeId="e1"),
        ],
    )
    turn = transcript.turns[0]
    assert (turn.progress, turn.artifacts, turn.cancel_requested) == ([], [], False)
    assert turn.outcome == ExchangeOutcome("e1", "completed")


def test_settles_at_the_first_end() -> None:
    """An instance's outcome after the backend ended the session changes nothing."""
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            creator("exchange", exchangeId="e1", requestParts=[]),
            backend_end("closed", "admin_closed"),
            instance("exchange_outcome", exchangeId="e1", state="completed"),
            instance("session_end", state="failed", reason="provider_error"),
        ],
    )
    assert (transcript.state, transcript.reason) == ("closed", "admin_closed")
    assert transcript.turns[0].outcome == ExchangeOutcome("e1", "canceled")


def test_drops_a_bad_counterpart_seq_and_a_backend_end_carrying_a_sender_seq() -> None:
    ended = backend_end("failed", "route_lost")
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            *[
                with_seq(creator("exchange", exchangeId=f"bad{i}", requestParts=[]), seq)
                for i, seq in enumerate([0, -1, 1.5, "7", True, _ABSENT])
            ],
            with_seq(ended, 4),
        ],
    )
    assert transcript.turns == []
    assert transcript.state == "ready"
    assert build_transcript(GRANT, [with_seq(ended, 0)]).state == "failed"


def test_reads_closing_once_the_creator_asks_to_close_until_the_end_arrives() -> None:
    closing = [instance("session_ready"), creator("session_close")]
    assert build_transcript(GRANT, closing).state == "closing"
    ended = build_transcript(
        GRANT, [*closing, instance("session_end", state="closed", reason="consumer_closed")]
    )
    assert (ended.state, ended.reason) == ("closed", "consumer_closed")


def test_keeps_the_creators_input_that_reaches_history_after_the_end_settled_by_it() -> None:
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            backend_end("closed", "admin_closed"),
            creator("exchange", exchangeId="late", requestParts=parts("in flight")),
            instance("exchange_outcome", exchangeId="late", state="completed"),
        ],
    )
    assert transcript.turns == [
        TranscriptTurn(
            exchange_id="late",
            request_parts=parts("in flight"),
            outcome=ExchangeOutcome("late", "canceled"),
        )
    ]


def test_reader_accepts_matches_the_shared_fixture() -> None:
    """Node holds the same fixture against its READER_ACCEPTS, so the two SDKs read alike."""
    path = Path(__file__).resolve().parents[3] / "fixtures" / "sessions" / "reader-accepts.json"
    expected = json.loads(path.read_text(encoding="utf-8"))["readerAccepts"]
    assert {party: sorted(types) for party, types in READER_ACCEPTS.items()} == {
        party: sorted(types) for party, types in expected.items()
    }


def test_an_ending_whose_state_is_not_a_string_is_dropped_and_later_folds_still_apply() -> None:
    transcript = build_transcript(
        GRANT,
        [
            instance("session_ready"),
            instance("session_end", state=["closed"], reason="x"),
            instance("exchange_outcome", exchangeId="none", state={"bad": 1}),
            creator("exchange", exchangeId="e1", requestParts=[]),
            instance("session_end", state="closed", reason="consumer_closed"),
        ],
    )
    assert (transcript.state, transcript.reason) == ("closed", "consumer_closed")
    assert transcript.turns[0].outcome == ExchangeOutcome("e1", "canceled")
