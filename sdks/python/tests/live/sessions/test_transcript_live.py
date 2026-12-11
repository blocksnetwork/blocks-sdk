"""Node mirror: transcript.live.test.ts in sdks/node/tests/live/sessions/.

A second client reads and follows a live session through two exchanges and its close."""

from __future__ import annotations

import threading
import time
from typing import Any, Callable, Iterator, List

import pytest

from tests.live.sessions.live_harness import (
    LIVE_API_KEY,
    base_url,
    echo_result,
    live_only,
    make_card,
    needs_client,
    publish_agent,
    remove_agents,
    sessions_on,
    when_routed,
)

pytestmark = [live_only, sessions_on, needs_client]

OUTCOME_TIMEOUT_S = 30.0
FOLLOW_TIMEOUT_S = 30.0


def wait_for(predicate: Callable[[], bool], what: str) -> None:
    deadline = time.monotonic() + FOLLOW_TIMEOUT_S
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.05)


def new_client() -> Any:
    from blocks_network import BlocksClient

    return BlocksClient.create(billing_mode="free", api_key=LIVE_API_KEY, base_url=base_url())


@pytest.fixture(scope="module")
def echo_provider() -> Iterator[str]:
    from blocks_network import start_agent_instance
    from blocks_network.types import AgentInstanceOptions

    created: List[str] = []
    agent_name = publish_agent("transcript_py", created)
    runtime = start_agent_instance(
        AgentInstanceOptions(
            card=make_card(agent_name),
            agent_name=agent_name,
            base_url=base_url(),
            on_exchange=lambda _ctx, exchange: echo_result(exchange),
        )
    )
    try:
        yield agent_name
    finally:
        runtime["stop"]()
        remove_agents(created)


@pytest.fixture
def clients() -> Iterator[List[Any]]:
    made = [new_client(), new_client()]
    try:
        yield made
    finally:
        for client in made:
            client.destroy()


def test_a_reader_reads_and_follows_a_live_session_through_its_close(
    clients: List[Any], echo_provider: str
) -> None:
    creator, reader = clients
    session = when_routed(lambda: creator.open_session(echo_provider))
    first = session.send("one")
    assert first.wait_for_outcome(timeout=OUTCOME_TIMEOUT_S).state == "completed"

    updates: List[Any] = []
    lock = threading.Lock()

    def on_update(transcript: Any) -> None:
        with lock:
            updates.append(transcript)

    follow = reader.follow_transcript(session.session_id, on_update)
    assert len(updates) == 1
    assert [(t.exchange_id, t.outcome.state) for t in updates[0].turns] == [
        (first.exchange_id, "completed")
    ]

    second = session.send("two")
    assert second.wait_for_outcome(timeout=OUTCOME_TIMEOUT_S).state == "completed"
    wait_for(
        lambda: [t.outcome and t.outcome.state for t in updates[-1].turns]
        == ["completed", "completed"],
        "the second turn's outcome in the follow",
    )
    for update in updates:
        ids = [t.exchange_id for t in update.turns]
        assert len(ids) == len(set(ids)), "a turn was applied twice"

    live = reader.read_transcript(session.session_id)
    assert (live.state, live.ended_at) == ("ready", None)
    assert [t.exchange_id for t in live.turns] == [first.exchange_id, second.exchange_id]

    session.close()
    wait_for(lambda: not reader._follows, "the follow to stop at the end")
    assert updates[-1].state == "closed"
    assert sum(u.state == "closed" for u in updates) == 1
    assert follow.transcript is updates[-1]

    ended = reader.read_transcript(session.session_id)
    assert ended.state == "closed"
    assert [t.exchange_id for t in ended.turns] == [first.exchange_id, second.exchange_id]

    after: List[Any] = []
    reader.follow_transcript(session.session_id, after.append)
    assert [u.state for u in after] == ["closed"]
    assert not reader._follows


def test_an_unknown_session_is_refused(clients: List[Any], echo_provider: str) -> None:
    from blocks_network import SessionNotFoundError

    with pytest.raises(SessionNotFoundError):
        clients[1].read_transcript("S-00000000-0000-0000-0000-000000000000")
