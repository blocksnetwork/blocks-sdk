# Session acceptance suite

Canonical cross-SDK fixtures for the session wire protocol. Node and Python
parity tests both load these files; neither SDK keeps its own copy.

## Scenarios

Paths are relative to the repository root. Every Node scenario runs against a
deployed backend with sessions on.

| Scenario | SDK | File |
|---|---|---|
| `call()` one-shot | Node | `sdks/node/tests/live/sessions/call.live.test.ts` |
| `openSession()` + 3 sends + close | Node | `sdks/node/tests/live/sessions/multi-exchange.live.test.ts` |
| Paid agent refused with `SESSION_PAID_AGENT_UNSUPPORTED` | Node | `sdks/node/tests/live/sessions/paid-agent-refusal.live.test.ts` |
| A task completes on a concurrency-1 instance while a turn is in flight | Node | `sdks/node/tests/live/sessions/task-coexistence.live.test.ts` |
| An instance that names itself keeps the 30-day control token and serves a task; a session-wire instance gets its own 24-hour one | Node | `sdks/node/tests/live/sessions/task-guard.live.test.ts` |
| Liveness: a SIGKILLed instance fails its session `route_lost` within 20 s, a frozen one (SIGSTOP) within 60 s, and a network drop shorter than the backend's wait keeps the session | Node | `sdks/node/tests/live/sessions/liveness.live.test.ts` |
| Endings: creator close (`consumer_closed`), instance close and drain (`provider_closed`), each seen by both sides, and both session tokens refused within 90 s | Node | `sdks/node/tests/live/sessions/endings.live.test.ts` |
| Agent change: re-publishing the agent as paid fails its open session `agent_changed` on both sides, and both session tokens are refused within 90 s | Node | `sdks/node/tests/live/sessions/agent-changes.live.test.ts` |
| Channels and tokens: `sess.{sessionId}` per session, instance id `AG-{agentName}-{uuid}`, each token exact on its own channel and bound to its user id, refused on a sibling session and under another user id | Node | `sdks/node/tests/live/sessions/tokens.live.test.ts` |
| Caller recovery: after a network blip the caller replays History from its last timetoken, and each progress event and the outcome arrive once | Node | `sdks/node/tests/live/sessions/recovery.live.test.ts` |
| Time limits: instance idle (`idle_timeout`), caller idle (`consumer_closed`), exchange limit (`exchange_timeout`) | Node | `sdks/node/tests/live/sessions/time-limits.live.test.ts` |
| An 11-minute turn completes under the default 600 s idle limit | Node | `sdks/node/tests/live/sessions/long-turn.live.test.ts` |
| Fixture parity (both SDKs read and produce these fixtures) | Node + Python | `sdks/node/tests/session-fixtures-parity.test.ts`, `sdks/python/tests/test_session_fixtures_parity.py` |
| Cross-SDK: Node caller with a Python instance, Python caller with a Node instance, and Python with Python; each outcome answers its own exchange | Node + Python | `sdks/node/tests/live/sessions/cross-sdk/cross-sdk.live.test.ts` (spawns `provider.py` / `consumer.py` with `$PYTHON`) |
| Streams across SDKs: a Node caller reads a bytes stream a Python agent opens from an exchange, and a Python caller reads one a Node agent opens | Node + Python | `sdks/node/tests/live/sessions/cross-sdk/streams-cross-sdk.live.test.ts` (spawns `stream_provider.py` / `stream_consumer.py`) |
| Agent to agent across SDKs: a Node agent calls a Python agent from inside an exchange, and a Python agent calls a Node agent | Node + Python | `sdks/node/tests/live/sessions/cross-sdk/agent-to-agent.live.test.ts` (spawns `provider.py` / `delegating_provider.py`) |
| Python `call()`, `open_session()` with three exchanges, and a task on an instance that also serves sessions | Python | `sdks/python/tests/live/sessions/test_sessions_happy_path_live.py` |

## Running

Live scenarios need `PUBNUB_LIVE_TEST=1`, `BLOCKS_API_KEY` and
`BLOCKS_BACKEND_URL` pointing at a deployment with sessions, and
`SESSIONS_FLAG_ON=1` to declare that the backend has them on for the key's
org. Set `BLOCKS_CDM_URL` to that deployment's `/api/v1/cdm`, or
`BLOCKS_SUBSCRIBE_KEY` / `BLOCKS_PUBLISH_KEY`, when its keyset is not the one
the default CDM serves. The long turn sets the run's length, about 12 minutes.

`connector.live.test.ts` is the managed-session live test. It runs against
agents and a keyset provisioned beforehand, once per keyset, and skips unless
its own variables are set; the header comment of the file lists them.

```sh
cd sdks/node
PUBNUB_LIVE_TEST=1 SESSIONS_FLAG_ON=1 npx vitest run tests/live/sessions
```

## Rule for implementing changes

A change that makes a scenario pass **MUST NOT** weaken the test to get there: no loosened bound,
dropped assertion, widened timeout, or retry around the behavior under test. If
the scenario is wrong against the session protocol, fix the protocol definition
first and change the test to match it, in the same pull request.
