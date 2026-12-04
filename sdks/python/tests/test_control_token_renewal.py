"""ControlTokenRenewal: when a session-wire instance's control token is renewed, and how a
failed renewal retries."""

from __future__ import annotations

from typing import Callable, List, Union

from blocks_network.agent_auth import AgentAuthFatalError
from blocks_network.control_token_renewal import ControlTokenRenewal

from tests.manual_scheduler import ManualScheduler

TTL_MIN = 10  # 600 s: renews at 480 s
Outcome = Union[bool, Exception]


class _Harness:
    def __init__(self, outcomes: List[Outcome], installs_ttl_min: float = 0) -> None:
        self.installs_ttl_min = installs_ttl_min
        self.during_renew: Callable[[], None] = lambda: None
        self.scheduler = ManualScheduler()
        # Wall-clock seconds the host slept, on top of the time the scheduler's timers ran.
        self.slept_s = 0.0
        self.outcomes = outcomes
        self.calls_ms: List[float] = []
        self.fatal: List[AgentAuthFatalError] = []
        self.gave_up: List[str] = []
        self.renewal = ControlTokenRenewal(
            renew=self._renew,
            on_fatal=self.fatal.append,
            on_give_up=self.gave_up.append,
            scheduler=self.scheduler,
            now=lambda: self.scheduler.now_ms / 1000 + self.slept_s,
        )

    def _renew(self) -> bool:
        self.calls_ms.append(self.scheduler.now_ms)
        self.during_renew()
        outcome = self.outcomes.pop(0) if self.outcomes else False
        if isinstance(outcome, Exception):
            raise outcome
        if outcome and self.installs_ttl_min:
            self.renewal.schedule(self.installs_ttl_min)
        return outcome


def test_renews_at_80_percent_of_the_ttl() -> None:
    h = _Harness([True])
    h.renewal.schedule(TTL_MIN)

    h.scheduler.advance(479_999)
    assert h.calls_ms == []
    h.scheduler.advance(1)
    assert h.calls_ms == [480_000]


def test_a_failed_renewal_backs_off_and_gives_up_before_expiry() -> None:
    h = _Harness([False, RuntimeError("503"), False, False, False])
    h.renewal.schedule(TTL_MIN)

    h.scheduler.advance(600_000)

    # 480 s, then +5, +10, +20, +40 = 555 s; the next +80 s would land at 635 s, past expiry.
    assert h.calls_ms == [480_000, 485_000, 495_000, 515_000, 555_000]
    assert len(h.gave_up) == 1
    h.scheduler.advance(10 * 60_000)
    assert len(h.calls_ms) == 5


def test_backoff_caps_at_five_minutes() -> None:
    h = _Harness([])
    h.renewal.schedule(24 * 60)
    start = 24 * 60 * 60_000 * 0.8

    h.scheduler.advance(start + 5_000 + 10_000 + 20_000 + 40_000 + 80_000 + 160_000 + 300_000 + 300_000)

    gaps = [b - a for a, b in zip(h.calls_ms, h.calls_ms[1:])]
    assert gaps == [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]


def test_a_renewed_token_rearms_from_its_own_ttl() -> None:
    h = _Harness([True, True], installs_ttl_min=TTL_MIN)
    h.renewal.schedule(TTL_MIN)
    h.scheduler.advance(960_000)

    assert h.calls_ms == [480_000, 960_000]


def test_fatal_error_stops_renewal_and_is_reported() -> None:
    err = AgentAuthFatalError("API key invalid or revoked")
    h = _Harness([err])
    h.renewal.schedule(TTL_MIN)

    h.scheduler.advance(480_000)
    h.renewal.schedule(TTL_MIN)
    h.renewal.renew_now()
    h.scheduler.advance(10 * 60_000)

    assert h.fatal == [err]
    assert h.calls_ms == [480_000]
    assert h.gave_up == []


def test_a_fatal_error_after_stop_is_not_reported() -> None:
    h = _Harness([AgentAuthFatalError("forced offline")])
    h.during_renew = h.renewal.stop
    h.renewal.schedule(TTL_MIN)

    h.scheduler.advance(480_000)

    assert h.calls_ms == [480_000]
    assert h.fatal == []


def test_renew_now_fires_at_once_once_a_token_was_scheduled() -> None:
    h = _Harness([True, True])
    h.renewal.renew_now()
    h.scheduler.advance(0)
    assert h.calls_ms == []

    h.renewal.schedule(TTL_MIN)
    h.scheduler.advance(1_000)
    h.renewal.renew_now()
    h.scheduler.advance(0)

    assert h.calls_ms == [1_000]


def test_stop_cancels_the_pending_renewal() -> None:
    h = _Harness([True])
    h.renewal.schedule(TTL_MIN)
    h.renewal.stop()

    h.scheduler.advance(10 * 60_000)

    assert h.calls_ms == []


def test_a_renewal_that_fell_due_while_the_host_slept_fires_at_the_next_slice() -> None:
    h = _Harness([True])
    h.renewal.schedule(24 * 60)

    h.scheduler.advance(60_000)
    assert h.calls_ms == []
    h.slept_s = 20 * 3600
    h.scheduler.advance(60_000)

    assert h.calls_ms == [120_000]


def test_renew_now_during_a_renewal_runs_once_that_one_finishes() -> None:
    h = _Harness([True, True])

    def once() -> None:
        h.during_renew = lambda: None
        h.renewal.renew_now()
        h.renewal.renew_now()

    h.during_renew = once
    h.renewal.schedule(TTL_MIN)

    h.scheduler.advance(480_000)

    assert h.calls_ms == [480_000, 480_000]


def test_recover_reports_whether_a_token_was_renewed() -> None:
    h = _Harness([True, False, RuntimeError("503")])
    h.renewal.schedule(TTL_MIN)

    assert [h.renewal.recover() for _ in range(3)] == [True, False, False]
    assert h.fatal == []


def test_recover_on_a_fatal_error_stops_and_reports_it() -> None:
    err = AgentAuthFatalError("API key invalid or revoked")
    h = _Harness([err])
    h.renewal.schedule(TTL_MIN)

    assert h.renewal.recover() is False
    assert h.fatal == [err]
    assert h.renewal.recover() is False
    h.scheduler.advance(10 * 60_000)
    assert len(h.calls_ms) == 1
