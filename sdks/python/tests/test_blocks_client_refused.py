"""BlocksClient refuses sessions: the session wire the backend serves is in the Node SDK only."""

from __future__ import annotations

from typing import Any

import pytest

from blocks_network import SessionError
from tests.test_blocks_client import Harness


@pytest.fixture
def h(monkeypatch: pytest.MonkeyPatch) -> Any:
    harness = Harness(monkeypatch)
    yield harness
    harness.teardown()


@pytest.mark.parametrize("opens", [
    lambda client: client.open_session("echo-agent"),
    lambda client: client.call("echo-agent", "hi"),
])
def test_refuses_a_session_at_once_and_calls_no_backend(h: Harness, opens: Any) -> None:
    client = h.client()

    with pytest.raises(SessionError) as raised:
        opens(client)

    assert raised.value.code == "sessions_need_node_sdk"
    assert "Node SDK" in str(raised.value)
    assert h.backend.requests == []
