import { beforeEach, describe, expect, it, vi } from 'vitest';

const clients = vi.hoisted(() => [] as FakeReader[]);

interface FakeReader {
  options: Record<string, unknown>;
  ended: boolean;
  tokens: string[];
  push(event: unknown): void;
  /** Its stream_end marker: iteration ends, and the client is still subscribed. */
  finish(): void;
  failFatally(): void;
}

vi.mock('../src/stream/stream-client.js', () => ({
  StreamClient: class {
    ended = false;
    readonly tokens: string[] = [];
    private queue: unknown[] = [];
    private wake?: () => void;
    private done = false;
    private errorCbs: ((err: { fatal: boolean }) => void)[] = [];
    constructor(readonly options: Record<string, unknown>) {
      this.tokens.push(options.token as string);
      clients.push(this as unknown as FakeReader);
    }
    push(event: unknown) {
      // As the real client: nothing arrives once it has ended and unsubscribed.
      if (this.ended) return;
      this.queue.push(event);
      this.wake?.();
    }
    finish() {
      this.done = true;
      this.wake?.();
    }
    failFatally() {
      this.finish();
      for (const cb of this.errorCbs) cb({ fatal: true });
    }
    setToken(token: string) {
      this.tokens.push(token);
    }
    onError(cb: (err: { fatal: boolean }) => void) {
      this.errorCbs.push(cb);
    }
    async end() {
      this.ended = true;
      this.finish();
    }
    async *events() {
      for (;;) {
        if (this.queue.length > 0) yield this.queue.shift();
        else if (this.done) return;
        else await new Promise<void>((r) => (this.wake = r));
      }
    }
  },
}));

import { NativeStreams, type SessionStreamReader } from '../src/runtime/sessions/native-streams.js';
import { SessionError } from '../src/runtime/sessions/session-errors.js';

const STARTED = {
  exchangeId: 'x1',
  streamId: 'quotes-abc',
  format: 'events' as const,
  affinity: 'shared' as const,
};

function harness(fetchToken = vi.fn(async (streamId: string) => ({
  streamId,
  channel: `stream.agent.${streamId}`,
  token: 'tok',
  ttlMinutes: 60,
}))) {
  const streams = new NativeStreams({
    sessionId: 's-1',
    consumerTransportUuid: 'con-1',
    keys: { subscribeKey: 'sub', publishKey: 'pub' },
    fetchToken,
    signal: new AbortController().signal,
  });
  const readers = (exchangeId: string) => {
    const got: SessionStreamReader[] = [];
    streams.onStream(exchangeId, (r) => got.push(r));
    return got;
  };
  return { streams, readers, fetchToken };
}

async function collect(reader: SessionStreamReader): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const e of reader.events()) out.push(e);
  return out;
}

beforeEach(() => {
  clients.length = 0;
});

describe('native session streams on the consumer', () => {
  it('hand each exchange its own reader of a shared stream another exchange already started', async () => {
    const { streams, readers } = harness();
    const first = readers('x1');
    const second = readers('x2');

    streams.started(STARTED);
    streams.started({ ...STARTED, exchangeId: 'x2' });

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
  });

  it('deliver a stream whose end arrives before its first token, rather than ending it empty', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { streams, readers } = harness(
      vi.fn(async (streamId: string) => {
        await gate;
        return { streamId, channel: 'stream.agent.q', token: 'tok', ttlMinutes: 60 };
      }),
    );
    const [reader] = (streams.started(STARTED), readers('x1'));
    streams.ended('x1', 'quotes-abc');

    release();
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    clients[0].push({ i: 1 });

    expect(await collect(reader)).toEqual([{ i: 1 }]);
  });

  it('throw, not end clean, when the stream client loses its access', async () => {
    const { streams, readers } = harness();
    streams.started(STARTED);
    const [reader] = readers('x1');
    const iterated = collect(reader);
    await vi.waitFor(() => expect(clients).toHaveLength(1));

    clients[0].failFatally();

    await expect(iterated).rejects.toMatchObject({ code: 'stream_access_lost' });
  });

  it('throw the reason a stream failed with', async () => {
    const { streams, readers } = harness();
    streams.started(STARTED);
    const [reader] = readers('x1');
    await vi.waitFor(() => expect(clients).toHaveLength(1));

    streams.failed('x1', 'quotes-abc', 'producer_lost');

    await expect(collect(reader)).rejects.toMatchObject({ code: 'producer_lost' });
    expect(clients[0].ended).toBe(true);
  });

  it('stop every reader with the session, and start none after it', async () => {
    const { streams, readers } = harness();
    streams.started(STARTED);
    await vi.waitFor(() => expect(clients).toHaveLength(1));

    streams.sessionEnded();
    streams.started({ ...STARTED, exchangeId: 'x2' });

    await vi.waitFor(() => expect(clients[0].ended).toBe(true));
    expect(readers('x2')).toEqual([]);
  });

  it('still hand a finished stream, and its buffered output, to an onStream() registered late', async () => {
    const { streams, readers } = harness();
    streams.started(STARTED);
    await vi.waitFor(() => expect(clients).toHaveLength(1));
    clients[0].push({ i: 1 });
    streams.ended('x1', 'quotes-abc');
    await vi.waitFor(() => expect(clients[0].ended).toBe(true));

    const [late] = readers('x1');

    expect(late).toBeDefined();
    expect(await collect(late)).toEqual([{ i: 1 }]);
  });

  it('keep every finished reader with unread output for a late onStream(), and release the ones read', async () => {
    const { streams, readers } = harness();
    for (let i = 0; i < 20; i++) {
      streams.started({ ...STARTED, streamId: `s-${i}` });
      await vi.waitFor(() => expect(clients).toHaveLength(i + 1));
      clients[i].push({ i });
      streams.ended('x1', `s-${i}`);
    }
    await vi.waitFor(() => expect(clients.every((c) => c.ended)).toBe(true));

    const late = readers('x1');
    expect(late).toHaveLength(20);
    expect(await collect(late[0])).toEqual([{ i: 0 }]);

    for (const reader of late.slice(1)) await collect(reader);
    expect(readers('x1')).toEqual([]);
  });
  it('retry a token the backend has not recorded yet, then renew it at 80% of its lifetime', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let calls = 0;
      const fetchToken = vi.fn(async (streamId: string) => {
        calls++;
        if (calls === 1) throw new SessionError('STREAM_NOT_FOUND');
        return { streamId, channel: 'stream.agent.q', token: `tok-${calls}`, ttlMinutes: 1 };
      });
      const { streams } = harness(fetchToken);
      streams.started(STARTED);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(clients).toHaveLength(1);
      expect(clients[0].tokens).toEqual(['tok-2']);

      await vi.advanceTimersByTimeAsync(48_000);

      expect(clients[0].tokens).toEqual(['tok-2', 'tok-3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('create no client when stopped while its first token is still being fetched', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { streams, readers } = harness(
      vi.fn(async (streamId: string) => {
        await gate;
        return { streamId, channel: 'stream.agent.q', token: 'tok', ttlMinutes: 60 };
      }),
    );
    streams.started(STARTED);
    const [reader] = readers('x1');

    const stopped = reader.stop();
    release();
    await stopped;

    expect(clients).toEqual([]);
    expect(await collect(reader)).toEqual([]);
  });

  it('fail a stream whose token the backend refuses for good', async () => {
    const { streams, readers } = harness(
      vi.fn(async () => {
        throw new SessionError('SESSION_NOT_FOUND');
      }),
    );
    streams.started(STARTED);
    const [reader] = readers('x1');

    await expect(collect(reader)).rejects.toMatchObject({ code: 'stream_credentials_unavailable' });
    expect(clients).toEqual([]);
  });

  it('apply no renewal that lands after the reader stopped, and ask for no other', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let release!: () => void;
      let calls = 0;
      const fetchToken = vi.fn(async (streamId: string) => {
        calls++;
        if (calls === 2) await new Promise<void>((r) => (release = r));
        return { streamId, channel: 'stream.agent.q', token: `tok-${calls}`, ttlMinutes: 1 };
      });
      const { streams, readers } = harness(fetchToken);
      streams.started(STARTED);
      const [reader] = readers('x1');
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(48_000);
      expect(fetchToken).toHaveBeenCalledTimes(2);

      await reader.stop();
      release();
      await vi.advanceTimersByTimeAsync(120_000);

      expect(clients[0].tokens).toEqual(['tok-1']);
      expect(fetchToken).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('release a reader read while live once it finishes, and keep an unread one beside it', async () => {
    const { streams, readers } = harness();
    streams.started({ ...STARTED, streamId: 'read' });
    streams.started({ ...STARTED, streamId: 'unread' });
    await vi.waitFor(() => expect(clients).toHaveLength(2));
    const [live] = readers('x1');
    const iterated = collect(live);
    clients[0].push({ i: 1 });
    clients[1].push({ i: 2 });

    streams.ended('x1', 'read');
    streams.ended('x1', 'unread');
    expect(await iterated).toEqual([{ i: 1 }]);
    await vi.waitFor(() => expect(clients.every((c) => c.ended)).toBe(true));

    const late = readers('x1');
    expect(late.map((r) => r.streamId)).toEqual(['unread']);
    expect(await collect(late[0])).toEqual([{ i: 2 }]);
  });

  describe('whose stream_ended arrives before the stream channel\'s last batch', () => {
    async function liveReader(affinity: 'dedicated' | 'shared') {
      const { streams, readers } = harness();
      streams.started({ ...STARTED, affinity });
      const [reader] = readers('x1');
      await vi.advanceTimersByTimeAsync(0);
      expect(clients).toHaveLength(1);
      // The reader has long been live, so only stream_ended's arrival can start its wait.
      await vi.advanceTimersByTimeAsync(10_000);
      return { streams, read: collect(reader), client: clients[0] };
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      return () => vi.useRealTimers();
    });

    it('deliver a dedicated stream\'s every event, ending on its marker', async () => {
      const { streams, read, client } = await liveReader('dedicated');
      client.push({ i: 1 });

      streams.ended('x1', 'quotes-abc');
      await vi.advanceTimersByTimeAsync(2_000);
      client.push({ i: 2 });
      client.finish();

      expect(await read).toEqual([{ i: 1 }, { i: 2 }]);
    });

    it('read a dedicated stream whose marker never arrives for 5 s after stream_ended, then stop it', async () => {
      const { streams, read, client } = await liveReader('dedicated');
      client.push({ i: 1 });

      streams.ended('x1', 'quotes-abc');
      await vi.advanceTimersByTimeAsync(4_999);
      client.push({ i: 2 });
      expect(client.ended).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      expect(client.ended).toBe(true);
      expect(await read).toEqual([{ i: 1 }, { i: 2 }]);
    });

    it('keep the shared drain counted from stream_ended\'s arrival, not the reader\'s start', async () => {
      const { streams, read, client } = await liveReader('shared');
      client.push({ i: 1 });

      streams.ended('x1', 'quotes-abc');
      await vi.advanceTimersByTimeAsync(500);
      client.push({ i: 2 });
      await vi.advanceTimersByTimeAsync(250);

      expect(client.ended).toBe(true);
      expect(await read).toEqual([{ i: 1 }, { i: 2 }]);
    });
  });
});
