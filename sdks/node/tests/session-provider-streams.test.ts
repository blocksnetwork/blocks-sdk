import { beforeEach, describe, expect, it, vi } from 'vitest';

const clients = vi.hoisted(() => [] as FakeClient[]);

interface FakeClient {
  options: Record<string, unknown>;
  writes: unknown[];
  tokens: string[];
  ended: boolean;
  flushes: number;
  publishFailures: number;
  fail(): void;
}

vi.mock('../src/stream/stream-client.js', () => ({
  StreamClient: class {
    readonly writes: unknown[] = [];
    readonly tokens: string[] = [];
    ended = false;
    private errorCbs: ((err: { fatal: boolean }) => void)[] = [];
    constructor(readonly options: Record<string, unknown>) {
      this.tokens.push(options.token as string);
      clients.push(this as unknown as FakeClient);
    }
    write(data: unknown) {
      this.writes.push(data);
    }
    setToken(token: string) {
      this.tokens.push(token);
    }
    flushes = 0;
    publishFailures = 0;
    async flush() {
      this.flushes++;
    }
    async _end() {
      this.ended = true;
    }
    onError(cb: (err: { fatal: boolean }) => void) {
      this.errorCbs.push(cb);
    }
    fail() {
      for (const cb of this.errorCbs) cb({ fatal: true });
    }
  },
}));

import {
  httpStreamSetupApi,
  ProviderStreams,
  sharedStreamBase,
  type StreamSetupApi,
} from '../src/runtime/sessions/provider-streams.js';
import { SessionError } from '../src/runtime/sessions/session-errors.js';

const INSTANCE = 'AG-quotes_agent-1';
const CARD = {
  quotes: { direction: 'outbound', format: 'events', affinity: 'shared' },
  report: { direction: 'outbound', format: 'bytes' },
};

function harness(options: { endCallDelayMs?: number } = {}) {
  const setUp = vi.fn<StreamSetupApi['setUp']>(async (_sessionId, body) => ({
    streamId: body.streamId,
    channel: `stream.quotes_agent.${body.streamId}`,
    token: `tok-${setUp.mock.calls.length}`,
    ttlMinutes: 43_200,
    direction: 'outbound',
    format: CARD[body.declaredStream as keyof typeof CARD].format as 'bytes' | 'events',
    affinity: body.declaredStream === 'quotes' ? 'shared' : 'dedicated',
  }));
  const end = vi.fn<StreamSetupApi['end']>(async () => {});
  const streams = new ProviderStreams({
    api: { setUp, end },
    instanceId: INSTANCE,
    agentName: 'quotes_agent',
    cardStreams: CARD,
    keys: () => ({ publishKey: 'pub', subscribeKey: 'sub' }),
    subscribeGraceMs: 0,
    endCallDelayMs: options.endCallDelayMs ?? 0,
  });
  const session = (sessionId: string) => {
    const sent: [string, Record<string, unknown>][] = [];
    const state = { ended: false };
    return {
      sent,
      state,
      holder: {
        sessionId,
        get ended() {
          return state.ended;
        },
        send: async (type: string, fields: Record<string, unknown>) => {
          sent.push([type, fields]);
          return true;
        },
      },
    };
  };
  return { streams, setUp, end, session };
}

/** Holds the next setup call until the returned function runs; `refuse` makes it throw then. */
function gateNextSetUp(setUp: ReturnType<typeof harness>['setUp'], refuse = false): () => void {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const real = setUp.getMockImplementation()!;
  setUp.mockImplementationOnce(async (...args) => {
    await gate;
    if (refuse) throw new SessionError('STREAM_SETUP_FAILED');
    return real(...args);
  });
  return open;
}

const byExchange = (a: unknown[], b: unknown[]) => String(a[1]).localeCompare(String(b[1]));

beforeEach(() => {
  clients.length = 0;
});

describe('shared session stream ids', () => {
  const base = (params?: Record<string, string | number>, instance = INSTANCE, sessionId = 's-a') =>
    sharedStreamBase('quotes', params, instance, sessionId);

  it('share one base per instance, declared key and params, whatever the key order', async () => {
    const orclMsft = await base({ symbols: 'ORCL,MSFT', depth: 1 });
    expect(await base({ depth: 1, symbols: 'ORCL,MSFT' })).toBe(orclMsft);
    expect(await base({ symbols: 'GOOG,F', depth: 1 })).not.toBe(orclMsft);
    expect(orclMsft).toMatch(/^quotes-[A-Za-z0-9_-]{16}$/);
  });

  it('never share a base with another instance or another session', async () => {
    expect(await base(undefined, 'AG-quotes_agent-2')).not.toBe(await base(undefined));
    expect(await base(undefined, INSTANCE, 's-b')).not.toBe(await base(undefined));
  });

  it('refuse a declared key too long to carry the hash and producer suffix within 92 bytes', async () => {
    await expect(sharedStreamBase('k'.repeat(66), { a: 1 }, INSTANCE, 's-a')).resolves.toHaveLength(83);
    await expect(sharedStreamBase('k'.repeat(67), { a: 1 }, INSTANCE, 's-a')).rejects.toThrow(/at most 92/);
  });
});

describe('provider session streams', () => {
  it('open ORCL,MSFT and GOOG,F as two streams, never one client writing both', async () => {
    const { streams, setUp, session } = harness();
    const a = await streams.open(session('s-a').holder, 'x1', {
      declaredStream: 'quotes',
      params: { symbols: 'ORCL,MSFT' },
    });
    const b = await streams.open(session('s-b').holder, 'x1', {
      declaredStream: 'quotes',
      params: { symbols: 'GOOG,F' },
    });

    a.write({ px: 1 });
    b.write({ px: 2 });

    expect(a.streamId).not.toBe(b.streamId);
    expect(setUp.mock.calls.map(([, body]) => body.streamId)).toEqual([a.streamId, b.streamId]);
    expect(clients.map((c) => c.writes)).toEqual([[{ px: 1 }], [{ px: 2 }]]);
  });

  it('open two feeds of one declaration with other params in one session as two streams', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const orcl = await streams.open(s.holder, 'x1', { declaredStream: 'quotes', params: { symbols: 'ORCL' } });
    const goog = await streams.open(s.holder, 'x2', { declaredStream: 'quotes', params: { symbols: 'GOOG' } });

    orcl.write({ px: 1 });
    goog.write({ px: 2 });

    expect(goog.streamId).not.toBe(orcl.streamId);
    expect(clients.map((c) => c.writes)).toEqual([[{ px: 1 }], [{ px: 2 }]]);
  });

  it('send no direction or format: the backend takes them from the card', async () => {
    const { streams, setUp, session } = harness();
    await streams.open(session('s-a').holder, 'x1', { declaredStream: 'report' });

    expect(setUp.mock.calls[0].slice(0, 2)).toEqual([
      's-a',
      { instanceId: INSTANCE, exchangeId: 'x1', streamId: expect.any(String), declaredStream: 'report' },
    ]);
    expect(clients[0].options).toMatchObject({ direction: 'outbound', userId: INSTANCE, format: 'bytes' });
  });

  it('share one channel, client and token between the exchanges of one session, never with another session', async () => {
    const { streams, setUp, session } = harness();
    const s = session('s-a');
    const a = await streams.open(s.holder, 'x1', { declaredStream: 'quotes', params: { symbols: 'ORCL' } });
    const b = await streams.open(s.holder, 'x2', { declaredStream: 'quotes', params: { symbols: 'ORCL' } });
    const other = await streams.open(session('s-b').holder, 'x1', {
      declaredStream: 'quotes',
      params: { symbols: 'ORCL' },
    });

    a.write({ px: 1 });
    b.write({ px: 2 });

    expect(b.streamId).toBe(a.streamId);
    expect(other.streamId).not.toBe(a.streamId);
    expect(setUp).toHaveBeenCalledTimes(3);
    expect(clients).toHaveLength(2);
    expect(clients[0].writes).toEqual([{ px: 1 }, { px: 2 }]);
    expect(clients[0].tokens).toEqual(['tok-1']);
  });

  it('keep the producer for an exchange joining while the last hold ends', async () => {
    const { streams, setUp, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const finish = gateNextSetUp(setUp);

    const joining = streams.open(s.holder, 'x2', { declaredStream: 'quotes' });
    await vi.waitFor(() => expect(setUp).toHaveBeenCalledTimes(2));
    await first.end();
    finish();
    const joined = await joining;

    expect(joined.streamId).toBe(first.streamId);
    expect(clients).toHaveLength(1);
    expect(clients[0].ended).toBe(false);
    expect(clients[0].flushes).toBe(1);
  });

  it('tell a joining exchange its stream failed when the producer is lost during the join', async () => {
    const { streams, setUp, session } = harness();
    const s = session('s-a');
    await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const finish = gateNextSetUp(setUp);

    const joining = streams.open(s.holder, 'x2', { declaredStream: 'quotes' });
    await vi.waitFor(() => expect(setUp).toHaveBeenCalledTimes(2));
    clients[0].fail();
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));
    finish();

    await expect(joining).rejects.toMatchObject({ code: 'stream_failed' });
    expect(s.sent.map(([type, f]) => [type, f.exchangeId])).toEqual([
      ['stream_failed', 'x1'],
      ['stream_failed', 'x2'],
    ]);
  });

  it('end the producer when the only join left is refused', async () => {
    const { streams, setUp, end, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const refuse = gateNextSetUp(setUp, true);

    const joining = streams.open(s.holder, 'x2', { declaredStream: 'quotes' });
    await vi.waitFor(() => expect(setUp).toHaveBeenCalledTimes(2));
    await first.end();
    refuse();

    await expect(joining).rejects.toThrow();
    expect(clients[0].ended).toBe(true);
    await vi.waitFor(() => expect(end).toHaveBeenCalledWith('s-a', first.streamId, INSTANCE));
  });

  it('count only an exchange’s own lost publishes against its hold', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const early = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    clients[0].publishFailures = 1;
    const late = await streams.open(s.holder, 'x2', { declaredStream: 'quotes' });

    await late.end();
    await early.end();

    expect(s.sent.map(([type, f]) => [type, f.exchangeId])).toEqual([
      ['stream_ended', 'x2'],
      ['stream_failed', 'x1'],
    ]);
  });

  it('announce concurrent clean endings of a shared stream as ended, not lost', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const a = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const b = await streams.open(s.holder, 'x2', { declaredStream: 'quotes' });

    await Promise.all([a.end(), b.end()]);

    expect(s.sent.map(([type, f]) => [type, f.exchangeId]).sort(byExchange)).toEqual([
      ['stream_ended', 'x1'],
      ['stream_ended', 'x2'],
    ]);
  });

  it('announce once the concurrent endings of two holds of one exchange', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const a = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const b = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });

    await Promise.all([a.end(), b.end()]);

    expect(s.sent).toEqual([['stream_ended', { exchangeId: 'x1', streamId: a.streamId }]]);
  });

  it('announce as lost only the exchange whose own publishes failed, when both end at once', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const a = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    clients[0].publishFailures = 1;
    const b = await streams.open(s.holder, 'x2', { declaredStream: 'quotes' });

    await Promise.all([a.end(), b.end()]);

    expect(s.sent.map(([type, f]) => [type, f.exchangeId]).sort(byExchange)).toEqual([
      ['stream_failed', 'x1'],
      ['stream_ended', 'x2'],
    ]);
  });

  it('announce the end of a shared stream an exchange holds twice on its last hold, not its first', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const second = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });

    await first.end();
    expect(s.sent).toEqual([]);
    second.write({ px: 1 });

    await second.end();
    expect(s.sent).toEqual([['stream_ended', { exchangeId: 'x1', streamId: first.streamId }]]);
    expect(clients[0].writes).toEqual([{ px: 1 }]);
  });

  it('announce as lost a stream an exchange holds twice when its first hold lost publishes', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    clients[0].publishFailures = 1;
    const second = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });

    await first.end();
    await second.end();

    expect(s.sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: first.streamId, reason: 'producer_lost' }],
    ]);
  });

  it('leave the end of a stream an exchange is joining again to that join', async () => {
    const { streams, setUp, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    clients[0].publishFailures = 1;
    const finish = gateNextSetUp(setUp);

    const joining = streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    await vi.waitFor(() => expect(setUp).toHaveBeenCalledTimes(2));
    await first.end();
    expect(s.sent).toEqual([]);
    finish();
    await (await joining).end();

    expect(s.sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: first.streamId, reason: 'producer_lost' }],
    ]);
  });

  it('announce the end a refused join of the exchange owed, and end the producer', async () => {
    const { streams, setUp, end, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const refuse = gateNextSetUp(setUp, true);

    const joining = streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    await vi.waitFor(() => expect(setUp).toHaveBeenCalledTimes(2));
    await first.end();
    refuse();

    await expect(joining).rejects.toThrow();
    expect(s.sent).toEqual([['stream_ended', { exchangeId: 'x1', streamId: first.streamId }]]);
    expect(clients[0].ended).toBe(true);
    await vi.waitFor(() => expect(end).toHaveBeenCalledWith('s-a', first.streamId, INSTANCE));
  });

  it('keep a session’s stream tokens while another of its exchanges still holds the stream', async () => {
    const { streams, end, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    const second = await streams.open(s.holder, 'x2', { declaredStream: 'quotes' });

    await first.end();
    expect(s.sent).toEqual([['stream_ended', { exchangeId: 'x1', streamId: first.streamId }]]);
    expect(end).not.toHaveBeenCalled();

    await second.end();
    await vi.waitFor(() => expect(end).toHaveBeenCalledTimes(1));
    expect(s.sent.at(-1)).toEqual(['stream_ended', { exchangeId: 'x2', streamId: second.streamId }]);
  });

  it('announce a stream whose publishes failed as lost, not ended', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const stream = await streams.open(s.holder, 'x1', { declaredStream: 'report' });
    clients[0].publishFailures = 1;

    await stream.end();

    expect(s.sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: stream.streamId, reason: 'producer_lost' }],
    ]);
  });

  it('revoke a stream’s tokens only once its consumer has had time to fetch and drain', async () => {
    const { streams, end, session } = harness({ endCallDelayMs: 30_000 });
    const s = session('s-a');
    const stream = await streams.open(s.holder, 'x1', { declaredStream: 'report' });
    vi.useFakeTimers();
    try {
      await stream.end();
      expect(s.sent.map(([type]) => type)).toEqual(['stream_ended']);
      expect(end).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(end).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('give a shared stream reopened after its producer ended a new channel', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'quotes' });
    await first.end();

    const again = await streams.open(s.holder, 'x2', { declaredStream: 'quotes' });

    expect(again.streamId).not.toBe(first.streamId);
    expect(again.streamId.startsWith(first.streamId.slice(0, first.streamId.lastIndexOf('-')))).toBe(true);
  });

  it('still end an earlier stream’s tokens when the session opens another stream of the declaration', async () => {
    const { streams, end, session } = harness({ endCallDelayMs: 30_000 });
    const s = session('s-a');
    const first = await streams.open(s.holder, 'x1', { declaredStream: 'report' });
    vi.useFakeTimers();
    try {
      await first.end();
      const second = streams.open(s.holder, 'x2', { declaredStream: 'report' });
      await vi.advanceTimersByTimeAsync(30_000);
      await second;
      expect(end).toHaveBeenCalledWith('s-a', first.streamId, INSTANCE);
    } finally {
      vi.useRealTimers();
    }
  });

  it('end a stream whose setup was aborted, as the backend may have announced it', async () => {
    const { streams, setUp, end, session } = harness();
    setUp.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));

    await expect(
      streams.open(session('s-a').holder, 'x1', { declaredStream: 'report' }),
    ).rejects.toMatchObject({ code: 'stream_setup_failed' });
    expect(end).toHaveBeenCalledOnce();
    expect(clients).toEqual([]);
  });

  it('undo a setup the backend answers after the session ended', async () => {
    const { streams, end, session } = harness();
    const s = session('s-a');
    s.state.ended = true;

    await expect(streams.open(s.holder, 'x1', { declaredStream: 'report' })).rejects.toMatchObject({
      code: 'session_ended',
    });
    expect(clients).toEqual([]);
    expect(end).toHaveBeenCalledOnce();
  });

  it('end a session’s streams with it, announcing nothing: the session’s end covers them', async () => {
    const { streams, end, session } = harness();
    const s = session('s-a');
    await streams.open(s.holder, 'x1', { declaredStream: 'report' });

    await streams.releaseSession('s-a');

    expect(clients[0].ended).toBe(true);
    expect(s.sent).toEqual([]);
    expect(end).not.toHaveBeenCalled();
  });

  it('tell every holder a stream failed when its producer loses it', async () => {
    const { streams, session } = harness();
    const s = session('s-a');
    const stream = await streams.open(s.holder, 'x1', { declaredStream: 'report' });

    clients[0].fail();
    await vi.waitFor(() => expect(s.sent).toHaveLength(1));

    expect(s.sent).toEqual([
      ['stream_failed', { exchangeId: 'x1', streamId: stream.streamId, reason: 'producer_lost' }],
    ]);
    expect(clients[0].ended).toBe(true);
  });

  it('refuse an undeclared stream before calling the backend', async () => {
    const { streams, setUp, session } = harness();
    await expect(
      streams.open(session('s-a').holder, 'x1', { declaredStream: 'nope' }),
    ).rejects.toThrow(/not on the card/);
    await expect(streams.open(session('s-a').holder, 'x1')).rejects.toThrow(/needs declaredStream/);
    expect(setUp).not.toHaveBeenCalled();
  });

  it('keep the backend’s documented refusal code', async () => {
    const auth = {
      authenticatedFetch: async () =>
        new Response(JSON.stringify({ code: 'STREAM_DIRECTION_UNSUPPORTED', error: 'no' }), { status: 409 }),
    };
    const api = httpStreamSetupApi(auth, 'https://api.test');

    const err = await api
      .setUp('s-a', { instanceId: INSTANCE, exchangeId: 'x1', streamId: 'q', declaredStream: 'quotes' })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(SessionError);
    expect(err).toMatchObject({ code: 'STREAM_DIRECTION_UNSUPPORTED' });
  });

  it('give up on a setup the exchange cancels while its auth refresh hangs', async () => {
    const api = httpStreamSetupApi({ authenticatedFetch: () => new Promise<Response>(() => {}) }, 'https://api.test');
    const cancel = new AbortController();
    const setUp = api.setUp(
      's-a',
      { instanceId: INSTANCE, exchangeId: 'x1', streamId: 'q', declaredStream: 'quotes' },
      cancel.signal,
    );

    cancel.abort(new Error('canceled'));

    await expect(setUp).rejects.toThrow('canceled');
  });

  it('hand the exchange’s cancel signal to the setup call', async () => {
    const { streams, setUp, session } = harness();
    const cancel = new AbortController();

    await streams.open(session('s-a').holder, 'x1', { declaredStream: 'report' }, cancel.signal);

    expect(setUp.mock.calls[0][2]).toBe(cancel.signal);
  });
});
