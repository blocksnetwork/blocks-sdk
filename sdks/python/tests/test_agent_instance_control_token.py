"""Which control token the instance's control client runs on: StartTask's, for a connect from
before the session wire, or the instance's own renewed one for a session-wire connect, and what a
refused control token does to each."""

from __future__ import annotations

import threading
import json
import time
import urllib.error
from contextlib import contextmanager
from io import BytesIO
from typing import Any, Callable, Iterator, List, Optional, Tuple
from unittest.mock import MagicMock, patch

from blocks_network.agent_auth import AgentAuth, ControlToken
from blocks_network.agent_registry import AgentEntry, ConnectAgentResult
from blocks_network.protocol_version import SESSION_WIRE_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS
from blocks_network.types import AgentInstanceOptions

from blocks_network.control_token_renewal import ControlTokenRenewal
from tests.conftest import minimal_card
from tests.manual_scheduler import ManualScheduler
from tests.test_agent_instance_p3 import _make_mock_pubnub
from tests.test_dual_instance import MOCK_CDM_CONFIG

_ENTRY = AgentEntry(agent_name="test_agent", name="Test Agent", listing="public", billing_mode="free")


@contextmanager
def _started(
    pam_token: str,
    ttl_minutes: Optional[float],
    scheduler: Optional[ManualScheduler] = None,
    handler: Callable[..., Any] = lambda task, ctx: None,
) -> Iterator[Tuple[MagicMock, List[MagicMock]]]:
    """Yields the control client and every client created; they stay fakes while the block runs.
    With ``scheduler``, the control token renewal runs on its time."""
    from blocks_network.agent_instance import start_agent_instance

    created: List[MagicMock] = []

    def create_pn(*args, **kwargs):
        created.append(_make_mock_pubnub())
        return created[-1]

    connect_result = ConnectAgentResult(
        pam_token=pam_token,
        pam_token_ttl_minutes=ttl_minutes,
        control_channel="agent.test-agent-id.control",
        instance_id="AG-test_agent-minted",
    )
    def renewal(**kwargs):
        if scheduler is None:
            return ControlTokenRenewal(**kwargs)
        return ControlTokenRenewal(**kwargs, scheduler=scheduler, now=lambda: scheduler.now_ms / 1000)

    with (
        patch("blocks_network.agent_instance.ControlTokenRenewal", side_effect=renewal),
        patch("blocks_network.agent_instance.create_pubnub_client", side_effect=create_pn),
        patch("blocks_network.agent_instance.fetch_cdm_config", return_value=MOCK_CDM_CONFIG),
        patch("blocks_network.agent_instance.get_agent", return_value=_ENTRY),
        patch("blocks_network.agent_registry.connect_agent", return_value=connect_result),
    ):
        handle = start_agent_instance(
            AgentInstanceOptions(card=minimal_card(), agent_name="test_agent", handler=handler)
        )
        # Lets a test stop the instance while a call of its is still in flight.
        created[0].stop_instance = handle["stop"]
        try:
            yield created[0], created
        finally:
            handle["stop"]()


def _run_start_task(control: MagicMock, control_token: str) -> None:
    listener = control.add_listener.call_args_list[0][0][0]
    event = MagicMock()
    event.message = {
        "type": "StartTask",
        "taskId": "task-1",
        "agentName": "test_agent",
        "ownerId": "alice",
        "taskKind": "request",
        "hasStream": False,
        "writeToken": "t2-test",
        "controlToken": control_token,
    }
    event.user_metadata = {"instance": "AG-test_agent-minted", "broadcast": "true"}
    listener.message(control, event)


def _tokens(client: MagicMock) -> List[str]:
    return [c.args[0] for c in client.set_token.call_args_list]


def _eventually(condition: Callable[[], bool], timeout_s: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if condition():
            return True
        time.sleep(0.02)
    return False


def test_a_connect_from_before_the_session_wire_installs_start_tasks_token_when_idle() -> None:
    with _started("ctl-30d", None) as (control, _):
        assert _tokens(control) == ["ctl-30d"]
        _run_start_task(control, "ctl-from-start-task")
        assert _eventually(lambda: _tokens(control) == ["ctl-30d", "ctl-from-start-task"])


def test_a_session_wire_connect_ignores_start_tasks_token() -> None:
    with _started("ctl-24h", 1440) as (control, created):
        assert _tokens(control) == ["ctl-24h"]
        _run_start_task(control, "ctl-from-start-task")
        # The per-task client is stopped as the task finishes, just before the idle swap-in.
        assert _eventually(lambda: len(created) > 1 and created[-1].stop.called)
        time.sleep(0.05)
        assert _tokens(control) == ["ctl-24h"]


def _declared(control: MagicMock) -> List[List[str]]:
    return [c.args[0]["protocolVersions"] for c in control.set_state.return_value.state.call_args_list]


def test_a_session_wire_instance_declares_the_session_wire_in_presence_once_it_renews() -> None:
    with _started("ctl-24h", 1440) as (control, _):
        assert _eventually(lambda: bool(_declared(control)))
        assert _declared(control)[0] == [*SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]


def test_a_refresh_bringing_a_renewable_token_declares_it_and_drops_start_tasks_token() -> None:
    listeners: List[Callable[[ControlToken], None]] = []
    original = AgentAuth.on_control_token

    def capture(self: AgentAuth, listener: Callable[[ControlToken], None]) -> None:
        listeners.append(listener)
        original(self, listener)

    held = threading.Event()
    with (
        patch.object(AgentAuth, "on_control_token", capture),
        _started("ctl-30d", None, handler=lambda task, ctx: held.wait(3) and None) as (control, _),
    ):
        assert _eventually(lambda: bool(_declared(control)))
        assert _declared(control)[0] == [*SUPPORTED_PROTOCOL_VERSIONS]
        _run_start_task(control, "ctl-from-start-task")
        time.sleep(0.05)

        listeners[-1](ControlToken(pam_token="own-renewable", ttl_minutes=1440))
        assert _eventually(
            lambda: _declared(control)[-1] == [*SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]
        )
        before_completion = len(_declared(control))
        held.set()
        assert _eventually(lambda: len(_declared(control)) > before_completion)
        time.sleep(0.05)

        assert _tokens(control)[-1] == "own-renewable"


def _access_denied(control: MagicMock) -> None:
    from pubnub.enums import PNStatusCategory

    event = MagicMock()
    event.category = PNStatusCategory.PNAccessDeniedCategory
    control.add_listener.call_args_list[0][0][0].status(control, event)


def _refresh_answers(response: Optional[dict]):
    """Fakes the backend's refresh: ``response``, or a 403 refusal when None."""

    def urlopen(req, **kwargs):
        assert req.full_url.endswith("/api/v1/auth/agent/refresh")
        if response is None:
            raise urllib.error.HTTPError(
                req.full_url, 403, "Forbidden", {}, BytesIO(b'{"error": "refused"}')
            )
        resp = MagicMock()
        resp.read.return_value = json.dumps(response).encode("utf-8")
        resp.status = 200
        resp.__enter__ = lambda r: r
        resp.__exit__ = MagicMock(return_value=False)
        return resp

    return patch("urllib.request.urlopen", side_effect=urlopen)


def _control_subscribes(control: MagicMock) -> int:
    return sum(
        1 for c in control.subscribe.return_value.channels.call_args_list
        if c.args == (["agent.test-agent-id.control"],)
    )


def test_a_session_wire_instance_renews_a_refused_token_and_resubscribes() -> None:
    renewed = {
        "accessToken": "jwt", "refreshToken": "rt",
        "pamToken": "ctl-renewed", "pamTokenTtlMinutes": 1440,
    }
    with _started("ctl-24h", 1440) as (control, _), _refresh_answers(renewed):
        subscribes = _control_subscribes(control)
        _access_denied(control)

        assert _eventually(lambda: _control_subscribes(control) == subscribes + 1)
        assert _tokens(control) == ["ctl-24h", "ctl-renewed"]
        control.stop.assert_not_called()


def test_a_session_wire_instance_stopped_during_its_renewal_does_not_resubscribe() -> None:
    renewed = {
        "accessToken": "jwt", "refreshToken": "rt",
        "pamToken": "ctl-renewed", "pamTokenTtlMinutes": 1440,
    }
    release = threading.Event()
    with _started("ctl-24h", 1440) as (control, _), _refresh_answers(renewed) as urlopen:
        answer = urlopen.side_effect

        def held(req, **kwargs):
            release.wait(5)
            return answer(req, **kwargs)

        urlopen.side_effect = held
        subscribes = _control_subscribes(control)
        _access_denied(control)
        assert _eventually(lambda: urlopen.called)
        control.stop_instance()
        release.set()

        assert not _eventually(lambda: _control_subscribes(control) > subscribes, timeout_s=0.5)


def test_a_session_wire_instance_whose_renewal_is_refused_stops() -> None:
    with _started("ctl-24h", 1440) as (control, _), _refresh_answers(None):
        _access_denied(control)

        assert _eventually(lambda: control.stop.called)
        assert _tokens(control) == ["ctl-24h"]


def test_an_instance_from_before_the_session_wire_stops_at_once_on_a_refused_token() -> None:
    with _started("ctl-30d", None) as (control, _), _refresh_answers(None) as urlopen:
        _access_denied(control)

        control.stop.assert_called_once()
        urlopen.assert_not_called()


def _recording_refreshes(answer: dict, bodies: List[dict]):
    """Fakes the backend's refresh, answering ``answer`` and recording each request body."""

    def urlopen(req, **kwargs):
        assert req.full_url.endswith("/api/v1/auth/agent/refresh")
        bodies.append(json.loads(req.data))
        resp = MagicMock()
        resp.read.return_value = json.dumps({"accessToken": "jwt", "refreshToken": "rt", **answer}).encode()
        resp.status = 200
        resp.__enter__ = lambda r: r
        resp.__exit__ = MagicMock(return_value=False)
        return resp

    return patch("urllib.request.urlopen", side_effect=urlopen)


def test_a_running_session_wire_instance_renews_at_80_percent_of_each_token_naming_itself() -> None:
    scheduler = ManualScheduler()
    bodies: List[dict] = []
    renewed = {"pamToken": "renewed", "pamTokenTtlMinutes": 1}
    with _started("instance-24h", 1, scheduler) as (control, _), _recording_refreshes(renewed, bodies):
        scheduler.advance(47_999)
        assert bodies == []
        scheduler.advance(1)
        assert [b["instanceId"] for b in bodies] == ["AG-test_agent-minted"]
        scheduler.advance(48_000)

        assert len(bodies) == 2
        assert _tokens(control) == ["instance-24h", "renewed", "renewed"]


def test_a_switch_environment_token_is_replaced_by_the_instances_own_at_once() -> None:
    scheduler = ManualScheduler()
    bodies: List[dict] = []
    renewed = {"pamToken": "renewed-network", "pamTokenTtlMinutes": 1440}
    with _started("instance-24h", 1440, scheduler) as (control, created), _recording_refreshes(renewed, bodies):
        event = MagicMock()
        event.message = {"type": "SwitchEnvironment", "environment": "network", "pamToken": "switch-30-day"}
        event.user_metadata = {"broadcast": "true"}
        control.add_listener.call_args_list[0][0][0].message(control, event)
        scheduler.advance(0)

        switched = created[-1]
        assert switched is not control
        assert [b["instanceId"] for b in bodies] == ["AG-test_agent-minted"]
        assert _tokens(switched) == ["switch-30-day", "renewed-network"]
