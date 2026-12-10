"""argv: <agent_name>. Sends one exchange and reads the stream the agent opens from it. Prints
one JSON report line: the stream's format and the sha256 and length of its bytes."""

import hashlib
import json
import os
import queue
import sys
import time

from blocks_network import BlocksClient

ROUTE_WAIT_S = 30.0
STREAM_WAIT_S = 30.0


def _open_when_routed(client, agent_name):
    deadline = time.monotonic() + ROUTE_WAIT_S
    while True:
        try:
            return client.open_session(agent_name)
        except Exception as err:
            if getattr(err, "code", None) != "SESSION_NO_ROUTE" or time.monotonic() > deadline:
                raise
            time.sleep(0.5)


def main() -> None:
    agent_name = sys.argv[1]
    client = BlocksClient.create(
        billing_mode="free",
        api_key=os.environ["BLOCKS_API_KEY"],
        base_url=os.environ["BLOCKS_BACKEND_URL"],
    )
    try:
        session = _open_when_routed(client, agent_name)
        readers: "queue.Queue" = queue.Queue()
        exchange = session.send("bytes")
        exchange.on_stream(readers.put)
        reader = readers.get(timeout=STREAM_WAIT_S)
        data = b"".join(reader.bytes())
        session.close()
        print(
            json.dumps(
                {
                    "format": reader.format,
                    "length": len(data),
                    "sha256": hashlib.sha256(data).hexdigest(),
                }
            ),
            flush=True,
        )
    finally:
        client.destroy()


if __name__ == "__main__":
    main()
