"""Session errors, mirroring the Node SDK's: ``code`` is the backend or channel error code."""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from ..connections import AUTH_REQUIRED_CODE, parse_auth_required_details

SESSIONS_DISABLED = "SESSIONS_DISABLED"
SESSION_PAID_AGENT_UNSUPPORTED = "SESSION_PAID_AGENT_UNSUPPORTED"
SESSION_NO_ROUTE = "SESSION_NO_ROUTE"
SESSION_AGENT_BUSY = "SESSION_AGENT_BUSY"
SESSION_NOT_FOUND = "SESSION_NOT_FOUND"
SESSION_ALREADY_OPEN = "SESSION_ALREADY_OPEN"
SESSION_E2E_UNSUPPORTED = "SESSION_E2E_UNSUPPORTED"
SESSION_POLICY_UNAVAILABLE = "SESSION_POLICY_UNAVAILABLE"
# Managed (Connector) sessions are in the Node SDK only.
SESSION_MANAGED_UNSUPPORTED = "SESSION_MANAGED_UNSUPPORTED"
# The stream token endpoint has no live instance token for the stream, or not yet.
STREAM_NOT_FOUND = "STREAM_NOT_FOUND"
# The code of the error a SESSION_ALREADY_OPEN refusal becomes, as an idempotent replay's.
ALREADY_OPEN = "session_already_open"


class SessionError(Exception):
    """Base class of every session error."""

    def __init__(self, code: str, message: Optional[str] = None) -> None:
        super().__init__(message or code)
        self.code = code


class SessionsDisabledError(SessionError):
    """Sessions are not enabled for this deployment, the caller's org, or the agent's org."""

    def __init__(self, message: Optional[str] = None) -> None:
        super().__init__(SESSIONS_DISABLED, message or "Sessions are not enabled")


class SessionPaidAgentError(SessionError):
    """Sessions serve free agents only."""

    def __init__(self, message: Optional[str] = None) -> None:
        super().__init__(
            SESSION_PAID_AGENT_UNSUPPORTED, message or "Sessions do not support paid agents"
        )


class SessionNoRouteError(SessionError):
    """The agent has no live, healthy route with capacity."""

    def __init__(self, message: Optional[str] = None) -> None:
        super().__init__(
            SESSION_NO_ROUTE, message or "The agent has no route available for a session"
        )


class SessionAgentBusyError(SessionError):
    """Every instance of the agent is at its session maximum."""

    def __init__(self, message: Optional[str] = None) -> None:
        super().__init__(
            SESSION_AGENT_BUSY, message or "Every instance of the agent is at its session maximum"
        )


class SessionNotFoundError(SessionError):
    """Unknown session, or one the caller is not a party to."""

    def __init__(self, message: Optional[str] = None) -> None:
        super().__init__(SESSION_NOT_FOUND, message or "Session not found")


class SessionBackpressureError(SessionError):
    """``send()`` would exceed the session's pending-exchange bound."""

    def __init__(self, limit: int) -> None:
        super().__init__(
            "session_backpressure", f"A session holds at most {limit} pending exchanges"
        )


class SessionStreamError(SessionError):
    """A session stream ended without finishing; ``code`` is why, such as ``producer_lost``.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    def __init__(self, code: str, state: str = "failed") -> None:
        super().__init__(code, f"Stream exchange {state}: {code}")
        self.state = state


class SessionAuthRequiredError(SessionError):
    """The open needs the opener to connect or approve an integration: open ``connect_url``, then open again.

    .. warning:: Experimental: sessions are a preview and may change before general availability.
    """

    def __init__(
        self, message: Optional[str], integration: str, reason: str, connect_url: str
    ) -> None:
        super().__init__(
            AUTH_REQUIRED_CODE, message or f"Integration connection required: {integration}"
        )
        self.integration = integration
        self.reason = reason
        self.connect_url = connect_url


class SessionFailedError(SessionError):
    """The session failed; ``code`` is the failure reason, such as ``route_lost``."""

    def __init__(self, code: str) -> None:
        super().__init__(code, f"Session failed: {code}")


_HTTP_ERRORS: Dict[str, Callable[[Optional[str]], SessionError]] = {
    SESSIONS_DISABLED: SessionsDisabledError,
    SESSION_PAID_AGENT_UNSUPPORTED: SessionPaidAgentError,
    SESSION_NO_ROUTE: SessionNoRouteError,
    SESSION_AGENT_BUSY: SessionAgentBusyError,
    SESSION_NOT_FOUND: SessionNotFoundError,
    SESSION_ALREADY_OPEN: lambda message: SessionError(ALREADY_OPEN, message),
    SESSION_E2E_UNSUPPORTED: lambda message: SessionError(SESSION_E2E_UNSUPPORTED, message),
    SESSION_POLICY_UNAVAILABLE: lambda message: SessionError(SESSION_POLICY_UNAVAILABLE, message),
    SESSION_MANAGED_UNSUPPORTED: lambda message: SessionError(SESSION_MANAGED_UNSUPPORTED, message),
    STREAM_NOT_FOUND: lambda message: SessionError(STREAM_NOT_FOUND, message),
}


def session_error_from_response(
    code: Any, message: Any, details: Any = None
) -> Optional[SessionError]:
    """Map a session endpoint's ``{code, error, details}`` refusal to its typed error, else ``None``."""
    text = message if isinstance(message, str) else None
    if code == AUTH_REQUIRED_CODE:
        fields = parse_auth_required_details(details)
        return SessionAuthRequiredError(text, *fields) if fields else None
    build = _HTTP_ERRORS.get(code) if isinstance(code, str) else None
    return build(text) if build else None
