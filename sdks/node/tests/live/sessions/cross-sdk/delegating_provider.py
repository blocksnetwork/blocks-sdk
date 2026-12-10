"""argv: <agent_name> <card_json> <callee>. Each exchange calls <callee> from inside itself and
answers with that agent's echo. Prints {"event": "ready"}, then runs until stdin closes."""

import base64
import json
import os
import sys

from blocks_network import start_agent_instance
from blocks_network.types import AgentInstanceOptions

CALL_TIMEOUT_S = 30.0


def _field(obj, name):
    return obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)


def main() -> None:
    agent_name, card_json, callee = sys.argv[1], sys.argv[2], sys.argv[3]

    def on_exchange(_ctx, exchange):
        text = "".join(_field(p, "text") or "" for p in exchange.request_parts)
        outcome = exchange.sessions.call(callee, text, timeout=CALL_TIMEOUT_S)
        inner = json.loads(base64.b64decode(_field(outcome.artifacts[0], "data")))
        payload = {"sdk": "python", "state": outcome.state, "inner": inner}
        return {"artifacts": [{"data": json.dumps(payload), "mimeType": "application/json"}]}

    runtime = start_agent_instance(
        AgentInstanceOptions(
            card=json.loads(card_json),
            agent_name=agent_name,
            base_url=os.environ["BLOCKS_BACKEND_URL"],
            on_exchange=on_exchange,
        )
    )
    print(json.dumps({"event": "ready"}), flush=True)
    try:
        sys.stdin.read()
    finally:
        runtime["stop_and_wait"]()


if __name__ == "__main__":
    main()
