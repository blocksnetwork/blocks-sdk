"""The sessions open on an agent instance, which a graceful stop closes before it leaves.

:class:`~blocks_network._session.instance_sessions.InstanceSessions` implements it.
"""

from __future__ import annotations

from typing import Callable, Protocol


class OpenSessions(Protocol):
    @property
    def open_session_count(self) -> int:
        """The sessions accepted and not yet finished ending."""

    def close_sessions(self) -> None:
        """Close every open session from the provider side, ``provider_closed``, without waiting."""

    def on_session_count_change(self, listener: Callable[[], None]) -> None:
        """Call ``listener`` each time the count changes."""
