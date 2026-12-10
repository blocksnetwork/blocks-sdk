// An agent calls another from inside an exchange, across SDKs. Needs blocks_network importable by $PYTHON.
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { getBaseUrl } from '../../../helpers/live-test-config.js';
import { makeTestCard } from '../../../helpers/test-card.js';
import {
  artifactText,
  createConsumer,
  decodeEcho,
  delegationFlagOn,
  liveGuard,
  openSessionWhenOffered,
  publishSessionAgent,
  removeAgents,
  sessionsFlagOn,
} from '../session-harness.js';
import { type BlocksClient, loadSessionSdk } from '../session-sdk.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PYTHON = process.env.PYTHON ?? 'python3';
const OUTCOME_TIMEOUT_MS = 60_000;
const CHILD_TIMEOUT_MS = 120_000;
const DELEGATED = delegationFlagOn ? { delegationDepth: 1 } : {};

function spawnPython(script: string, args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(PYTHON, [resolve(HERE, script), ...args], { env: process.env });
  child.stderr.pipe(process.stderr);
  return child;
}

async function ready(child: ChildProcessWithoutNullStreams): Promise<void> {
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    for await (const line of lines) {
      if (line.startsWith('{')) {
        expect(JSON.parse(line)).toEqual({ event: 'ready' });
        return;
      }
    }
    throw new Error(`${PYTHON} child exited before it was ready`);
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

describe.skipIf(liveGuard || !sessionsFlagOn)('agent-to-agent sessions across SDKs (live)', () => {
  const agents: string[] = [];
  const children: ChildProcessWithoutNullStreams[] = [];
  const stops: (() => void)[] = [];
  let client: BlocksClient | undefined;

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    for (const stop of stops.splice(0)) stop();
    await client?.destroy?.();
  });
  afterAll(() => removeAgents(agents));

  async function callThrough(agentName: string) {
    const sdk = await loadSessionSdk();
    client = await createConsumer(sdk);
    const session = await openSessionWhenOffered(client, agentName);
    const outcome = await session.send('relay').waitForOutcome(OUTCOME_TIMEOUT_MS);
    await session.close();
    return { outcome, reply: JSON.parse(artifactText(outcome.artifacts[0])) };
  }

  it(
    'a Node agent calls a Python agent inside an exchange',
    async () => {
      const sdk = await loadSessionSdk();
      const callee = await publishSessionAgent('a2a_py', agents);
      const python = spawnPython('provider.py', [callee, JSON.stringify(makeTestCard({ agentName: callee }))]);
      children.push(python);
      await ready(python);
      const caller = await publishSessionAgent('a2a_node', agents);
      const provider = await sdk.startAgentInstance({
        agentName: caller,
        card: makeTestCard({ agentName: caller }),
        baseUrl: getBaseUrl(),
        onExchange: async (_ctx, exchange) => {
          const text = exchange.requestParts.map((p) => p.text ?? '').join('');
          const inner = await exchange.sessions.call(callee, text, { timeoutMs: OUTCOME_TIMEOUT_MS });
          const payload = { sdk: 'node', state: inner.state, inner: decodeEcho(inner.artifacts[0]) };
          return { artifacts: [{ data: JSON.stringify(payload), mimeType: 'application/json' }] };
        },
      });
      stops.push(provider.stop);

      const { outcome, reply } = await callThrough(caller);

      expect(outcome.state).toBe('completed');
      expect(reply).toMatchObject({ sdk: 'node', state: 'completed', inner: { sdk: 'python', text: 'relay', ...DELEGATED } });
    },
    CHILD_TIMEOUT_MS,
  );

  it(
    'a Python agent calls a Node agent inside an exchange',
    async () => {
      const sdk = await loadSessionSdk();
      const callee = await publishSessionAgent('a2a_nodeecho', agents);
      const provider = await sdk.startAgentInstance({
        agentName: callee,
        card: makeTestCard({ agentName: callee }),
        baseUrl: getBaseUrl(),
        onExchange: (ctx, exchange) => {
          const text = exchange.requestParts.map((p) => p.text ?? '').join('');
          const payload = { exchangeId: exchange.exchangeId, text, sdk: 'node', delegationDepth: ctx.delegation?.depth };
          return { artifacts: [{ data: JSON.stringify(payload), mimeType: 'application/json' }] };
        },
      });
      stops.push(provider.stop);
      const caller = await publishSessionAgent('a2a_pycaller', agents);
      const python = spawnPython('delegating_provider.py', [
        caller,
        JSON.stringify(makeTestCard({ agentName: caller })),
        callee,
      ]);
      children.push(python);
      await ready(python);

      const { outcome, reply } = await callThrough(caller);

      expect(outcome.state).toBe('completed');
      expect(reply).toMatchObject({ sdk: 'python', state: 'completed', inner: { sdk: 'node', text: 'relay', ...DELEGATED } });
    },
    CHILD_TIMEOUT_MS,
  );
});
