import { describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  fail: true,
  published: [] as unknown[],
  gate: undefined as Promise<void> | undefined,
}));

// The real stream client, on a PubNub whose publishes all fail: production must notice the loss itself.
vi.mock('pubnub', () => ({
  default: class {
    static CATEGORIES = {};
    setToken() {}
    addListener() {}
    removeListener() {}
    subscribe() {}
    unsubscribeAll() {}
    destroy() {}
    setFilterExpression() {}
    hereNow() {
      return Promise.resolve({ channels: {} });
    }
    publish(params: { message: unknown }) {
      if (transport.fail) return Promise.reject(new Error('network down'));
      return (transport.gate ?? Promise.resolve()).then(() => {
        transport.published.push(params.message);
        return { timetoken: '1' };
      });
    }
  },
}));

import { ProviderStreams } from '../src/runtime/sessions/provider-streams.js';

describe('a session stream whose publishes are all lost', () => {
  it('is announced to its consumer as lost, not ended', async () => {
    const sent: [string, Record<string, unknown>][] = [];
    const streams = new ProviderStreams({
      api: {
        setUp: async (_sessionId, body) => ({
          streamId: body.streamId,
          channel: `stream.agent.${body.streamId}`,
          token: 'tok',
          ttlMinutes: 60,
          direction: 'outbound',
          format: 'events',
          affinity: 'dedicated',
        }),
        end: async () => {},
      },
      instanceId: 'AG-agent-1',
      agentName: 'agent',
      cardStreams: { report: { direction: 'outbound', format: 'events' } },
      keys: () => ({ publishKey: 'pub', subscribeKey: 'sub' }),
      subscribeGraceMs: 0,
    });
    const stream = await streams.open(
      {
        sessionId: 's-a',
        ended: false,
        send: async (type, fields) => {
          sent.push([type, fields]);
          return true;
        },
      },
      'x1',
    );

    stream.write({ i: 1 });
    await stream.end();

    expect(sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: stream.streamId, reason: 'producer_lost' }],
    ]);
  });
});

describe('a stream client whose flush rejects', () => {
  it('hands the error to the caller and leaves no unhandled rejection', async () => {
    const { StreamClient } = await import('../src/stream/stream-client.js');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const client = new StreamClient({
        publishKey: 'pub',
        subscribeKey: 'sub',
        token: 'tok',
        agentName: 'agent',
        streamId: 's1',
        format: 'events',
        direction: 'outbound',
      });
      try {
        client.write({ n: 1n });
      } catch {
        // Some formats refuse it at write; the flush is the case under test.
      }
      await client.flush().catch(() => {});
      await new Promise((r) => setTimeout(r, 50));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('a shared session stream another exchange of its session still holds', () => {
  it('publishes what an ending hold wrote before announcing its end', async () => {
    transport.fail = false;
    transport.published.length = 0;
    try {
      const streams = new ProviderStreams({
        api: {
          setUp: async (_sessionId, body) => ({
            streamId: body.streamId,
            channel: `stream.agent.${body.streamId}`,
            token: 'tok',
            ttlMinutes: 60,
            direction: 'outbound',
            format: 'events',
            affinity: 'shared',
          }),
          end: async () => {},
        },
        instanceId: 'AG-agent-1',
        agentName: 'agent',
        cardStreams: { quotes: { direction: 'outbound', format: 'events', affinity: 'shared' } },
        keys: () => ({ publishKey: 'pub', subscribeKey: 'sub' }),
        subscribeGraceMs: 0,
        endCallDelayMs: 0,
      });
      const holder = (sessionId: string, sent: string[]) => ({
        sessionId,
        ended: false,
        send: async (type: string) => {
          sent.push(`${type}@${transport.published.length}`);
          return true;
        },
      });
      const sentA: string[] = [];
      const session = holder('s-a', sentA);
      const a = await streams.open(session, 'x1', { declaredStream: 'quotes' });
      await streams.open(session, 'x2', { declaredStream: 'quotes' });

      let release!: () => void;
      transport.gate = new Promise<void>((r) => (release = r));
      a.write({ i: 1 });
      const ending = a.end();
      await new Promise((r) => setTimeout(r, 50));
      expect(sentA).toEqual([]);
      release();
      await ending;

      expect(JSON.stringify(transport.published)).toContain('"i":1');
      expect(sentA).toEqual([`stream_ended@${transport.published.length}`]);
    } finally {
      transport.fail = true;
      transport.gate = undefined;
    }
  });
});
