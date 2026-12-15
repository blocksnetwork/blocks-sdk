/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { StreamClient, _resetUuidCounter } from '../src/stream/stream-client.js';

const PUBLISH_LATENCY_MS = 2;

const bus = vi.hoisted(() => ({
  listeners: new Set<any>(),
  startedSeqs: [] as number[],
}));

vi.mock('pubnub', () => ({
  default: vi.fn().mockImplementation(() => {
    const own = new Set<any>();
    return {
      setToken: vi.fn(),
      setFilterExpression: vi.fn(),
      addListener: (l: any) => { own.add(l); bus.listeners.add(l); },
      removeListener: (l: any) => { own.delete(l); bus.listeners.delete(l); },
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
      unsubscribeAll: vi.fn(),
      destroy: vi.fn(),
      hereNow: vi.fn().mockResolvedValue({ channels: {} }),
      publish: async (params: any) => {
        bus.startedSeqs.push(params.message.seq);
        await new Promise((r) => setTimeout(r, PUBLISH_LATENCY_MS));
        const message = JSON.parse(JSON.stringify(params.message));
        for (const l of [...bus.listeners]) {
          if (!own.has(l)) l.message?.({ channel: params.channel, message });
        }
        return { timetoken: '17000000000000000' };
      },
    };
  }),
}));

function makeClient(
  direction: 'inbound' | 'outbound',
  format: 'bytes' | 'events' = 'bytes',
): StreamClient {
  return new StreamClient({
    subscribeKey: 'sub-key',
    publishKey: 'pub-key',
    token: 'test-token',
    agentName: 'test_agent',
    streamId: 'burst-stream',
    direction,
    format,
  } as any);
}

const sha256 = (chunks: Uint8Array[]): string => {
  const hash = createHash('sha256');
  for (const c of chunks) hash.update(c);
  return hash.digest('hex');
};

describe('a burst written to a stream', () => {
  beforeEach(() => {
    _resetUuidCounter();
    bus.listeners.clear();
    bus.startedSeqs = [];
  });

  it('delivers 5 MB written with no pause, complete and in order', async () => {
    const reader = makeClient('inbound');
    const writer = makeClient('outbound');
    const sent: Uint8Array[] = [];
    for (let i = 0; i < 80; i++) {
      sent.push(Uint8Array.from({ length: 65536 }, (_, j) => (i * 131 + j * 31 + 7) & 255));
    }

    const received: Uint8Array[] = [];
    const reading = (async () => {
      for await (const chunk of reader.bytes()) received.push(chunk);
    })();

    for (const chunk of sent) writer.write(chunk);
    await writer.end();
    await reading;

    expect(received.reduce((n, c) => n + c.length, 0)).toBe(80 * 65536);
    expect(sha256(received)).toBe(sha256(sent));
    expect(writer.publishFailures).toBe(0);
    await reader.end();
  }, 30_000);

  it('delivers a burst of large events complete and in order, each as it was when written', async () => {
    const reader = makeClient('inbound', 'events');
    const writer = makeClient('outbound', 'events');

    const received: number[] = [];
    const reading = (async () => {
      for await (const event of reader.events<{ n: number }>()) received.push(event.n);
    })();

    const reused = { n: 0, pad: 'x'.repeat(64_000) };
    for (let i = 0; i < 80; i++) {
      reused.n = i;
      writer.write(reused);
    }
    await writer.end();
    await reading;

    expect(received).toEqual(Array.from({ length: 80 }, (_, i) => i));
    expect(writer.publishFailures).toBe(0);
    await reader.end();
  }, 30_000);

  // Holds for a reader on a published SDK too, which this change cannot reach.
  it('publishes one message at a time, so its parts never interleave with the next', async () => {
    const writer = makeClient('outbound');
    for (let i = 0; i < 20; i++) writer.write(new Uint8Array(65536));
    await writer.end();

    const dataSeqs = bus.startedSeqs.slice(0, -1);
    expect(new Set(dataSeqs).size).toBe(20);
    expect(dataSeqs).toEqual([...dataSeqs].sort((a, b) => a - b));
  }, 30_000);
});
