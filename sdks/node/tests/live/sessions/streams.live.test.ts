import { describe, expect, it } from 'vitest';
import type { ExchangeContext as RealExchangeContext } from '../../../src/index.js';
import type { SessionStreamReader } from '../../../src/runtime/sessions/native-streams.js';
import { getTestTimeout } from '../../helpers/live-test-config.js';
import { getBaseUrl, publishAgent } from '../../helpers/live-test-config.js';
import { makePipeTestCard } from '../../helpers/test-card.js';
import {
  createConsumer,
  liveGuard,
  openSessionWhenOffered,
  removeAgents,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';


const STREAMS = {
  _default: { direction: 'outbound', format: 'bytes' },
  quotes: { direction: 'outbound', format: 'events', affinity: 'shared' },
  ticks: { direction: 'outbound', format: 'events' },
} as const;

/** Over one 16 KB message, so the bytes path splits it into multipart messages. */
const BYTES = Buffer.from(
  Array.from({ length: 40_000 }, (_, i) => String.fromCharCode(32 + (i % 90))).join(''),
);
const EVENT_COUNT = 50;

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

const firstStream = (exchange: { onStream(cb: (s: SessionStreamReader) => void): unknown }) =>
  new Promise<SessionStreamReader>((resolve) => {
    exchange.onStream(resolve);
  });

describe.skipIf(liveGuard || !sessionsFlagOn)('session streams (live)', () => {
  it(
    'round-trips bytes and events streams, keeps ORCL,MSFT and GOOG,F apart, and shares one stream within a session',
    async () => {
      const sdk = await loadSessionSdk();
      const agentName = uniqueAgentName('sess_stream');
      const card = makePipeTestCard({ agentName, streams: STREAMS });
      await publishAgent(agentName, card, { billingMode: 'free', listing: 'private' });
      const held: { end(): Promise<void> }[] = [];
      let ticksDone!: (written: number) => void;
      const ticksWritten = new Promise<number>((resolve) => (ticksDone = resolve));
      const instance = await sdk.startAgentInstance({
        agentName,
        card,
        baseUrl: getBaseUrl(),
        concurrency: 4,
        handler: async () => ({ artifacts: [] }),
        onExchange: async (_ctx, exchange) => {
          const ex = exchange as unknown as RealExchangeContext;
          const input = ex.requestParts[0]?.text ?? '';
          if (input.startsWith('join:')) {
            const [, symbols, n] = input.split(':');
            const stream = await ex.createStream({ declaredStream: 'quotes', params: { symbols } });
            for (let i = 0; i < EVENT_COUNT; i++) stream.write({ symbols, n, i });
            held.push(stream);
            if (n === '2') for (const s of held.splice(0)) await s.end();
          } else if (input === 'ticks') {
            const stream = await ex.createStream({ declaredStream: 'ticks' });
            let i = 0;
            while (!ex.isCancelled) {
              stream.write({ i: i++ });
              await new Promise((r) => setTimeout(r, 100));
            }
            await stream.end();
            ticksDone(i);
          } else if (input === 'bytes') {
            const stream = await ex.createStream({ declaredStream: '_default' });
            stream.write(BYTES);
            await stream.end();
          } else {
            const stream = await ex.createStream({
              declaredStream: 'quotes',
              params: { symbols: input },
            });
            for (let i = 0; i < EVENT_COUNT; i++) stream.write({ symbols: input, i });
            await stream.end();
          }
          return { artifacts: [] };
        },
      });
      const client = await createConsumer(sdk);
      try {
        const session = await openSessionWhenOffered(client, agentName);
        const bytesExchange = session.send('bytes') as unknown as Parameters<typeof firstStream>[0];
        const bytesStream = await firstStream(bytesExchange);
        const chunks = await collect(bytesStream.bytes());
        expect(bytesStream.format).toBe('bytes');
        expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).equals(BYTES)).toBe(true);

        const other = await openSessionWhenOffered(client, agentName);
        const orcl = session.send('ORCL,MSFT') as unknown as Parameters<typeof firstStream>[0];
        const goog = other.send('GOOG,F') as unknown as Parameters<typeof firstStream>[0];
        const [orclStream, googStream] = await Promise.all([firstStream(orcl), firstStream(goog)]);
        const [orclEvents, googEvents] = await Promise.all([
          collect(orclStream.events<{ symbols: string; i: number }>()),
          collect(googStream.events<{ symbols: string; i: number }>()),
        ]);

        expect(orclStream.streamId).not.toBe(googStream.streamId);
        expect(orclStream.declaredStream).toBe('quotes');
        expect(orclEvents.map((e) => e.i)).toEqual([...Array(EVENT_COUNT).keys()]);
        expect(new Set(orclEvents.map((e) => e.symbols))).toEqual(new Set(['ORCL,MSFT']));
        expect(googEvents.map((e) => e.i)).toEqual([...Array(EVENT_COUNT).keys()]);
        expect(new Set(googEvents.map((e) => e.symbols))).toEqual(new Set(['GOOG,F']));

        // Two exchanges of one session on the same params share one stream.
        const first = session.send('join:AAPL:1') as unknown as Parameters<typeof firstStream>[0];
        const firstReader = await firstStream(first);
        const second = session.send('join:AAPL:2') as unknown as Parameters<typeof firstStream>[0];
        const secondReader = await firstStream(second);
        type Joined = { n: string; i: number };
        const [firstEvents, secondEvents] = await Promise.all([
          collect(firstReader.events<Joined>()),
          collect(secondReader.events<Joined>()),
        ]);

        expect(secondReader.streamId).toBe(firstReader.streamId);
        const indexes = (events: Joined[], n: string) => events.filter((e) => e.n === n).map((e) => e.i);
        expect(indexes(firstEvents, '1')).toEqual([...Array(EVENT_COUNT).keys()]);
        expect(indexes(secondEvents, '2')).toEqual([...Array(EVENT_COUNT).keys()]);

        // A canceled stream turn delivers every event it wrote; the unit tests pin stream_ended arriving first.
        const ticks = session.send('ticks') as unknown as Parameters<typeof firstStream>[0] & {
          cancel(): Promise<void>;
        };
        const ticksReader = await firstStream(ticks);
        const ticksIter = ticksReader.events<{ i: number }>()[Symbol.asyncIterator]();
        // The producer is writing once its first tick arrives; cancel 2 s after that.
        const firstTick = await ticksIter.next();
        const ticksRead = collect({ [Symbol.asyncIterator]: () => ticksIter });
        await new Promise((r) => setTimeout(r, 2_000));
        await ticks.cancel();
        const written = await ticksWritten;
        expect([firstTick.value, ...(await ticksRead)].map((e) => e.i)).toEqual([...Array(written).keys()]);

        await Promise.all([session.close(), other.close()]);
      } finally {
        client.destroy();
        instance.stop();
        await removeAgents([agentName]);
      }
    },
    getTestTimeout(TURN_TIMEOUT_MS * 4),
  );
});
