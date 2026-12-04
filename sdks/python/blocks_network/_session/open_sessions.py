"""The sessions open on an agent instance, which a graceful stop closes before it leaves.

The new provider runtime implements :class:`OpenSessions`. Until that lands nothing does: an
instance holds no sessions, and it is never ``offered``.
"""

from __future__ import annotations

from typing import Callable, Optional, Protocol


class OpenSessions(Protocol):
    @property
    def open_session_count(self) -> int:
        """The sessions accepted and not yet finished ending."""

    def close_sessions(self) -> None:
        """Close every open session from the provider side, ``provider_closed``, without waiting."""

    def on_session_count_change(self, listener: Callable[[], None]) -> None:
        """Call ``listener`` each time the count changes."""


def provided_open_sessions() -> Optional[OpenSessions]:
    """The instance's open sessions, once a provider runtime can open one on it."""
    return None
