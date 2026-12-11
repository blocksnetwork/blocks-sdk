"""The consumer's session endpoints on the Blocks backend, and the request helper they share."""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Dict, Optional, Tuple

from .._rate_limit import BlocksHttpError, is_rate_limited, retry_after_from
from ..auth_provider import preflight_auth_or_raise
from ..protocol_version import CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER
from ..rpc_client import _merge_rpc_headers
from ..tls import https_context
from ..write_affinity import capture_affinity, inject_affinity
from . import wire
from .errors import SessionError, session_error_from_response
from .session_list import SessionListPage, parse_session_list_page
from .token_schedule import is_refusal_status

if TYPE_CHECKING:
    from .native_streams import NativeStreamCredentials
    from .transcript import SessionReadGrant

REQUEST_TIMEOUT_S = 30.0

_KNOWN_STATES = frozenset(
    {wire.STATE_OPEN, wire.STATE_READY, wire.STATE_CLOSING, *wire.TERMINAL_STATES}
)
_URL_SCHEMES = frozenset({"http", "https"})


class SessionHttpError(BlocksHttpError):
    """A session endpoint answered with an HTTP error that carries no session code."""


def is_refusal(err: BaseException) -> bool:
    """True when the backend answered and turned the call down, as opposed to failing in transit."""
    if isinstance(err, SessionError):
        return True
    return isinstance(err, SessionHttpError) and is_refusal_status(err.status)


@dataclass(frozen=True)
class OpenedSession:
    """What ``POST /api/v1/sessions`` returns: the session, its channel, and the consumer's credential."""

    session_id: str
    session_channel: str
    pam_token: str
    ttl_minutes: float
    consumer_transport_uuid: str
    provider_transport_uuid: str
    backend_transport_uuid: str
    # Set when the backend answered a repeated idempotency key with the session it already opened.
    idempotent: bool = False
    state: Optional[str] = None


@dataclass(frozen=True)
class SessionParent:
    """The provider exchange a session is opened from, and the instance serving it."""

    session_id: str
    exchange_id: str
    instance_id: str

    def wire(self) -> Dict[str, str]:
        return {
            "sessionId": self.session_id,
            "exchangeId": self.exchange_id,
            "instanceId": self.instance_id,
        }


@dataclass(frozen=True)
class SessionToken:
    pam_token: str
    ttl_minutes: float


_OPENED_STRINGS = (
    ("sessionId", "session_id"),
    ("sessionChannel", "session_channel"),
    ("pamToken", "pam_token"),
    ("consumerTransportUuid", "consumer_transport_uuid"),
    ("providerTransportUuid", "provider_transport_uuid"),
    ("backendTransportUuid", "backend_transport_uuid"),
)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def parse_opened_session(body: Any) -> OpenedSession:
    value = body if isinstance(body, dict) else {}
    invalid = [
        wire_name
        for wire_name, _ in _OPENED_STRINGS
        if not isinstance(value.get(wire_name), str) or not value.get(wire_name)
    ]
    if not _is_number(value.get("ttlMinutes")):
        invalid.append("ttlMinutes")
    idempotent = value.get("idempotent")
    if idempotent is not None and not isinstance(idempotent, bool):
        invalid.append("idempotent")
    # A replay's state decides whether it may be joined, so an unknown one is refused, not guessed.
    if idempotent is True and value.get("state") not in _KNOWN_STATES:
        invalid.append("state")
    if invalid:
        raise ValueError(f"POST /api/v1/sessions returned an invalid session: {', '.join(invalid)}")
    state = value.get("state")
    return OpenedSession(
        **{field: value[wire_name] for wire_name, field in _OPENED_STRINGS},
        ttl_minutes=value["ttlMinutes"],
        idempotent=idempotent is True,
        state=state if isinstance(state, str) else None,
    )


def parse_session_token(body: Any) -> SessionToken:
    value = body if isinstance(body, dict) else {}
    pam_token = value.get("pamToken")
    ttl_minutes = value.get("ttlMinutes")
    if not isinstance(pam_token, str) or not pam_token:
        raise ValueError("session token response has no pamToken")
    if not _is_number(ttl_minutes) or not ttl_minutes > 0 or ttl_minutes == float("inf"):
        raise ValueError("session token ttlMinutes must be a positive number")
    return SessionToken(pam_token, ttl_minutes)


def parse_native_stream_credentials(body: Any) -> "NativeStreamCredentials":
    from .native_streams import NativeStreamCredentials

    value = body if isinstance(body, dict) else {}
    ttl_minutes = value.get("ttlMinutes")
    if (
        not all(isinstance(value.get(k), str) and value.get(k) for k in ("streamId", "channel", "token"))
        or not _is_number(ttl_minutes)
        or not ttl_minutes > 0
    ):
        raise ValueError("stream credentials are invalid")
    return NativeStreamCredentials(value["streamId"], value["channel"], value["token"], ttl_minutes)


def _parse_refusal(text: str) -> Dict[str, Any]:
    try:
        parsed = json.loads(text)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _send(
    url: str, data: Optional[bytes], headers: Dict[str, str], method: str, timeout: float
) -> Tuple[int, bytes, Any]:
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        # session_request() admits http and https URLs only.
        with urllib.request.urlopen(  # nosec B310
            request, context=https_context(), timeout=timeout
        ) as response:
            capture_affinity(response)
            return response.status, response.read(), None
    except urllib.error.HTTPError as err:
        return err.code, err.read() or b"", err.headers


def session_request(
    base_url: str,
    path: str,
    body: Any = None,
    *,
    auth_provider: Any = None,
    headers: Optional[Dict[str, str]] = None,
    method: str = "POST",
    timeout: float = REQUEST_TIMEOUT_S,
) -> Any:
    """Call a session endpoint and return its JSON body, or ``None`` for an empty one.

    Raises the typed session error for a refusal that carries a session code, else
    :class:`SessionHttpError`. A transport failure raises as ``urllib`` raises it.
    """
    preflight_auth_or_raise(auth_provider)
    if auth_provider is not None and hasattr(auth_provider, "ensure_ready"):
        auth_provider.ensure_ready()

    url = f"{base_url.rstrip('/')}{path}"
    if urllib.parse.urlsplit(url).scheme.lower() not in _URL_SCHEMES:
        raise ValueError(f"session backend URL must use http or https: {base_url!r}")
    data = json.dumps(body).encode("utf-8") if method == "POST" else None

    def attempt() -> Tuple[int, bytes, Any]:
        base: Dict[str, str] = {PROTOCOL_VERSION_HEADER: CURRENT_PROTOCOL_VERSION}
        if method == "POST":
            base["Content-Type"] = "application/json"
        auth = auth_provider.get_auth_header() if auth_provider is not None else None
        if auth:
            base["Authorization"] = auth
        merged = _merge_rpc_headers(base, headers)
        inject_affinity(merged)
        return _send(url, data, merged, method, timeout)

    status, raw, response_headers = attempt()
    if status == 401 and auth_provider is not None:
        if auth_provider.on_auth_failure():
            status, raw, response_headers = attempt()
        else:
            # A credential refresh held back by a rate limit is a wait, not a refusal of this call.
            if hasattr(auth_provider, "get_last_auth_error"):
                auth_error = auth_provider.get_last_auth_error()
                if auth_error is not None and is_rate_limited(auth_error):
                    raise auth_error
    if 200 <= status < 300:
        if status == 204 or not raw:
            return None
        try:
            return json.loads(raw)
        except ValueError:
            return None
    text = raw.decode("utf-8", errors="replace")
    refusal = _parse_refusal(text)
    raise session_error_from_response(
        refusal.get("code"), refusal.get("error"), refusal.get("details")
    ) or SessionHttpError(
        status,
        f"{method} {path} failed: HTTP {status}{f' {text}' if text else ''}",
        retry_after_from(response_headers),
    )


def _session_path(session_id: str, suffix: str = "") -> str:
    return f"/api/v1/sessions/{urllib.parse.quote(session_id, safe='')}{suffix}"


class SessionHttp:
    """The consumer's session endpoints."""

    def __init__(
        self,
        base_url: str,
        auth_provider: Any = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> None:
        self._base_url = base_url
        self._auth_provider = auth_provider
        self._headers = headers

    @property
    def upload_auth(self) -> Tuple[str, Any]:
        """(base_url, auth_provider) for a file part over the inline limit."""
        return self._base_url, self._auth_provider

    def _request(self, path: str, body: Any = None, method: str = "POST") -> Any:
        return session_request(
            self._base_url,
            path,
            body,
            auth_provider=self._auth_provider,
            headers=self._headers,
            method=method,
        )

    def open_session(
        self,
        agent_name: str,
        idempotency_key: Optional[str] = None,
        parent: Optional[SessionParent] = None,
    ) -> OpenedSession:
        body: Dict[str, Any] = {"agentName": agent_name}
        if idempotency_key is not None:
            body["idempotencyKey"] = idempotency_key
        if parent is not None:
            body["parent"] = parent.wire()
        return parse_opened_session(self._request("/api/v1/sessions", body))

    def list_sessions(self, query: str = "") -> SessionListPage:
        """``GET /api/v1/sessions``; ``query`` is built by ``list_sessions_query``."""
        return parse_session_list_page(self._request(f"/api/v1/sessions{query}", method="GET"))

    def read_token(self, session_id: str) -> "SessionReadGrant":
        """A reader's token for the session's channel, for its creator, the agent's provider
        side or an admin."""
        from .transcript import parse_read_grant

        return parse_read_grant(
            self._request(_session_path(session_id, "/read-token"), {}), session_id
        )

    def refresh_token(self, session_id: str) -> SessionToken:
        return parse_session_token(self._request(_session_path(session_id, "/token"), {}))

    def fetch_native_stream_token(
        self, session_id: str, stream_id: str
    ) -> "NativeStreamCredentials":
        """This consumer's read token for a stream the agent opened in the session."""
        path = _session_path(session_id, f"/streams/{urllib.parse.quote(stream_id, safe='')}/token")
        return parse_native_stream_credentials(self._request(path, {}))
