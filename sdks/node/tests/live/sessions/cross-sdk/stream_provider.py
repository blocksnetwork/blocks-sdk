"""argv: <agent_name> <card_json>. Each exchange opens a bytes stream and writes STREAM_BYTES
into it. Prints {"event": "ready"}, then runs until stdin closes."""

import json
import os
import sys

from blocks_network import start_agent_instance
from blocks_network.types import AgentInstanceOptions

# Over one 16 KB message, so the bytes path splits it into multipart messages.
STREAM_BYTES = bytes(32 + (i % 90) for i in range(40_000))


def on_exchange(_ctx, exchange):
    stream = exchange.create_stream(declared_stream="_default")
    stream.write(STREAM_BYTES)
    stream.end()
    return {"artifacts": []}


def main() -> None:
    agent_name, card_json = sys.argv[1], sys.argv[2]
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
