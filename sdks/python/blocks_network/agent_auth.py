"""
AgentAuth -- API key-based authentication for agent instances.

Exchanges a long-lived API key (BLOCKS_API_KEY) for short-lived JWTs
via POST /api/v1/auth/agent/connect, handles transparent token refresh
with threading.Lock-based mutex to prevent concurrent refresh requests.

Cross-SDK parity with packages/node/src/runtime/agent-auth.ts.
"""

from __future__ import annotations

import json
import logging
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple, TypedDict

from ._rate_limit import (
    HTTP_TOO_MANY_REQUESTS,
    RateLimitedError,
    RateLimitHold,
    retry_after_from,
)
from .protocol_version import CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER
from .tls import https_context
from .write_affinity import capture_affinity, inject_affinity

logger = logging.getLogger(__name__)

# ============================================================================
# Error codes returned by the backend
# ============================================================================

ERROR_CODE_API_KEY_INVALID = "API_KEY_INVALID"
ERROR_CODE_REFRESH_TOKEN_INVALID = "REFRESH_TOKEN_INVALID"
ERROR_CODE_AGENT_FORCED_OFFLINE = "AGENT_FORCED_OFFLINE"
ERROR_CODE_INSTANCE_ID_NOT_MINTED = "INSTANCE_ID_NOT_MINTED"


def _forced_offline_message() -> str:
    """Message shown when an administrator has forced the agent offline.

    The SDK owns this human-facing sentence; the backend's ``error`` field is
    its own full sentence, so interpolating it here would double-render.
    """
    return (
        "Agent forced offline by an administrator. "
        "It must be re-enabled before it can reconnect."
    )


# ============================================================================
# Connect payload type (TypedDict at the SDK <-> backend boundary)
# ============================================================================


class RegistrationPayload(TypedDict, total=False):
    """Wire shape for POST /api/v1/auth/agent/connect.

    Mirrors the Node SDK ``RegistrationPayload`` interface. Documented as
    a ``TypedDict`` so ``billingMode`` is typed at the SDK <-> backend
    boundary and not smuggled through a bare ``Dict[str, Any]``. All
    fields are optional in the structural type (``total=False``); the
    backend Zod schema validates required-ness. The SDK serializes a
    partial dict and strips ``None`` before sending.

    Wire fields use camelCase. ``billingMode`` is REQUIRED
    on every real connect request, and is populated by the SDK from the
    registry GET at boot. There is no provider-supplied override.
    """

    agentName: str
    instanceId: str
    billingMode: Literal["free", "paid"]
    listing: str
    expectedInstances: int
    concurrency: int
    maxPendingBacklog: int
    maxRunningTimeSec: int
    deviceOs: str
    sdkLanguage: str
    sdkVersion: str
    protocolVersions: List[str]
    preferredProtocolVersion: str
    cliVersion: str


@dataclass(frozen=True)
class ControlToken:
    """A session-wire instance's control token: bound to its instance id and renewed at 80%."""

    pam_token: str
    ttl_minutes: float


def control_token_of(body: Any) -> Optional[ControlToken]:
    """The renewable per-instance control token a connect or refresh response carries, if any."""
    if not isinstance(body, dict):
        return None
    pam_token = body.get("pamToken")
    ttl = body.get("pamTokenTtlMinutes")
    if not isinstance(pam_token, str) or not pam_token:
        return None
    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or not ttl > 0:
        return None
    return ControlToken(pam_token=pam_token, ttl_minutes=ttl)


# ============================================================================
# Exceptions
# ============================================================================


class AgentAuthFatalError(RuntimeError):
    """Raised when the API key is permanently invalid (revoked, expired, etc.).

    This is a fatal error -- the agent should shut down.
    """


class AgentAuthHttpError(RuntimeError):
    """A connect or refresh answered with an HTTP error that is not fatal; ``status`` is that
    answer's."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


# ============================================================================
# AgentAuth
# ============================================================================


class AgentAuth:
    """API key-based agent authentication with thread-safe refresh.

    Parameters
    ----------
    api_key:
        The long-lived API key (e.g. ``bk_...``).
    base_url:
        Backend base URL (e.g. ``https://api.example.com``).
    """

    def __init__(self, api_key: str, base_url: str) -> None:
        if not api_key:
            raise ValueError("api_key is required")
        if not base_url:
            raise ValueError("base_url is required")
        self._api_key = api_key
        self._base_url = base_url.rstrip("/")
        self._access_token: Optional[str] = None
        self._refresh_token: Optional[str] = None
        self._registration_payload: Optional[RegistrationPayload] = None
        self._lock = threading.Lock()
        self._rate_limit = RateLimitHold()
        self._control_token_listener: Optional[Callable[[ControlToken], None]] = None

    # -- Public API ---------------------------------------------------------

    def init(self, registration_payload: Optional[RegistrationPayload] = None) -> Dict[str, Any]:
        """Connect the agent and obtain initial JWT + refresh token.

        Calls POST /api/v1/auth/agent/connect with the API key.
        The payload is stored for re-connection on refresh token
        invalidation.

        Parameters
        ----------
        registration_payload:
            Dict with agent connect fields (name, instanceId, scaling,
            etc.). Stored for re-connection fallback. If ``None``, reuses
            the previously stored payload.

        Returns
        -------
        dict
            The full connect response including agent data,
            ``accessToken``, ``refreshToken``, and ``expiresIn``.

        Raises
        ------
        AgentAuthFatalError
            If the API key is invalid, expired, or revoked.
        RateLimitedError
            If the API key is rate limited; retry after ``retry_after``.
        """
        if registration_payload is not None:
            self._registration_payload = registration_payload
        self._rate_limit.check("Agent connect")

        url = f"{self._base_url}/api/v1/auth/agent/connect"
        body_bytes = (
            json.dumps(self._registration_payload).encode("utf-8")
            if self._registration_payload
            else None
        )

        try:
            data = self._post(url, body=body_bytes, headers=self._api_key_headers())
        except _HttpError as exc:
            self._raise_if_rate_limited(exc, "Agent connect")
            code = exc.body.get("code", "") if isinstance(exc.body, dict) else ""
            # Three connect failures are fatal (the agent can never obtain
            # runtime credentials, so the caller terminates the process): an
            # administrator force-offline, a revoked/invalid API key, and a
            # minted id the backend no longer issues (below). Everything else
            # (transient 5xx, 404 not-published, network) is retryable and must
            # stay non-blocking, so raise the transient error and the caller
            # does NOT exit.
            if code == ERROR_CODE_AGENT_FORCED_OFFLINE:
                raise AgentAuthFatalError(_forced_offline_message()) from exc
            if code == ERROR_CODE_API_KEY_INVALID:
                raise AgentAuthFatalError(
                    f"API key invalid or revoked: "
                    f"{exc.body.get('error', 'API_KEY_INVALID') if isinstance(exc.body, dict) else 'API_KEY_INVALID'}"
                ) from exc
            # A re-connect resent a minted id the backend no longer has (the agent
            # was deleted and published again). The process's PubNub identity is
            # that id, so only a restart, which is minted a new one, recovers.
            if code == ERROR_CODE_INSTANCE_ID_NOT_MINTED:
                raise AgentAuthFatalError(
                    "Instance id no longer issued to this agent; restart the instance to be issued a new one."
                ) from exc
            error_msg = (
                exc.body.get("error", f"HTTP {exc.status}")
                if isinstance(exc.body, dict)
                else f"HTTP {exc.status}"
            )
            raise AgentAuthHttpError(
                exc.status, f"Agent connect failed: {error_msg}"
            ) from exc

        self._access_token = data["accessToken"]
        self._refresh_token = data["refreshToken"]
        # A re-connect must resend the minted id, or the backend mints another
        # and the instance's PubNub identity no longer matches it.
        minted = data.get("instanceId")
        if (
            self._registration_payload is not None
            and "instanceId" not in self._registration_payload
            and isinstance(minted, str)
        ):
            self._registration_payload = {**self._registration_payload, "instanceId": minted}
        return data

    def get_access_token(self) -> Optional[str]:
        """Return the current access token (JWT), or None if not initialized."""
        return self._access_token

    def get_api_key(self) -> str:
        """Return the API key."""
        return self._api_key

    def refresh(self) -> None:
        """Refresh the JWT.

        Uses ``threading.Lock`` so only one thread refreshes at a time;
        other threads wait for the lock holder to finish.
        """
        with self._lock:
            self._do_refresh()

    def on_control_token(self, listener: Callable[[ControlToken], None]) -> None:
        """Gets every control token a refresh brings, renewal or fallback re-connect; not the first connect's."""
        self._control_token_listener = listener

    def renew_control_token(self, instance_id: str) -> bool:
        """Returns True once the listener has been given the renewed token."""
        with self._lock:
            return self._do_refresh(instance_id) is not None

    # -- Private helpers ----------------------------------------------------

    def _emit_control_token(self, body: Any) -> Optional[ControlToken]:
        token = control_token_of(body)
        if token is not None and self._control_token_listener is not None:
            self._control_token_listener(token)
        return token

    def _do_refresh(self, instance_id: Optional[str] = None) -> Optional[ControlToken]:
        """Perform the actual refresh call and return the control token it brought.

        On ``REFRESH_TOKEN_INVALID``, falls back to re-connection via
        ``init()`` with the stored connect payload.
        On ``API_KEY_INVALID``, raises ``AgentAuthFatalError``.
        On a 429, and until its ``Retry-After`` has passed, raises ``RateLimitedError``.
        """
        self._rate_limit.check("Token refresh")
        url = f"{self._base_url}/api/v1/auth/agent/refresh"
        payload: Dict[str, Any] = {"refreshToken": self._refresh_token}
        if instance_id is not None:
            payload["instanceId"] = instance_id
        body = json.dumps(payload).encode("utf-8")

        headers = self._api_key_headers()
        headers["Content-Type"] = "application/json"

        try:
            data = self._post(url, body=body, headers=headers)
            self._access_token = data["accessToken"]
            self._refresh_token = data["refreshToken"]
        except _HttpError as exc:
            self._raise_if_rate_limited(exc, "Token refresh")
            error_body = exc.body
            code = error_body.get("code", "") if isinstance(error_body, dict) else ""

            if code == ERROR_CODE_REFRESH_TOKEN_INVALID:
                # A new connect mints a new control token, which supersedes the old one.
                return self._emit_control_token(self.init())

            if code == ERROR_CODE_AGENT_FORCED_OFFLINE:
                # Forced offline by an administrator -- fatal. Must NOT fall
                # into the re-connection path above, which would re-register
                # and bypass the ban.
                raise AgentAuthFatalError(_forced_offline_message()) from exc

            if code == ERROR_CODE_API_KEY_INVALID:
                raise AgentAuthFatalError(
                    f"API key invalid or revoked: {error_body.get('error', 'API_KEY_INVALID')}"
                ) from exc

            # Unknown error
            raise AgentAuthHttpError(
                exc.status,
                f"Token refresh failed: {error_body.get('error', f'HTTP {exc.status}') if isinstance(error_body, dict) else f'HTTP {exc.status}'}"
            ) from exc
        return self._emit_control_token(data)

    def authenticated_request(
        self,
        url: str,
        method: str = "GET",
        body: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[Dict[str, Any], int]:
        """Make an authenticated HTTP request with automatic 401 retry.

        Attaches the Bearer token and retries once on 401 after refreshing.
        Every HTTP call through this class (data-plane and auth-plane)
        echoes the cached ``X-Write-Affinity`` header on the outgoing
        request and captures it from the response, so write-affinity is
        never dropped across connect/refresh/data-plane transitions.

        Returns
        -------
        tuple of (parsed JSON body, HTTP status code)
        """
        token = self._access_token
        if not token:
            raise RuntimeError("AgentAuth not initialized -- call init() first")

        req_headers = dict(headers) if headers else {}
        req_headers["Authorization"] = f"Bearer {token}"
        req_headers.setdefault(PROTOCOL_VERSION_HEADER, CURRENT_PROTOCOL_VERSION)
        inject_affinity(req_headers)

        try:
            return self._request(
                url,
                method=method,
                body=body,
                headers=req_headers,
            )
        except _HttpError as exc:
            if exc.status != 401:
                raise

        # 401 -- refresh and retry once
        self.refresh()

        new_token = self._access_token
        if not new_token:
            raise RuntimeError("Failed to obtain access token after refresh")

        req_headers["Authorization"] = f"Bearer {new_token}"
        inject_affinity(req_headers)
        return self._request(
            url,
            method=method,
            body=body,
            headers=req_headers,
        )

    def _raise_if_rate_limited(self, exc: "_HttpError", what: str) -> None:
        if exc.status != HTTP_TOO_MANY_REQUESTS:
            return
        err = RateLimitedError(f"{what} rate limited (HTTP 429)", exc.retry_after)
        self._rate_limit.record(err)
        raise err from exc

    # -- HTTP helpers -------------------------------------------------------

    def _api_key_headers(self) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
            PROTOCOL_VERSION_HEADER: CURRENT_PROTOCOL_VERSION,
        }
        inject_affinity(headers)
        return headers

    def _post(
        self,
        url: str,
        body: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Dict[str, Any]:
        """POST request returning parsed JSON. Raises _HttpError on non-2xx."""
        result, _status = self._request(url, method="POST", body=body, headers=headers)
        return result

    def _request(
        self,
        url: str,
        method: str = "GET",
        body: Optional[bytes] = None,
        headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[Dict[str, Any], int]:
        """Low-level HTTP request returning (parsed JSON, status code).

        Always captures ``X-Write-Affinity`` from successful responses. The
        backend sets it on every successful mutation -- including the
        anonymous auth-plane endpoints (``/auth/agent/connect``,
        ``/auth/agent/refresh``) -- precisely so the SDK's first follow-up
        data-plane read hits primary after a fresh connect or refresh.
        """
        ssl_ctx = https_context()
        req = urllib.request.Request(
            url,
            data=body,
            headers=headers or {},
            method=method,
        )

        try:
            with urllib.request.urlopen(req, context=ssl_ctx, timeout=30) as resp:
                capture_affinity(resp)
                resp_body = resp.read().decode("utf-8")
                if not resp_body:
                    return {}, resp.status
                return json.loads(resp_body), resp.status
        except urllib.error.HTTPError as exc:
            error_body: Any = {}
            try:
                raw = exc.read().decode("utf-8") if exc.fp else ""
                if raw:
                    error_body = json.loads(raw)
            except (json.JSONDecodeError, ValueError):
                pass

            raise _HttpError(exc.code, error_body, retry_after_from(exc.headers)) from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(f"Request failed: {exc.reason}") from exc


class _HttpError(Exception):
    """Internal exception carrying HTTP status and parsed body."""

    def __init__(self, status: int, body: Any = None, retry_after: Optional[float] = None) -> None:
        super().__init__(f"HTTP {status}")
        self.status = status
        self.body = body
        self.retry_after = retry_after
