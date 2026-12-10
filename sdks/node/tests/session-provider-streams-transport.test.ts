import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  fail: true,
  failDataOnly: false,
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
      const isData = (params.message as { type?: string }).type !== 'stream_end';
      if (transport.fail && (isData || !transport.failDataOnly)) {
        return Promise.reject(new Error('network down'));
      }
      return (transport.gate ?? Promise.resolve()).then(() => {
        transport.published.push(params.message);
        return { timetoken: '1' };
      });
    }
  },
}));

import { ProviderStreams } from '../src/runtime/sessions/provider-streams.js';

function providerStreams(affinity: 'dedicated' | 'shared', end: () => Promise<void> = async () => {}) {
  return new ProviderStreams({
    api: {
      setUp: async (_sessionId, body) => ({
        streamId: body.streamId,
        channel: `stream.agent.${body.streamId}`,
        token: 'tok',
        ttlMinutes: 60,
        direction: 'outbound',
        format: 'events',
        affinity,
      }),
      end,
    },
    instanceId: 'AG-agent-1',
    agentName: 'agent',
    cardStreams: { report: { direction: 'outbound', format: 'events', affinity } },
    keys: () => ({ publishKey: 'pub', subscribeKey: 'sub' }),
    subscribeGraceMs: 0,
    endCallDelayMs: 0,
  });
}

function holder(sent: [string, Record<string, unknown>][]) {
  return {
    sessionId: 's-a',
    ended: false,
    send: async (type: string, fields: Record<string, unknown>) => {
      sent.push([type, fields]);
      return true;
    },
  };
}

async function openDedicated(sent: [string, Record<string, unknown>][]) {
  return providerStreams('dedicated').open(holder(sent), 'x1');
}

describe('a session stream whose publishes are all lost', () => {
  it('is announced to its consumer as lost, not ended', async () => {
    const sent: [string, Record<string, unknown>][] = [];
    const stream = await openDedicated(sent);

    stream.write({ i: 1 });
    await stream.end();

    expect(sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: stream.streamId, reason: 'producer_lost' }],
    ]);
  });
});

describe('a session stream whose data publishes ran out of retries', () => {
  it('ends without its clean end marker, so its reader cannot complete on partial data', async () => {
    transport.failDataOnly = true;
    transport.published.length = 0;
    try {
      const sent: [string, Record<string, unknown>][] = [];
      const stream = await openDedicated(sent);

      stream.write({ i: 1 });
      await stream.end();

      expect(transport.published).toEqual([]);
      expect(sent.map(([type]) => type)).toEqual(['stream_failed']);
    } finally {
      transport.failDataOnly = false;
    }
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

describe('a session stream whose flush throws', () => {
  it('still ends, announcing the stream lost and ending its tokens', async () => {
    transport.fail = false;
    try {
      const sent: [string, Record<string, unknown>][] = [];
      const end = vi.fn(async () => {});
      const stream = await providerStreams('dedicated', end).open(holder(sent), 'x1');
      try {
        stream.write({ n: 1n });
      } catch {
        // The event stays buffered, so the end's flush throws on it.
      }

      await stream.end();

      expect(sent).toEqual([
        ['stream_failed', { exchangeId: 'x1', streamId: stream.streamId, reason: 'producer_lost' }],
      ]);
      await vi.waitFor(() => expect(end).toHaveBeenCalledOnce());
    } finally {
      transport.fail = true;
    }
  });

  it('is announced lost once when another hold of its exchange ends alongside it', async () => {
    transport.fail = false;
    try {
      const streams = providerStreams('shared');
      const sent: [string, Record<string, unknown>][] = [];
      const session = holder(sent);
      const a = await streams.open(session, 'x1', { declaredStream: 'report' });
      const b = await streams.open(session, 'x1', { declaredStream: 'report' });
      try {
        a.write({ n: 1n });
      } catch {
        // The event stays buffered, so a's flush throws on it.
      }

      await Promise.all([a.end(), Promise.resolve().then(() => b.end())]);

      expect(sent).toEqual([
        ['stream_failed', { exchangeId: 'x1', streamId: a.streamId, reason: 'producer_lost' }],
      ]);
    } finally {
      transport.fail = true;
    }
  });
});

describe('a shared session stream another hold still holds', () => {
  let release!: () => void;

  beforeEach(() => {
    transport.fail = false;
    transport.published.length = 0;
    transport.gate = new Promise<void>((r) => (release = r));
  });

  afterEach(() => {
    transport.fail = true;
    transport.gate = undefined;
  });

  it('publishes what an ending hold wrote before announcing its end', async () => {
    const streams = providerStreams('shared');
    const sent: string[] = [];
    const session = {
      ...holder([]),
      send: async (type: string) => {
        sent.push(`${type}@${transport.published.length}`);
        return true;
      },
    };
    const a = await streams.open(session, 'x1', { declaredStream: 'report' });
    await streams.open(session, 'x2', { declaredStream: 'report' });

    a.write({ i: 1 });
    const ending = a.end();
    await new Promise((r) => setTimeout(r, 50));
    expect(sent).toEqual([]);
    release();
    await ending;

    expect(JSON.stringify(transport.published)).toContain('"i":1');
    expect(sent).toEqual([`stream_ended@${transport.published.length}`]);
  });

  it('leaves the end to a hold its exchange acquired while the flush was publishing', async () => {
    const streams = providerStreams('shared');
    const sent: [string, Record<string, unknown>][] = [];
    const session = holder(sent);
    const first = await streams.open(session, 'x1', { declaredStream: 'report' });

    first.write({ i: 1 });
    const ending = first.end();
    const replacement = await streams.open(session, 'x1', { declaredStream: 'report' });
    release();
    await ending;
    expect(sent).toEqual([]);

    replacement.write({ i: 2 });
    await replacement.end();
    expect(JSON.stringify(transport.published)).toContain('"i":2');
    expect(sent).toEqual([['stream_ended', { exchangeId: 'x1', streamId: first.streamId }]]);
  });
});
