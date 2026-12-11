"""Paging a session channel's History, oldest first."""

from __future__ import annotations

from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Callable, List, Optional, Tuple

from .futures import spawn

HISTORY_PAGE = 100
# For each page; past it the read gives up and applies nothing.
HISTORY_PAGE_TIMEOUT_S = 10.0

#: ``(timetoken, publisher, message)``
HistoryEntry = Tuple[int, Optional[str], Any]


def page_history(
    fetch_page: Callable[[Optional[int]], List[HistoryEntry]],
    stopped: Callable[[], bool] = lambda: False,
) -> List[HistoryEntry]:
    """Page back from now, every page, oldest first. ``fetch_page(start)`` returns the newest
    ``HISTORY_PAGE`` entries before ``start``. Raises if any page fails, so a partial read is
    never applied."""
    fetched: List[HistoryEntry] = []
    start: Optional[int] = None
    while not stopped():
        page = fetch_page(start)
        fetched.extend(page)
        if len(page) < HISTORY_PAGE:
            break
        oldest = min(timetoken for timetoken, _, _ in page)
        # A page that does not move the cursor back would repeat forever.
        if start is not None and oldest >= start:
            break
        start = oldest
    fetched.sort(key=lambda entry: entry[0])
    return fetched


def fetch_history_page(
    pubnub: Any,
    channel: str,
    end: Optional[int],
    start: Optional[int],
    timeout_s: float = HISTORY_PAGE_TIMEOUT_S,
) -> List[HistoryEntry]:
    """One page with ``end <= timetoken < start``; ``end`` is inclusive."""

    def fetch() -> List[HistoryEntry]:
        builder = (
            pubnub.fetch_messages()
            .channels([channel])
            .maximum_per_channel(HISTORY_PAGE)
            # Trust checks need each entry's publisher.
            .include_uuid(True)
        )
        if end is not None:
            builder = builder.end(end)
        if start is not None:
            builder = builder.start(start)
        result = getattr(builder.sync(), "result", None)
        items = (getattr(result, "channels", None) or {}).get(channel) or []
        return [(int(item.timetoken), getattr(item, "uuid", None), item.message) for item in items]

    try:
        return spawn(fetch, "blocks-session-history").result(timeout=timeout_s)
    except FutureTimeout:
        raise TimeoutError(
            f"session history page did not answer within {timeout_s:g} s"
        ) from None


def fetch_session_history(
    pubnub: Any,
    channel: str,
    end: Optional[int] = None,
    stopped: Callable[[], bool] = lambda: False,
) -> List[HistoryEntry]:
    """Every entry at or after ``end`` (all of History when ``None``), oldest first."""
    return page_history(lambda start: fetch_history_page(pubnub, channel, end, start), stopped)
