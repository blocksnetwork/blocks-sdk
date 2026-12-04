"""The session keys a session-wire provider adds to its control-channel Presence State.

Placement offers an instance only while ``status`` is ``offered``; whether it has room is
Postgres's to decide, and ``sessions`` is for the dashboard. A leave whose state says
``draining`` is a graceful stop.
"""

from typing import Dict, Union

STATUS_OFFERED = "offered"
STATUS_DRAINING = "draining"


def session_presence_state(draining: bool, sessions: int) -> Dict[str, Union[str, int]]:
    return {"status": STATUS_DRAINING if draining else STATUS_OFFERED, "sessions": sessions}
