"""The session runtime's own retry of a channel publish.

The PubNub transport does not retry publishes, so a blip reaches this schedule. Mirrors
``sdks/node/src/runtime/sessions/publish-retry.ts``.
"""

from __future__ import annotations

import threading
from typing import Callable, Optional, Tuple, TypeVar

from pubnub.errors import PNERR_CLIENT_TIMEOUT, PNERR_CONNECTION_ERROR
from pubnub.exceptions import PubNubException

T = TypeVar("T")

#: The waits before each retry of a failed session publish; after the last one fails, it fails.
PUBLISH_RETRY_S: Tuple[float, ...] = (0.5, 1.0, 2.0)

_IN_TRANSIT = frozenset({PNERR_CONNECTION_ERROR, PNERR_CLIENT_TIMEOUT})


def is_retriable_publish_error(exc: BaseException) -> bool:
    """A publish that failed in transit, or that PubNub answered 429 or 5xx. A 4xx, the policy
    gate's refusal among them, is final, and so is any error that is not PubNub's."""
    if not isinstance(exc, PubNubException):
        return False
    code = exc.get_status_code() or 0
    if code == 0:
        return getattr(exc, "_pn_error", None) in _IN_TRANSIT
    return code == 429 or code >= 500


def publish_with_retry(
    publish: Callable[[], T],
    stop: Optional[threading.Event] = None,
    proceed: Callable[[], bool] = lambda: True,
) -> T:
    """Runs ``publish``, retrying a retriable failure on :data:`PUBLISH_RETRY_S`. A retry goes
    out only while ``stop`` is unset and ``proceed`` holds; setting ``stop`` also ends the wait.
    The same message goes out on every try, so a receiver that dedupes by publisher and seq sees
    it once."""
    stop = stop if stop is not None else threading.Event()
    for wait_s in (*PUBLISH_RETRY_S, None):
        try:
            return publish()
        except Exception as exc:
            if wait_s is None or not is_retriable_publish_error(exc):
                raise
            stop.wait(wait_s)
            if stop.is_set() or not proceed():
                raise
    raise AssertionError("unreachable")
