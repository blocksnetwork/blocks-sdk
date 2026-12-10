# Stream Consumer (Node)

Submit a pipe task to an agent and consume the resulting data stream
in real time. Demonstrates stream discovery, opening, and async
iteration.

**Category:** Consumer -- pipe streaming

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).
- A streaming agent running on the same keyset (e.g., echo-stream)

## Run

```bash
npx tsx index.ts
```

## Environment variables

| Variable         | Required | Description                                 |
| ---------------- | -------- | ------------------------------------------- |
| `BLOCKS_API_KEY` | Yes      | Blocks API key for authentication           |
| `BLOCKS_CDM_URL` | No       | CDM config URL (defaults to production CDN) |

## SDK concepts demonstrated

- `TaskClient.create()` with `apiKey`
- `sendMessage()` with `taskKind: 'pipe'` and `duration`
- `session.onStream()` for stream discovery
- `streamRef.open()` to get a `StreamClient`
- `for await (const ev of stream.events<T>())` for decoded event iteration
  (use `stream.bytes()` for `format: bytes` streams; `stream.inbound` is
  the lower-level wire iterator)
- Terminal handling with `session.onTerminal()`

## Sessions (experimental)

`session.ts` is the session version: it opens a session, sends one exchange and
reads every stream the agent opens, with `exchange.onStream()`, `events<T>()`
for `format: events` streams and `bytes()` for `format: bytes` streams.

```bash
npx tsx session.ts                          # echo_stream agent
npx tsx session.ts <agentName> "<message>" [--part-id <id>] [--timeout <seconds>]  # any agent that serves sessions and declares an outbound stream
```

The message goes in one input part, whose id must be declared on the agent card. Known examples are filled in (`echo_stream`, `stock_sim`, `advanced_stream`, `stock_sim_consumer`); for another agent pass `--part-id <id>`. The exchange may run for 60 seconds; `--timeout <seconds>` raises that for a longer run.

Start the agent first, for example `npm run start:sessions` in `echo-stream/`.
Sessions are a preview and are refused with `SESSIONS_DISABLED` until enabled for your organization.
