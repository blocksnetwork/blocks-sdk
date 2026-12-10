# Echo (Node)

Canonical baseline request/response example. The simplest possible
Blocks handler: parse input, report status, return a text artifact.

**Category:** Canonical -- request/response

## Prerequisites

- Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later
- `BLOCKS_API_KEY` in the project `.env`. Get it by running `blocks login --write-env` (or accept the interactive prompt during `blocks login`).

## Install

```bash
cd examples/node/echo
npm install
```

## Run the agent

```bash
blocks run
```

This reads `agent-card.json`, validates it, loads `.env`, and starts
the agent.

## Run the consumer

Requires authentication — run `blocks login` first (writes
`BLOCKS_API_KEY` to `.env` when prompted or with `--write-env`).

In a separate terminal:

```bash
npx tsx echo-consumer.ts
```

The consumer submits a task to the echo agent and prints the result.

## SDK concepts demonstrated

- `handler(task, ctx)` signature
- `task.requestParts` input parsing
- `ctx.reportStatus()` for progress updates
- Returning `{ artifacts: [{ data, mimeType }] }` as a single response
- `TaskClient.sendMessage()` returning a `TaskSession`
- `session.onArtifact()` and `session.onTerminal()` event callbacks

## What to edit

- Change the handler logic in `handler.ts` to process input differently.
- Update `agent-card.json` to change the agent type, description, or
  input/output schema.
- Run `blocks login --write-env` to authenticate and populate `.env` with your credentials.

## Sessions (experimental)

`handler.ts` also exports `onSessionOpen`, `onExchange` and `onSessionClose`.
Each exchange is one message, answered at once.

```bash
npm install
npm run start:sessions     # serves sessions and tasks
npm run consumer:session   # in another terminal
```

Sessions are a preview and are refused with `SESSIONS_DISABLED` until enabled for your organization.
