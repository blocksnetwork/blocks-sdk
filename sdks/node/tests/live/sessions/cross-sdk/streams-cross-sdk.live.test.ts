// Session streams across SDKs. Needs blocks_network importable by $PYTHON.
import { createHash } from 'node:crypto';
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ExchangeContext as RealExchangeContext } from '../../../../src/index.js';
import type { SessionStreamReader } from '../../../../src/runtime/sessions/native-streams.js';
import { getBaseUrl, publishAgent } from '../../../helpers/live-test-config.js';
import { makePipeTestCard } from '../../../helpers/test-card.js';
import {
  createConsumer,
  liveGuard,
  openSessionWhenOffered,
  removeAgents,
  sessionsFlagOn,
  uniqueAgentName,
} from '../session-harness.js';
import { type BlocksClient, loadSessionSdk } from '../session-sdk.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const PYTHON = process.env.PYTHON ?? 'python3';
const CHILD_TIMEOUT_MS = 120_000;
const STREAMS = { _default: { direction: 'outbound', format: 'bytes' } } as const;
/** Matches STREAM_BYTES in stream_provider.py. */
const BYTES = Buffer.from(Array.from({ length: 40_000 }, (_, i) => 32 + (i % 90)));

function spawnPython(script: string, args: string[]): ChildProcessWithoutNullStreams {
  const child = spawn(PYTHON, [resolve(HERE, script), ...args], { env: process.env });
  child.stderr.pipe(process.stderr);
  return child;
}

async function firstJsonLine<T>(child: ChildProcessWithoutNullStreams): Promise<T> {
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    for await (const line of lines) {
      if (line.startsWith('{')) return JSON.parse(line) as T;
    }
    throw new Error(`${PYTHON} child exited without a JSON line`);
  } finally {
    clearTimeout(timer);
    lines.close();
  }
}

async function publishStreamAgent(prefix: string, agents: string[]) {
  const agentName = uniqueAgentName(prefix);
  const card = makePipeTestCard({ agentName, streams: STREAMS });
  await publishAgent(agentName, card, { billingMode: 'free', listing: 'private' });
  agents.push(agentName);
  return { agentName, card };
}

describe.skipIf(liveGuard || !sessionsFlagOn)('session streams across SDKs (live)', () => {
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

  it(
    'a Node caller reads the bytes stream a Python agent opens from an exchange',
    async () => {
      const sdk = await loadSessionSdk();
      const { agentName, card } = await publishStreamAgent('xs_pyprod', agents);
      const python = spawnPython('stream_provider.py', [agentName, JSON.stringify(card)]);
      children.push(python);
      expect(await firstJsonLine<{ event: string }>(python)).toEqual({ event: 'ready' });
      client = await createConsumer(sdk);

      const session = await openSessionWhenOffered(client, agentName);
      const exchange = session.send('bytes') as unknown as {
        onStream(cb: (s: SessionStreamReader) => void): unknown;
      };
      const reader = await new Promise<SessionStreamReader>((r) => exchange.onStream(r));
      const chunks: Uint8Array[] = [];
      for await (const chunk of reader.bytes()) chunks.push(chunk);
      await session.close();

      expect(reader.format).toBe('bytes');
      expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).equals(BYTES)).toBe(true);
    },
    CHILD_TIMEOUT_MS,
  );

  it(
    'a Python caller reads the bytes stream a Node agent opens from an exchange',
    async () => {
      const sdk = await loadSessionSdk();
      const { agentName, card } = await publishStreamAgent('xs_nodeprod', agents);
      const instance = await sdk.startAgentInstance({
        agentName,
        card,
        baseUrl: getBaseUrl(),
        handler: async () => ({ artifacts: [] }),
        onExchange: async (_ctx, exchange) => {
          const stream = await (exchange as unknown as RealExchangeContext).createStream({
            declaredStream: '_default',
          });
          stream.write(BYTES);
          await stream.end();
          return { artifacts: [] };
        },
      });
      stops.push(instance.stop);

      const consumer = spawnPython('stream_consumer.py', [agentName]);
      children.push(consumer);
      const report = await firstJsonLine<{ format: string; length: number; sha256: string }>(consumer);
      const exitCode = consumer.exitCode ?? (await once(consumer, 'exit'))[0];

      expect(exitCode).toBe(0);
      expect(report).toEqual({
        format: 'bytes',
        length: BYTES.length,
        sha256: createHash('sha256').update(BYTES).digest('hex'),
      });
    },
    CHILD_TIMEOUT_MS,
  );
});
