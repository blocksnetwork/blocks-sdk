"""Fakes for the session provider runtime: the route client, the provider API and time."""

from __future__ import annotations

import threading
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Deque, Dict, List, Optional

from blocks_network._session.provider_transport import HISTORY_PAGE
from blocks_network.protocol_version import CURRENT_PROTOCOL_VERSION

CREATOR_ID = "con-creator"
BACKEND_ID = "blocks-backend"
INSTANCE_ID = "AG-echo_agent-1"


def session_channel(session_id: str) -> str:
    return f"sess.{session_id}"


def session_new(session_id: str, **fields: Any) -> Dict[str, Any]:
    """The backend's offer of a session on the instance channel."""
    return {
        "type": "session_new",
        "sessionId": session_id,
        "channel": session_channel(session_id),
        "pamToken": f"token-{session_id}",
        "ttlMinutes": 43_200,
        "creatorId": CREATOR_ID,
        "backendId": BACKEND_ID,
        "agentName": "echo_agent",
        "orgId": "org-1",
        "ownerId": "user-1",
        "callerClaims": {"sub": "user-1"},
        **fields,
    }


def from_consumer(session_id: str, seq: int, message_type: str, **fields: Any) -> Dict[str, Any]:
    return {
        "type": message_type,
        "protocolVersion": CURRENT_PROTOCOL_VERSION,
        "sessionId": session_id,
        "seq": seq,
        "ts": 0,
        **fields,
    }


def text_parts(text: str) -> List[Dict[str, Any]]:
    return [{"text": text}]


def wait_for(predicate: Callable[[], Any], timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError("condition not met in time")
        time.sleep(0.005)


_thread = threading.local()


class Activity:
    """Counts runtime threads and queued publishes still working; a thread waiting on a test
    ``Gate`` is parked, not working. ``wait_idle`` lets a test assert that nothing happened."""

    def __init__(self) -> None:
        self._idle = threading.Condition()
        self._working = 0

    def _change(self, delta: int) -> None:
        with self._idle:
            self._working += delta
            self._idle.notify_all()

    def tracked(self, fn: Callable[[], Any]) -> Callable[[], Any]:
        self._change(1)

        def run() -> Any:
            outer = getattr(_thread, "activity", None)
            _thread.activity = self
            try:
                return fn()
            finally:
                _thread.activity = outer
                self._change(-1)

        return run

    def park(self) -> None:
        self._change(-1)

    def unpark(self) -> None:
        self._change(1)

    def wait_idle(self, timeout: float = 3.0) -> None:
        with self._idle:
            if not self._idle.wait_for(lambda: self._working == 0, timeout):
                raise AssertionError(f"{self._working} runtime tasks still working")


def wait_forever(*_: Any) -> None:
    Gate().wait(timeout=None)


class Gate:
    """Blocks callers of ``wait`` until ``open``. A tracked runtime thread waiting here is
    parked, and ``open`` counts it as working again before it wakes, so ``wait_idle`` cannot
    slip in between."""

    def __init__(self) -> None:
        self._event = threading.Event()
        self._lock = threading.Lock()
        self._parked: List[Activity] = []

    def open(self) -> None:
        with self._lock:
            parked, self._parked = self._parked, []
            for activity in parked:
                activity.unpark()
            self._event.set()

    def wait(self, timeout: Optional[float] = 5.0) -> None:
        activity = getattr(_thread, "activity", None)
        with self._lock:
            if self._event.is_set():
                return
            if activity is not None:
                activity.park()
                self._parked.append(activity)
        if self._event.wait(timeout):
            return
        with self._lock:
            if activity is not None and activity in self._parked:
                self._parked.remove(activity)
                activity.unpark()
        raise AssertionError("gate never opened")


@dataclass
class _Timer:
    due_ms: float
    callback: Callable[[], None]
    canceled: bool = False

    def cancel(self) -> None:
        self.canceled = True


class FakeScheduler:
    """A thread-safe Scheduler whose time moves only on ``advance``; callbacks run on the
    caller of ``advance``."""

    def __init__(self) -> None:
        self.now_ms = 0.0
        self._lock = threading.Lock()
        self._timers: List[_Timer] = []

    def call_later(self, delay_s: float, callback: Callable[[], None]) -> _Timer:
        with self._lock:
            timer = _Timer(self.now_ms + delay_s * 1000, callback)
            self._timers.append(timer)
            return timer

    def last(self) -> _Timer:
        with self._lock:
            return self._timers[-1]

    def pending(self) -> int:
        with self._lock:
            return sum(1 for t in self._timers if not t.canceled)

    def advance(self, ms: float) -> None:
        target = self.now_ms + ms
        while True:
            with self._lock:
                due = [t for t in self._timers if not t.canceled and t.due_ms <= target]
                if not due:
                    self.now_ms = target
                    return
                timer = min(due, key=lambda t: t.due_ms)
                self._timers.remove(timer)
                self.now_ms = timer.due_ms
            timer.callback()


@dataclass
class Published:
    channel: str
    message: Dict[str, Any]
    meta: Dict[str, Any]


class PublishLog:
    """Every session client's publishes, in the order they landed, across sessions."""

    def __init__(self) -> None:
        self.published: List[Published] = []
        self.publish_attempts: List[Dict[str, Any]] = []
        # Called before a publish lands; raise to fail it, block to hold it.
        self.before_publish: Callable[[Dict[str, Any]], None] = lambda _message: None

    def of_type(self, message_type: str) -> List[Dict[str, Any]]:
        return [p.message for p in list(self.published) if p.message["type"] == message_type]

    def ends(self, state: str) -> List[Dict[str, Any]]:
        return [m for m in self.of_type("session_end") if m["state"] == state]

    def outcomes(self) -> List[tuple]:
        return [
            (m["exchangeId"], m["state"], m.get("error")) for m in self.of_type("exchange_outcome")
        ]


class FakeSessionClient:
    def __init__(self, user_id: str, log: PublishLog, auto_connect: bool = True) -> None:
        self.user_id = user_id
        self.log = log
        self.auto_connect = auto_connect
        self.tokens: List[str] = []
        self.subscribed: List[str] = []
        self.active: set = set()
        self.closed = False
        self.closes = 0
        # The channel's History, (timetoken, publisher, message) oldest first.
        self.history: List[Any] = []
        # Fails every History page while set.
        self.history_error: Optional[BaseException] = None
        # Fail the next this many History pages.
        self.history_failures = 0
        # Each holds one History page until opened; the page then reads History as it is by then.
        self.history_gates: Deque[Gate] = deque()
        # The ``end`` of every History page asked for.
        self.history_ends: List[Optional[int]] = []
        self.subscribe_error: Optional[BaseException] = None
        self.token_error: Optional[BaseException] = None
        self._on_message: Any = None
        self._on_status: Any = None

    def set_token(self, token: str) -> None:
        if self.token_error is not None:
            raise self.token_error
        self.tokens.append(token)

    def listen(self, on_message: Any, on_status: Any) -> None:
        self._on_message, self._on_status = on_message, on_status

    def subscribe(self, channel: str) -> None:
        if self.subscribe_error is not None:
            raise self.subscribe_error
        self.subscribed.append(channel)
        self.active.add(channel)
        if self.auto_connect:
            self.connect()

    def connect(self) -> None:
        self.status("connected")

    def status(self, category: str) -> None:
        if category == "access_denied":
            self.active.clear()
        self._on_status(category)

    def hold_next_read(self) -> Gate:
        gate = Gate()
        self.history_gates.append(gate)
        return gate

    def fetch_history_page(
        self, channel: str, end: Optional[int], start: Optional[int]
    ) -> List[Any]:
        """As PubNub pages it: the newest ``HISTORY_PAGE`` within ``[end, start)``."""
        self.history_ends.append(end)
        if self.history_gates:
            self.history_gates.popleft().wait()
        if self.history_failures > 0:
            self.history_failures -= 1
            raise RuntimeError("History unavailable")
        if self.history_error is not None:
            raise self.history_error
        entries = [
            entry
            for entry in list(self.history)
            if (end is None or entry[0] >= end) and (start is None or entry[0] < start)
        ]
        return entries[-HISTORY_PAGE:]

    def publish(self, channel: str, message: Dict[str, Any], meta: Dict[str, Any]) -> None:
        self.log.publish_attempts.append(message)
        self.log.before_publish(message)
        self.log.published.append(Published(channel, message, meta))

    def download_artifact(self, ref: Any) -> bytes:
        raise NotImplementedError

    def close(self, channel: str) -> None:
        self.closes += 1
        self.closed = True
        self.active.clear()

    def deliver(
        self, channel: str, publisher: str, message: Any, timetoken: Optional[int] = None
    ) -> None:
        self._on_message(channel, publisher, message, timetoken)
