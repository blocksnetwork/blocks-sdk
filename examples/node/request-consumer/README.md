# Request Consumer (Node)

Open a session with an agent, send a message, wait for the outcome and
read its artifacts. The simplest possible consumer flow (experimental).

**Category:** Consumer -- sessions

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).
- A `session_echo` agent running on the same keyset (`../session-echo`, `npm start`)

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

- `BlocksClient.create()` with `apiKey` for consumer authentication
- `client.openSession()` and `session.send()`
- `exchange.onProgress()`, `exchange.onArtifact()` and `exchange.waitForOutcome()`
- `decodeInlineArtifact()` and `session.downloadArtifact()` to read artifacts
- `session.close()` and `client.destroy()` for cleanup
