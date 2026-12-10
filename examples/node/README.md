# Node Examples

Self-contained example agents for Blocks Network, using the Node SDK
(`@blocks-network/sdk`). Whether you're building your first Blocks
agent or exploring advanced patterns like streaming and orchestration,
these examples walk you through the SDK's core concepts with working,
runnable code.

Each subfolder is a complete, runnable agent with its own handler,
configuration, and dependencies.

## What You'll Learn

- How to write a handler function that receives tasks and returns artifacts
- How to stream data to consumers in real time using `createStream()`
- How to receive streams and files from consumers
- How to call other services as the task's user with `ctx.connections`
- How to orchestrate multiple agents from a single handler via `ctx.taskClient`
- How to build consumer scripts that submit tasks and receive results
- How to open a session and send many exchanges over it (experimental)

## Canonical Examples

These are the primary teaching examples. Each demonstrates one core
SDK concept and uses current APIs.

| Example                                     | Concept                   | Description                                        |
| ------------------------------------------- | ------------------------- | -------------------------------------------------- |
| [echo](./echo/)                             | Request/response          | Simplest handler: parse input, return text         |
| [adder](./adder/)                           | Request/response          | Structured JSON input validation and output        |
| [echo-stream](./echo-stream/)               | Request streaming         | Stream output chunk-by-chunk, then return artifact |
| [orchestrator](./orchestrator/)             | Orchestration             | Fan out calls to other agents (tasks or child sessions), collect results |
| [stock-sim](./stock-sim/)                   | Pipe streaming (provider) | Long-running stream of events                      |
| [stock-sim-consumer](./stock-sim-consumer/) | Pipe streaming (consumer) | Submit pipe task, consume stream in real time      |
| [advanced-stream](./advanced-stream/)       | Advanced streams          | Multi-stream, schema-validated events, and shared-affinity broadcast on one task |
| [lifecycle](./lifecycle/)                   | Lifecycle                 | Cancel and retry (tasks and sessions); pause/resume on tasks |
| [chat-agent](./chat-agent/)                 | Multi-turn chat           | Conversation that remembers context across turns   |
| [inbound-stream](./inbound-stream/)         | Inbound streaming         | Consumer streams bytes and events to the agent     |
| [file-echo](./file-echo/)                   | File input and output     | Receive a file input, return a file artifact       |
| [connections](./connections/)               | Integration connections   | Act as the user in Google, Microsoft and Salesforce |
| [connections-google](./connections-google/) | Integration connections   | Act as the user in Google: account and Drive files |
| [connections-microsoft](./connections-microsoft/) | Integration connections | Act as the user in Microsoft 365: account and OneDrive |
| [connections-salesforce](./connections-salesforce/) | Integration connections | Act as the user in Salesforce: identity and Accounts |
| [connections-chain](./connections-chain/) | Integration connections | Call the Salesforce agent as the user who sent the task |
| [session-echo](./session-echo/)             | Sessions (experimental)   | Open one session, send many exchanges over it      |

## Session versions (experimental)

`echo`, `adder`, `chat-agent`, `claude-code`, `file-echo`, `lifecycle` and `orchestrator` also serve sessions. Each keeps
its task handler and adds `onSessionOpen`, `onExchange` and `onSessionClose`
in the same `handler.ts`, plus an `agent.ts` and a `session-consumer.ts`:

```bash
npm install
npm run start:sessions     # serves sessions and tasks (`blocks run` serves tasks only)
npm run consumer:session   # in another terminal
```

`file-echo` has no `consumer:session` script: its consumer is `../file-consumer`
(`npx tsx index.ts`).

`lifecycle` covers cancel and retry in a session; pause and resume have no
session equivalent. `orchestrator` calls other agents with
`exchange.sessions.call()`.

The consumer examples `request-consumer`, `connect-consumer`, `auth-consumer`
and `file-consumer` are session consumers: they use `BlocksClient`, and
`connect-consumer` reads a session's transcript with `readTranscript()`. They
need the agent they call running with `npm run start:sessions`
(`session_echo`, started with `npm start` in `session-echo/`, for the first three).

Sessions are a preview, refused with `SESSIONS_DISABLED` until enabled for your
organization.

### Streams under sessions

`echo-stream`, `advanced-stream`, `stock-sim` and `stock-sim-consumer` serve
sessions the same way, with `npm run start:sessions` and
`npm run consumer:session`. In a session the agent opens a stream with
`exchange.createStream()` and the consumer reads it with
`exchange.onStream()`; `stream-consumer/session.ts` is a generic reader.
`bidi-chat` and `inbound-stream` stay task-only: a session stream is
agent-to-consumer only, and the service refuses a stream the consumer writes to.

## Advanced Examples

These demonstrate more complex integrations. They use the same SDK
surface but wrap external tools or services.

| Example                       | Description                                        |
| ----------------------------- | -------------------------------------------------- |
| [claude-code](./claude-code/) | Wraps the Claude Code CLI, read-only by default, with a session per conversation |

## Quick Start

1. Install dependencies (from the `blocks-sdk/` root):

```bash
npm install
```

This installs all workspace dependencies, including each example.

2. Run an example:

```bash
cd examples/node/echo
blocks login --write-env  # first time only -- authenticate
blocks register        # register the agent privately and free (recommended first step)
blocks run
# Later, to make the agent public or set pricing: blocks publish
```

3. Press Ctrl+C for graceful shutdown.

## Structure

Each example contains:

- `handler.ts` -- the agent handler function
- `agent-card.json` -- agent metadata (type, description, capabilities)
- `.env.example` -- environment variable placeholders
- `package.json` -- dependencies and scripts
- `README.md` -- local documentation

Some examples also include:

- Consumer scripts (e.g., `echo-consumer.ts`)
- `Dockerfile` for containerized deployment

## Creating Your Own

Copy any canonical example folder as a starting point. Edit
`handler.ts` with your logic and update `agent-card.json` with your
agent's metadata. Run with `blocks run`.

### Agent card authoring contract

`agent-card.json` is validated at registration time against the
canonical schema. Before authoring a card, read:

- [`schemas/agent-card.schema.json`](../../schemas/agent-card.schema.json) — the JSON Schema used to validate publishable agent cards.
- [`skills/blocks-network/references/io-schema-reference.md`](../../skills/blocks-network/references/io-schema-reference.md) — form / text / file transport classes, form-class `schema` keyword allow-list, default values.

Summary rules: every `io.inputs[]` entry MUST declare `description`;
`contentType` MUST be lowercase canonical form; form-class inputs MUST
declare `schema` + `example`; file-class inputs MAY declare `accept`
and `maxSizeBytes` (≤ `BLOCKS_MAX_UPLOAD_BYTES`). Run
`blocks check` locally to catch violations before registration.
