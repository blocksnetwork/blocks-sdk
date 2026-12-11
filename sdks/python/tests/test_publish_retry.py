from __future__ import annotations

import pytest
from pubnub.errors import (
    PNERR_CLIENT_ERROR,
    PNERR_CLIENT_TIMEOUT,
    PNERR_CONNECTION_ERROR,
    PNERR_SERVER_ERROR,
    PNERR_UNKNOWN_ERROR,
)
from pubnub.exceptions import PubNubException

from blocks_network._session.publish_retry import is_retriable_publish_error


def pubnub_error(status_code: int, pn_error: str) -> PubNubException:
    return PubNubException(pn_error=pn_error, errormsg="failed", status_code=status_code)


@pytest.mark.parametrize(
    "exc, retriable",
    [
        pytest.param(pubnub_error(0, PNERR_CONNECTION_ERROR), True, id="a network failure"),
        pytest.param(pubnub_error(0, PNERR_CLIENT_TIMEOUT), True, id="a timeout"),
        pytest.param(pubnub_error(429, PNERR_CLIENT_ERROR), True, id="429"),
        pytest.param(pubnub_error(500, PNERR_SERVER_ERROR), True, id="500"),
        pytest.param(pubnub_error(503, PNERR_SERVER_ERROR), True, id="503"),
        pytest.param(pubnub_error(400, PNERR_CLIENT_ERROR), False, id="400"),
        pytest.param(pubnub_error(403, PNERR_CLIENT_ERROR), False, id="403, a PAM or policy refusal"),
        pytest.param(pubnub_error(413, PNERR_CLIENT_ERROR), False, id="413"),
        pytest.param(pubnub_error(0, PNERR_UNKNOWN_ERROR), False, id="an unknown failure"),
        pytest.param(RuntimeError("session no longer open"), False, id="an error that is not PubNub's"),
    ],
)
def test_is_retriable_publish_error(exc: BaseException, retriable: bool) -> None:
    assert is_retriable_publish_error(exc) is retriable
