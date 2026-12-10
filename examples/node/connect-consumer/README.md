# Connect Consumer (Node)

Read an existing session by ID: its exchanges, progress, outcomes and
artifacts, from the session channel's History. Works for live and ended
sessions (experimental).

**Category:** Consumer -- sessions

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).
- A session id, printed by any session consumer (`Session <id> is ready`)

## Run

```bash
npx tsx index.ts <sessionId>
```

## Environment variables

| Variable         | Required | Description                                 |
| ---------------- | -------- | ------------------------------------------- |
| `BLOCKS_API_KEY` | Yes      | Blocks API key for authentication           |
| `BLOCKS_CDM_URL` | No       | CDM config URL (defaults to production CDN) |

## SDK concepts demonstrated

- `BlocksClient.create()` with `apiKey`
- `client.readTranscript(sessionId)` for the session's record, live or ended
- `SessionTranscript` and `TranscriptTurn`: input, progress, outcome, artifacts
