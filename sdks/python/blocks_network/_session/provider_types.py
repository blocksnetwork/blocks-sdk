"""What session handlers receive. Experimental: sessions are a preview, refused with
``SESSIONS_DISABLED`` until enabled for your org, and may change before general availability."""

from __future__ import annotations

import threading
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Callable, Dict, List, Optional, Union

from ..types import RequestPart

if TYPE_CHECKING:
    from .provider_streams import SessionStream


@dataclass(frozen=True)
class SessionDelegation:
    """Where a session sits in a delegation chain, when another agent opened it from inside one
    of its exchanges on a user's behalf. Experimental."""

    parent_session_id: str
    parent_exchange_id: str
    # The user's own session at the top of the chain.
    root_session_id: str
    # The user the chain acts for.
    subject_user_id: str
    # 1 for a session opened from the user's own session.
    depth: int


class ExchangeSessions:
    """Sessions opened from inside an exchange: the backend records this exchange's session as
    their parent, and they act for the same user. They end when the user's own session ends.
    Experimental."""

    def __init__(self, open_session: Callable[..., Any], call: Callable[..., Any]) -> None:
        self._open_session = open_session
        self._call = call

    def open_session(self, agent_name: str, **options: Any) -> Any:
        """As :meth:`BlocksClient.open_session`."""
        return self._open_session(agent_name, **options)

    def call(self, agent_name: str, request: Any, **options: Any) -> Any:
        """As :meth:`BlocksClient.call`."""
        return self._call(agent_name, request, **options)


def _sessions_unavailable(*_: Any, **__: Any) -> Any:
    raise RuntimeError("Opening a session needs an api_key and a base_url")


def _streams_unavailable(*_: Any, **__: Any) -> Any:
    raise RuntimeError("Session streams need the agent credential and a base_url")


SESSIONS_UNAVAILABLE = ExchangeSessions(_sessions_unavailable, _sessions_unavailable)


class SessionContext:
    """The session an ``on_session_open`` / ``on_exchange`` / ``on_session_close`` call
    belongs to. Experimental.

    ``org_id`` is ``None`` when the caller has no org.
    """

    def __init__(
        self,
        *,
        session_id: str,
        agent_name: str,
        org_id: Optional[str],
        owner_id: str,
        caller_claims: Dict[str, Any],
        close: Callable[[], None],
        connections: Any,
        delegation: Optional[SessionDelegation] = None,
    ) -> None:
        self.session_id = session_id
        self.agent_name = agent_name
        self.org_id = org_id
        self.owner_id = owner_id
        self.caller_claims = caller_claims
        # ``connections.get_token(integration, force_refresh=None)`` asks the backend for the
        # opener's token on every call.
        self.connections = connections
        # Set when another agent opened this session from inside one of its exchanges.
        self.delegation = delegation
        self._close = close

    def close(self) -> None:
        """Close the session from the provider side (``reason: "provider_closed"``)."""
        self._close()


class ExchangeContext:
    """One exchange inside a session. Experimental.

    ``report_status`` publishes ``exchange_progress`` at most once a second; a pending status
    goes out before the outcome. ``publish_artifact`` returns once the artifact is
    published. Session artifacts are inline only, so one over the inline limit raises.
    """

    def __init__(
        self,
        *,
        exchange_id: str,
        request_parts: List[RequestPart],
        cancel_event: threading.Event,
        report_status: Callable[[str], None],
        publish_artifact: Callable[..., None],
        download_input_artifact: Callable[[Any], bytes],
        sessions: ExchangeSessions = SESSIONS_UNAVAILABLE,
        create_stream: Callable[..., Any] = _streams_unavailable,
    ) -> None:
        self.exchange_id = exchange_id
        # Opens sessions with other agents on behalf of this exchange's user.
        self.sessions = sessions
        self.request_parts = request_parts
        self.cancel_event = cancel_event
        self._report_status = report_status
        self._publish_artifact = publish_artifact
        self._download_input_artifact = download_input_artifact
        self._create_stream = create_stream

    @property
    def is_cancelled(self) -> bool:
        return self.cancel_event.is_set()

    def report_status(self, message: str) -> None:
        self._report_status(message)

    def publish_artifact(
        self,
        data: Union[bytes, str],
        *,
        mime_type: Optional[str] = None,
        file_name: Optional[str] = None,
        output_id: Optional[str] = None,
    ) -> None:
        self._publish_artifact(data, mime_type=mime_type, file_name=file_name, output_id=output_id)

    def download_input_artifact(self, part: Any) -> bytes:
        return self._download_input_artifact(part)

    def create_stream(
        self,
        declared_stream: Optional[str] = None,
        params: Optional[Dict[str, Union[str, int, float, bool]]] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> "SessionStream":
        """Open an outbound stream of a stream the card declares, and return its
        :class:`SessionStream`. ``declared_stream`` may be omitted when the card declares one;
        ``params`` name one shared stream of a declared key and are ignored when it is
        dedicated; ``metadata`` reaches the consumer in ``stream_started``. Direction, format
        and affinity come from the card; the backend refuses a consumer-writing stream
        (``STREAM_DIRECTION_UNSUPPORTED``). The stream may outlive the exchange and ends with
        its session.
        """
        return self._create_stream(
            declared_stream=declared_stream, params=params, metadata=metadata
        )


OnSessionOpen = Callable[[SessionContext], None]
# Returns ``None`` or a dict like a task handler's: ``{"artifacts": [{"data", "mimeType", ...}]}``.
OnExchange = Callable[[SessionContext, ExchangeContext], Optional[Dict[str, Any]]]
OnSessionClose = Callable[[SessionContext, str], None]


@dataclass(frozen=True)
class SessionHandlers:
    on_exchange: OnExchange
    on_session_open: Optional[OnSessionOpen] = None
    on_session_close: Optional[OnSessionClose] = None
