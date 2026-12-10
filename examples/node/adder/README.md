# Adder (Node)

Canonical baseline request/response example. Parses structured JSON
input, validates fields, and returns a computed result as JSON.

**Category:** Canonical -- request/response

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).

## Install

```bash
cd examples/node/adder
npm install
```

## Run

```bash
blocks run
```

Send a task with input `{ "kind": "math_add", "a": 5, "b": 3 }` to
receive `{ "ok": true, "a": 5, "b": 3, "sum": 8 }`.

## SDK concepts demonstrated

- Structured JSON input parsing from `task.requestParts`
- Input validation with error throwing
- `ctx.reportStatus()` for progress updates
- Returning JSON artifacts with `mimeType: 'application/json'`

## What to edit

- Change `parseMathInput()` in `handler.ts` to accept different input
  shapes.
- Update `agent-card.json` to change the agent type or schema.

## Sessions (experimental)

`handler.ts` also exports `onSessionOpen`, `onExchange` and `onSessionClose`.
Each exchange carries one `{ a, b }` request; the session keeps a running total.

```bash
npm install
npm run start:sessions     # serves sessions and tasks
npm run consumer:session   # in another terminal
```

Sessions are a preview and are refused with `SESSIONS_DISABLED` until enabled for your organization.
