"""The session policy gate's refusal of a publish.

PubNub answers it 403, as it does a PAM refusal, so only the marker in the abort body tells them
apart. Mirrors ``sdks/node/src/runtime/sessions/policy-refusal.ts``.
"""

from __future__ import annotations

import json
from typing import Any, Optional

_POLICY_REFUSAL_CODE = "PolicyRejected"
_POLICY_ERRORS = frozenset({"policy_rejected", "policy_unavailable"})


def _status_code(exc: BaseException) -> Optional[int]:
    getter = getattr(exc, "get_status_code", None)
    if callable(getter):
        try:
            return getter()
        except Exception:
            return None
    return getattr(exc, "_status_code", None)


def _body(exc: BaseException) -> Any:
    raw = getattr(exc, "_errormsg", None)
    if raw is None:
        getter = getattr(exc, "get_error_message", None)
        raw = getter() if callable(getter) else None
    if not isinstance(raw, str):
        return None
    try:
        return json.loads(raw)
    except (ValueError, TypeError):
        return None


def policy_refusal_error(exc: BaseException) -> Optional[str]:
    """The ``error`` of a publish the policy gate refused (403 with the gate's marker in the abort
    body), or None for any other failure."""
    if _status_code(exc) != 403:
        return None
    body = _body(exc)
    # PubNub wraps the abort payload as {"message": <payload>, "status": 403}.
    payload = body.get("message", body) if isinstance(body, dict) else None
    error = payload.get("error") if isinstance(payload, dict) else None
    if not isinstance(error, dict) or error.get("code") != _POLICY_REFUSAL_CODE:
        return None
    code = error.get("error")
    return code if code in _POLICY_ERRORS else None
