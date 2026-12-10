"""The exception PubNub raises when the session policy gate aborts a publish."""

from __future__ import annotations

import json
from typing import Any, Dict


class PubNubRefusal(Exception):
    """The PubNub exception a Before Publish abort raises: 403 with the abort body as JSON."""

    def __init__(self, body: Dict[str, Any]) -> None:
        super().__init__("Forbidden")
        self._status_code = 403
        self._errormsg = json.dumps(body)


def policy_refusal(error: str = "policy_rejected") -> PubNubRefusal:
    return PubNubRefusal(
        {
            "message": {
                "ok": False,
                "error": {"code": "PolicyRejected", "error": error, "message": "Never quote a price."},
            },
            "status": 403,
        }
    )
