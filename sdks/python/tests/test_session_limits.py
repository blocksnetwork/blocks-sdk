"""A provider session's idle and exchange limits, and the session_new an instance accepts."""

from __future__ import annotations

from typing import Any

import pytest

from blocks_network._session.exchange_input import declared_inputs
from blocks_network._session.instance_sessions import parse_session_offer
from blocks_network._session.session_limits import (
    SESSION_LIFETIME_S,
    resolve_session_limits,
    session_limit_s,
)

from tests.session_provider_fakes import session_new


@pytest.mark.parametrize(
    "option,card_max,expected",
    [
        pytest.param(None, None, 600, id="default"),
        pytest.param(120, None, 120, id="option"),
        pytest.param(900, 300, 300, id="card-is-a-ceiling"),
        pytest.param(None, 300, 300, id="card-caps-the-default"),
        pytest.param(100, 300, 100, id="option-under-the-card"),
        pytest.param(SESSION_LIFETIME_S + 1, None, SESSION_LIFETIME_S, id="lifetime-caps-option"),
        pytest.param(None, SESSION_LIFETIME_S * 2, 600, id="lifetime-caps-card"),
        pytest.param(0, None, 600, id="zero-ignored"),
        pytest.param(1.5, "60", 600, id="non-integers-ignored"),
        pytest.param(True, False, 600, id="booleans-ignored"),
        pytest.param(1, 1, 1, id="smallest"),
    ],
)
def test_takes_the_option_else_the_default_never_past_the_card_or_the_lifetime(
    option: Any, card_max: Any, expected: int
) -> None:
    assert session_limit_s(option, card_max, 600) == expected


def test_reads_both_maxima_from_the_cards_runtime() -> None:
    card = {"runtime": {"maxSessionIdleSec": 30, "maxExchangeSec": 45}}

    limits = resolve_session_limits(None, 10, card)

    assert (limits.idle_s, limits.exchange_s) == (30, 10)
    assert resolve_session_limits(None, None, {}).exchange_s == 3_600


def test_parses_an_offer_with_no_org_and_no_claims() -> None:
    offer = parse_session_offer(session_new("s1", orgId=None, callerClaims="x"))

    assert offer is not None
    assert (offer.session_id, offer.channel, offer.creator_id, offer.backend_id) == (
        "s1",
        "sess.s1",
        "con-creator",
        "blocks-backend",
    )
    assert (offer.org_id, offer.caller_claims) == (None, {})


@pytest.mark.parametrize(
    "fields",
    [
        {"type": "session_ready"},
        {"sessionId": ""},
        {"channel": None},
        {"pamToken": 1},
        {"creatorId": ""},
        {"backendId": None},
        {"orgId": ""},
        {"ttlMinutes": 0},
        {"ttlMinutes": True},
        {"ttlMinutes": "60"},
    ],
)
def test_ignores_a_malformed_offer(fields: Any) -> None:
    assert parse_session_offer(session_new("s1", **fields)) is None
    assert parse_session_offer(["session_new"]) is None


def test_reads_the_cards_declared_inputs_and_ignores_malformed_ones() -> None:
    card = {
        "io": {
            "inputs": [
                {"id": "prompt", "required": True},
                {"id": "image"},
                {"id": 3, "required": True},
                "audio",
            ]
        }
    }

    assert declared_inputs(card) == [("prompt", True), ("image", False)]
    assert declared_inputs({}) == []
