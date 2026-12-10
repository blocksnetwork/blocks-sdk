"""Node mirrors: call.live.test.ts, multi-exchange.live.test.ts and task-coexistence.live.test.ts
in sdks/node/tests/live/sessions/."""

from __future__ import annotations

from typing import Any, Dict, Iterator, List

import pytest

from tests.live.sessions.live_harness import (
    decode_echo,
    LIVE_API_KEY,
    PROGRESS_MESSAGE,
    echo_result,
    base_url,
    live_only,
    needs_client,
    make_card,
    publish_agent,
    remove_agents,
    sessions_on,
    state_name,
    when_routed,
)

pytestmark = [live_only, sessions_on, needs_client]

OUTCOME_TIMEOUT_S = 30.0
TASK_TIMEOUT_S = 90.0
INPUTS = ["first", "second", "third"]


@pytest.fixture(scope="module")
def created_agents() -> Iterator[List[str]]:
    names: List[str] = []
    yield names
    remove_agents(names)


@pytest.fixture
def echo_provider(created_agents: List[str]) -> Iterator[str]:
    from blocks_network import start_agent_instance
    from blocks_network.types import AgentInstanceOptions

    agent_name = publish_agent("sess_py", created_agents)
    runtime = start_agent_instance(
        AgentInstanceOptions(
            card=make_card(agent_name),
            agent_name=agent_name,
            base_url=base_url(),
            on_exchange=lambda _ctx, exchange: echo_result(exchange),
            handler=lambda _task, _ctx: {"artifacts": [{"data": "task", "mimeType": "text/plain"}]},
        )
    )
    try:
        yield agent_name
    finally:
        runtime["stop"]()


@pytest.fixture
def client() -> Iterator[Any]:
    from blocks_network import BlocksClient

    blocks_client = BlocksClient.create(
        billing_mode="free", api_key=LIVE_API_KEY, base_url=base_url()
    )
    try:
        yield blocks_client
    finally:
        blocks_client.destroy()


def test_call_returns_the_outcome_of_one_exchange(client: Any, echo_provider: str) -> None:
    outcome = when_routed(lambda: client.call(echo_provider, "hello"))

    assert state_name(outcome.state) == "completed"
    assert len(outcome.artifacts) == 1
    echo = decode_echo(outcome.artifacts[0])
    assert echo == {"exchangeId": outcome.exchange_id, "text": "hello", "sdk": "python"}


def test_open_session_three_sends_close(client: Any, echo_provider: str) -> None:
    session = when_routed(lambda: client.open_session(echo_provider))
    assert state_name(session.state) == "ready"

    exchanges = [session.send(text) for text in INPUTS]
    outcomes = [ex.wait_for_outcome(timeout=OUTCOME_TIMEOUT_S) for ex in exchanges]
    session.close()

    assert [o.exchange_id for o in outcomes] == [ex.exchange_id for ex in exchanges]
    for text, exchange, outcome in zip(INPUTS, exchanges, outcomes):
        assert state_name(outcome.state) == "completed"
        assert decode_echo(outcome.artifacts[0]) == {
            "exchangeId": exchange.exchange_id,
            "text": text,
            "sdk": "python",
        }
    assert state_name(session.state) == "closed"


def test_exchange_reports_progress_before_its_outcome(client: Any, echo_provider: str) -> None:
    session = when_routed(lambda: client.open_session(echo_provider))
    exchange = session.send("hello")
    progress: List[Any] = []
    exchange.on_progress(lambda event: progress.append(event.message))

    outcome = exchange.wait_for_outcome(timeout=OUTCOME_TIMEOUT_S)
    session.close()

    assert state_name(outcome.state) == "completed"
    assert progress == [PROGRESS_MESSAGE]
    assert state_name(session.state) == "closed"


def test_a_task_completes_on_an_instance_that_serves_sessions(echo_provider: str) -> None:
    from blocks_network import TaskClient

    tasks = TaskClient.create(billing_mode="free", api_key=LIVE_API_KEY, base_url=base_url())
    try:
        task = tasks.send_message(
            agent_name=echo_provider, request_parts=[{"partId": "text", "text": "hi"}]
        )
        # A task's first dispatch can wait on the task scanner, so it gets longer than a turn.
        terminal = task.wait_for_terminal(timeout=TASK_TIMEOUT_S)
        assert terminal.get("state") == "completed", terminal.raw
        task.close()
    finally:
        tasks.destroy()


BIG_INPUT = bytes(range(256)) * 80  # 20 KB, over the 16 KB inline limit


@pytest.fixture
def file_provider(created_agents: List[str]) -> Iterator[str]:
    from blocks_network import start_agent_instance
    from blocks_network.types import AgentInstanceOptions

    def reverse_the_file(_ctx: Any, exchange: Any) -> Dict[str, Any]:
        [part] = [p for p in exchange.request_parts if getattr(p, "artifact_ref", None)]
        data = exchange.download_input_artifact(part)
        return {"artifacts": [{"data": data[::-1], "fileName": "reversed.bin"}]}

    agent_name = publish_agent("sess_pyfile", created_agents)
    runtime = start_agent_instance(
        AgentInstanceOptions(
            card=make_card(agent_name),
            agent_name=agent_name,
            base_url=base_url(),
            on_exchange=reverse_the_file,
        )
    )
    try:
        yield agent_name
    finally:
        runtime["stop"]()


def test_a_file_over_the_inline_limit_goes_each_way(client: Any, file_provider: str) -> None:
    session = when_routed(lambda: client.open_session(file_provider))
    exchange = session.send([{"partId": "doc", "file": BIG_INPUT, "fileName": "in.bin"}])

    outcome = exchange.wait_for_outcome(timeout=OUTCOME_TIMEOUT_S)
    [ref] = outcome.artifacts
    downloaded = session.download_artifact(ref)
    session.close()

    assert state_name(outcome.state) == "completed"
    assert ref["kind"] == "file"
    assert downloaded == BIG_INPUT[::-1]
