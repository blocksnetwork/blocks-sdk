// The provider session runtime at the instance-channel boundary: PubNub is faked.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type PubNub from 'pubnub';
import { DEFAULTS } from '../src/defaults.js';
import { CURRENT_PROTOCOL_VERSION } from '../src/runtime/protocol-version.js';
import {
  InstanceSessions,
  SESSION_CONNECT_TIMEOUT_MS,
} from '../src/runtime/sessions/instance-sessions.js';
import {
  MAX_PENDING_EXCHANGES,
  MAX_SETTLED_EXCHANGE_IDS,
  SESSION_OPEN_TIMEOUT_MS,
} from '../src/runtime/sessions/provider-session.js';
import type { SessionProviderOptions } from '../src/runtime/sessions/provider-types.js';
import {
  BACKEND_UUID,
  CONSUMER_UUID,
  INSTANCE_ID,
  type FakeRouteClient,
  fakeRouteClient,
  fromConsumer,
  sessionChannel,
  sessionNew,
  textParts,
} from './helpers/session-provider-fakes.js';

const SESSION = 's1';
const CHANNEL = sessionChannel(SESSION);

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

type Handlers = SessionProviderOptions & Required<Pick<SessionProviderOptions, 'onExchange'>>;

const runtimes: InstanceSessions[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.stop();
  vi.useRealTimers();
});

/** One shared fake client: it delivers by channel, so a test reads every session's publishes in one place. */
async function startRuntime(
  handlers: Handlers,
  opts: { maxSessions?: number; onSessionCountChange?: (count: number) => void } = {},
) {
  const shared = fakeRouteClient(INSTANCE_ID);
  const created: string[] = [];
  const runtime = new InstanceSessions({
    maxSessions: opts.maxSessions ?? 4,
    handlers,
    createClient: () => {
      created.push(shared.userId);
      return shared as unknown as PubNub;
    },
  });
  const onCount = opts.onSessionCountChange;
  if (onCount) runtime.onSessionCountChange(() => onCount(runtime.openSessionCount));
  runtimes.push(runtime);
  const client = () => shared;
  const offer = (sessionId: string, fields: Record<string, unknown> = {}) =>
    runtime.receive({ ...sessionNew(sessionId), ...fields });
  const open = (exchange?: { exchangeId: string; requestParts: unknown[] }) => {
    offer(SESSION);
    if (exchange) client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'exchange', exchange));
  };
  return { runtime, client, created, offer, open };
}

const exchangeMsg = (seq: number, exchangeId: string, text = exchangeId) =>
  fromConsumer(SESSION, seq, 'exchange', { exchangeId, requestParts: textParts(text) });

const outcomes = (client: FakeRouteClient) =>
  client.ofType('exchange_outcome').map((m) => [m.exchangeId, m.state, m.error]);

const failures = (client: FakeRouteClient) =>
  client.ofType('session_end').filter((m) => m.state === 'failed');

const closes = (client: FakeRouteClient) =>
  client.ofType('session_end').filter((m) => m.state === 'closed');

/** The backend's `session_end` carries no `seq`. */
const backendEnd = (state: string, reason: string, sessionId = SESSION) => ({
  type: 'session_end',
  sessionId,
  state,
  reason,
  ts: 0,
});

const failing = (client: FakeRouteClient, type: string, times: number) => {
  let left = times;
  const publish = client.publish.getMockImplementation()!;
  client.publish.mockImplementation(async (params) => {
    if (params.message.type === type && left-- > 0) throw new Error('publish 503');
    return publish(params);
  });
};

describe('session provider runtime', () => {
  it('opens, answers the inline exchange after session_ready, and keeps context across turns', async () => {
    const turns = new Map<string, number>();
    const { client, open } = await startRuntime({
      onSessionOpen: (ctx) => {
        turns.set(ctx.sessionId, 0);
      },
      onExchange: (ctx, exchange) => {
        const turn = (turns.get(ctx.sessionId) ?? 0) + 1;
        turns.set(ctx.sessionId, turn);
        const text = exchange.requestParts.map((p) => p.text).join('');
        return { artifacts: [{ data: `turn ${turn}: ${text}`, mimeType: 'text/plain' }] };
      },
    });

    open({ exchangeId: 'ex1', requestParts: textParts('hi') });
    await vi.waitFor(() => expect(client().ofType('exchange_outcome')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2', 'again'));
    await vi.waitFor(() => expect(client().ofType('exchange_outcome')).toHaveLength(2));

    const sent = client().published;
    expect(sent.map((p) => [p.message.type, p.message.seq])).toEqual([
      ['session_ready', 1],
      ['exchange_artifact', 2],
      ['exchange_outcome', 3],
      ['exchange_artifact', 4],
      ['exchange_outcome', 5],
    ]);
    for (const p of sent) {
      expect(p).toMatchObject({
        channel: CHANNEL,
        storeInHistory: true,
        meta: { sessionId: SESSION, protocolVersion: CURRENT_PROTOCOL_VERSION },
        message: { sessionId: SESSION, protocolVersion: CURRENT_PROTOCOL_VERSION },
      });
      expect(typeof p.message.ts).toBe('number');
    }
    const texts = client()
      .ofType('exchange_artifact')
      .map((m) => {
        const ref = m.artifactRef as { kind: string; data: string };
        expect(ref.kind).toBe('inline');
        return Buffer.from(ref.data, 'base64').toString('utf8');
      });
    expect(texts).toEqual(['turn 1: hi', 'turn 2: again']);
    expect(outcomes(client())).toEqual([
      ['ex1', 'completed', undefined],
      ['ex2', 'completed', undefined],
    ]);
  });

  it('serves a session whose offer has no org', async () => {
    let orgId: string | null | undefined;
    const { client, offer } = await startRuntime({
      onSessionOpen: (ctx) => {
        orgId = ctx.orgId;
      },
      onExchange: () => ({}),
    });
    offer(SESSION, { orgId: null });
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    expect(orgId).toBeNull();
  });

  it('runs exchanges one at a time: the next handler starts after the previous outcome', async () => {
    const first = deferred();
    const started: string[] = [];
    const { client, open } = await startRuntime({
      onExchange: async (_ctx, exchange) => {
        started.push(exchange.exchangeId);
        if (exchange.exchangeId === 'ex1') await first.promise;
        return {};
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(started).toEqual(['ex1']));
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    await new Promise((r) => setTimeout(r, 0));
    expect(started).toEqual(['ex1']);

    first.resolve();
    await vi.waitFor(() => expect(outcomes(client())).toHaveLength(2));
    expect(started).toEqual(['ex1', 'ex2']);
  });

  it('publishes failed/handler_error when the handler throws', async () => {
    const { client, open } = await startRuntime({
      onExchange: () => {
        throw new Error('boom');
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]));
  });

  it('answers an exchange beyond the pending bound with session_backpressure, without the handler', async () => {
    const hold = deferred();
    const handled: string[] = [];
    const { client, open } = await startRuntime({
      onExchange: async (_ctx, exchange) => {
        handled.push(exchange.exchangeId);
        await hold.promise;
        return {};
      },
    });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    for (let i = 1; i <= MAX_PENDING_EXCHANGES + 1; i++) {
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i + 1, `ex${i}`));
    }
    const overflow = `ex${MAX_PENDING_EXCHANGES + 1}`;
    await vi.waitFor(() =>
      expect(outcomes(client())).toEqual([[overflow, 'failed', 'session_backpressure']]),
    );
    hold.resolve();
    await vi.waitFor(() => expect(outcomes(client())).toHaveLength(MAX_PENDING_EXCHANGES + 1));
    expect(handled).not.toContain(overflow);
  });

  it('fails the session once backpressure refusals outrun their publishes', async () => {
    const outcomeGate = deferred();
    const { client, open } = await startRuntime({ onExchange: () => new Promise(() => {}) });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    const publish = client().publish.getMockImplementation()!;
    client().publish.mockImplementation(async (params) => {
      if (params.message.type === 'exchange_outcome') await outcomeGate.promise;
      return publish(params);
    });
    const flood = MAX_PENDING_EXCHANGES * 2 + 50;
    for (let i = 1; i <= flood; i++) {
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i + 1, `ex${i}`));
    }
    outcomeGate.resolve();

    await vi.waitFor(() =>
      expect(failures(client())).toEqual([
        expect.objectContaining({ reason: 'provider_error' }),
      ]),
    );
    const states = outcomes(client()).map(([, state, error]) => `${state}:${error ?? ''}`);
    expect(states.filter((s) => s === 'failed:session_backpressure')).toHaveLength(
      MAX_PENDING_EXCHANGES,
    );
    expect(states.filter((s) => s === 'canceled:')).toHaveLength(MAX_PENDING_EXCHANGES);
    expect(states).toHaveLength(MAX_PENDING_EXCHANGES * 2);
  });

  describe('an exchange re-sent with a new seq', () => {
    it('does not run again while it is running', async () => {
      const hold = deferred();
      const handled: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: async (_ctx, exchange) => {
          handled.push(exchange.exchangeId);
          await hold.promise;
          return {};
        },
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(handled).toEqual(['ex1']));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex1'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(3, 'ex2'));
      hold.resolve();

      await vi.waitFor(() => expect(handled).toEqual(['ex1', 'ex2']));
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(2));
      expect(outcomes(client()).map(([id]) => id)).toEqual(['ex1', 'ex2']);
    });

    it('does not run again while it is queued', async () => {
      const hold = deferred();
      const handled: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: async (_ctx, exchange) => {
          handled.push(exchange.exchangeId);
          if (exchange.exchangeId === 'ex1') await hold.promise;
          return {};
        },
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(handled).toEqual(['ex1']));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(3, 'ex2'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(4, 'ex3'));
      hold.resolve();

      await vi.waitFor(() => expect(handled).toEqual(['ex1', 'ex2', 'ex3']));
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(3));
      expect(outcomes(client()).map(([id]) => id)).toEqual(['ex1', 'ex2', 'ex3']);
    });

    it('runs nothing and publishes nothing once it has settled', async () => {
      const handled: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: (_ctx, exchange) => {
          handled.push(exchange.exchangeId);
          return { artifacts: [{ data: 'done', mimeType: 'text/plain' }] };
        },
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      const published = client().published.length;
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex1'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(3, 'ex2'));

      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(2));
      expect(handled).toEqual(['ex1', 'ex2']);
      expect(client().published.slice(published).map((p) => p.message.exchangeId)).toEqual([
        'ex2',
        'ex2',
      ]);
    });

    it('draws one refusal when it is re-sent while that refusal is publishing', async () => {
      const outcomeGate = deferred();
      const { client, open } = await startRuntime({ onExchange: () => new Promise(() => {}) });
      open();
      await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
      for (let i = 1; i <= MAX_PENDING_EXCHANGES; i++) {
        client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i + 1, `ex${i}`));
      }
      const publish = client().publish.getMockImplementation()!;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_outcome') await outcomeGate.promise;
        return publish(params);
      });
      const overflow = MAX_PENDING_EXCHANGES + 2;
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(overflow, 'extra'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(overflow + 1, 'extra'));
      outcomeGate.resolve();

      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      await new Promise((r) => setTimeout(r, 0));
      expect(outcomes(client())).toEqual([['extra', 'failed', 'session_backpressure']]);
    });

    it('remembers a bounded number of settled exchanges, forgetting the oldest', async () => {
      const handled: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: (_ctx, exchange) => {
          handled.push(exchange.exchangeId);
          return {};
        },
      });
      open();
      await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
      expect(MAX_SETTLED_EXCHANGE_IDS).toBeGreaterThanOrEqual(256);
      const total = MAX_SETTLED_EXCHANGE_IDS + 1;
      for (let i = 1; i <= total; i++) {
        client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i + 1, `ex${i}`));
        await vi.waitFor(() => expect(outcomes(client())).toHaveLength(i), { interval: 1 });
      }
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(total + 2, 'ex2'));
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(total + 3, 'ex1'));

      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(total + 1));
      expect(handled.slice(total)).toEqual(['ex1']);
    });
  });

  it('settles a cooperatively canceled exchange as canceled', async () => {
    const { client, open } = await startRuntime({
      onExchange: (_ctx, exchange) =>
        new Promise((resolve) => {
          exchange.cancelSignal.addEventListener('abort', () => resolve({}));
        }),
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(
      CHANNEL,
      CONSUMER_UUID,
      fromConsumer(SESSION, 2, 'exchange_cancel', { exchangeId: 'ex1' }),
    );
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]));
  });

  it('on session_close cancels the in-flight exchange, runs onSessionClose, publishes session_end, and stays closed', async () => {
    const order: string[] = [];
    const { client, open, offer } = await startRuntime({
      onExchange: () => new Promise(() => {}),
      onSessionClose: (_ctx, reason) => {
        order.push(`onSessionClose:${reason}`);
      },
    });
    client().publish.mockImplementation(async (params) => {
      order.push(`${params.message.type}`);
      client().published.push(params);
      return { timetoken: '1' };
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(order).toContain('session_ready'));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
    await vi.waitFor(() => expect(order).toContain('session_end'));

    expect(order).toEqual([
      'session_ready',
      'exchange_outcome',
      'onSessionClose:consumer_closed',
      'session_end',
    ]);
    expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]);
    expect(closes(client())[0]).toMatchObject({ reason: 'consumer_closed' });

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(3, 'ex2'));
    offer(SESSION);
    await new Promise((r) => setTimeout(r, 0));
    expect(client().published).toHaveLength(3);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('no');
      },
    ],
    [
      'rejects',
      async () => {
        throw new Error('no');
      },
    ],
  ])('fails the session with provider_error when onSessionOpen %s', async (_how, onSessionOpen) => {
    const onExchange = vi.fn(() => ({}));
    const onSessionClose = vi.fn();
    const { client, open } = await startRuntime({
      onSessionOpen,
      onExchange,
      onSessionClose,
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
    expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
    expect(client().ofType('session_ready')).toEqual([]);
    // The inline exchange never started, so the consumer settles it failed/provider_error.
    expect(outcomes(client())).toEqual([]);
    expect(onExchange).not.toHaveBeenCalled();
    expect(onSessionClose).not.toHaveBeenCalled();
  });

  it('fails a session beyond maxSessions with provider_at_capacity', async () => {
    const { client, offer } = await startRuntime({ onExchange: () => ({}) }, { maxSessions: 1 });
    for (const id of ['s1', 's2']) offer(id);
    await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
    expect(failures(client())[0]).toMatchObject({
      sessionId: 's2',
      reason: 'provider_at_capacity',
    });
    expect(client().ofType('session_ready').map((m) => m.sessionId)).toEqual(['s1']);
  });

  it('on a backend notice ends the session locally and publishes nothing', async () => {
    const onSessionClose = vi.fn();
    const { client, open } = await startRuntime({
      onExchange: () => new Promise(() => {}),
      onSessionClose,
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, BACKEND_UUID, backendEnd('closed', 'idle_timeout'));
    await vi.waitFor(() => expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'idle_timeout'));
    expect(client().published.map((p) => p.message.type)).toEqual(['session_ready']);
  });

  it('frees a closing session’s place before its slow onSessionClose returns', async () => {
    const slowClose = deferred();
    const { client, offer } = await startRuntime(
      { onExchange: () => ({}), onSessionClose: () => slowClose.promise },
      { maxSessions: 1 },
    );
    offer('s1');
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 2, 'session_close'));

    offer('s2');

    await vi.waitFor(() =>
      expect(client().ofType('session_ready').map((m) => m.sessionId)).toEqual(['s1', 's2']),
    );
    expect(failures(client())).toEqual([]);
    slowClose.resolve();
  });

  it('still lets a backend notice end a closing session, which then publishes nothing further', async () => {
    const slowClose = deferred();
    const { client, open } = await startRuntime({
      onExchange: () => ({}),
      onSessionClose: () => slowClose.promise,
    });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));

    client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));
    slowClose.resolve();
    await new Promise((r) => setTimeout(r, 20));

    expect(closes(client())).toEqual([]);
  });

  it('drops a publish queued behind a slow one once a backend notice ends the session', async () => {
    const firstArtifact = deferred<{ timetoken: string }>();
    const { client, open } = await startRuntime({
      onExchange: async (_ctx, exchange) => {
        void exchange.publishArtifact('one', { mimeType: 'text/plain' }).catch(() => {});
        void exchange.publishArtifact('two', { mimeType: 'text/plain' }).catch(() => {});
        return new Promise(() => {});
      },
    });
    let held = false;
    const delivered = client().publish.getMockImplementation() as (p: never) => Promise<unknown>;
    client().publish.mockImplementation(async (params) => {
      if (params.message.type === 'exchange_artifact' && !held) {
        held = true;
        client().published.push(params);
        return firstArtifact.promise;
      }
      return delivered(params as never) as Promise<{ timetoken: string }>;
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(client().ofType('exchange_artifact')).toHaveLength(1));

    client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));
    firstArtifact.resolve({ timetoken: '1' });
    await new Promise((r) => setTimeout(r, 20));

    expect(client().ofType('exchange_artifact')).toHaveLength(1);
  });

  it('fails the exchange for an artifact over the inline limit, publishing no artifact', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    const { client, open } = await startRuntime({
      onExchange: () => ({ artifacts: [{ data: big, mimeType: 'application/octet-stream' }] }),
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]));
    expect(client().ofType('exchange_artifact')).toEqual([]);
  });

  it('defaults a mid-exchange artifact mimeType when the option is passed as undefined', async () => {
    const { client, open } = await startRuntime({
      onExchange: async (_ctx, exchange) => {
        await exchange.publishArtifact('x', { mimeType: undefined });
        return {};
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
    expect(client().ofType('exchange_artifact')[0].artifactRef).toMatchObject({
      mimeType: 'application/octet-stream',
    });
  });

  describe('when a publish fails', () => {
    const reply = () => ({ artifacts: [{ data: 'hi', mimeType: 'text/plain' }] });

    it('retries once and still delivers', async () => {
      const { client, open } = await startRuntime({ onExchange: reply });
      failing(client(), 'exchange_artifact', 1);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
      expect(client().ofType('exchange_artifact')).toHaveLength(1);
    });

    it('fails the exchange when its artifact cannot be published', async () => {
      const { client, open } = await startRuntime({ onExchange: reply });
      failing(client(), 'exchange_artifact', 2);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]));
    });

    it('fails the session when an exchange outcome cannot be published', async () => {
      const { client, open } = await startRuntime({ onExchange: () => ({}) });
      failing(client(), 'exchange_outcome', 2);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
    });

    it('fails the session when session_ready cannot be published', async () => {
      const onExchange = vi.fn(reply);
      const { client, open } = await startRuntime({ onExchange });
      failing(client(), 'session_ready', 2);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
      expect(onExchange).not.toHaveBeenCalled();
    });
  });

  it('defers a close that arrives during onSessionOpen until it returns', async () => {
    const opening = deferred();
    const order: string[] = [];
    const { client, open } = await startRuntime({
      onSessionOpen: () => opening.promise,
      onExchange: () => ({}),
      onSessionClose: (_ctx, reason) => {
        order.push(`onSessionClose:${reason}`);
      },
    });
    client().publish.mockImplementation(async (params) => {
      order.push(`${params.message.type}`);
      client().published.push(params);
      return { timetoken: '1' };
    });
    open();
    // The session opens once its channel is subscribed, a microtask after the offer.
    await new Promise((r) => setTimeout(r, 0));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);

    opening.resolve();
    await vi.waitFor(() => expect(order).toContain('session_end'));
    expect(order).toEqual(['onSessionClose:consumer_closed', 'session_end']);
  });

  it('fails a session whose onSessionOpen never returns, freeing its seat, and runs onSessionClose only if it returns', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opening = deferred();
    const onSessionClose = vi.fn();
    const { client, offer } = await startRuntime(
      {
        onSessionOpen: (ctx) => (ctx.sessionId === 's1' ? opening.promise : undefined),
        onExchange: () => ({}),
        onSessionClose,
      },
      { maxSessions: 1 },
    );
    offer('s1');
    await vi.advanceTimersByTimeAsync(0);
    client().deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 2, 'session_close'));

    await vi.advanceTimersByTimeAsync(SESSION_OPEN_TIMEOUT_MS);
    expect(failures(client())).toEqual([
      expect.objectContaining({ sessionId: 's1', reason: 'provider_error' }),
    ]);
    expect(onSessionClose).not.toHaveBeenCalled();
    offer('s2');
    await vi.waitFor(() =>
      expect(client().ofType('session_ready').map((m) => m.sessionId)).toEqual(['s2']),
    );

    opening.resolve();
    await vi.waitFor(() =>
      expect(onSessionClose).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 's1' }),
        'provider_error',
      ),
    );
    expect(closes(client())).toEqual([]);
  });

  it('still runs onSessionClose when a backend notice ends a session whose close was deferred', async () => {
    const opening = deferred();
    const onSessionClose = vi.fn();
    const onSessionOpen = vi.fn(() => opening.promise);
    const { client, open } = await startRuntime({
      onSessionOpen,
      onExchange: () => ({}),
      onSessionClose,
    });
    open();
    await vi.waitFor(() => expect(onSessionOpen).toHaveBeenCalled());
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
    client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));

    opening.resolve();

    await vi.waitFor(() => expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'route_lost'));
    expect(onSessionClose).toHaveBeenCalledTimes(1);
    expect(closes(client())).toEqual([]);
  });

  it('settles canceled when the cancel arrives while an artifact is publishing', async () => {
    const release = deferred();
    const { client, open } = await startRuntime({
      onExchange: () => ({
        artifacts: [
          { data: 'one', mimeType: 'text/plain' },
          { data: 'two', mimeType: 'text/plain' },
        ],
      }),
    });
    const publish = client().publish.getMockImplementation()!;
    client().publish.mockImplementation(async (params) => {
      if (params.message.type === 'exchange_artifact') await release.promise;
      return publish(params);
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(client().publish).toHaveBeenCalledTimes(2));
    client().deliver(
      CHANNEL,
      CONSUMER_UUID,
      fromConsumer(SESSION, 2, 'exchange_cancel', { exchangeId: 'ex1' }),
    );
    release.resolve();

    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]));
    expect(client().ofType('exchange_artifact')).toHaveLength(1);
  });

  describe('when an exchange outcome is not delivered', () => {
    const holdThenFailOutcomes = (client: FakeRouteClient) => {
      const release = deferred();
      const publish = client.publish.getMockImplementation()!;
      client.publish.mockImplementation(async (params) => {
        if (params.message.type !== 'exchange_outcome') return publish(params);
        await release.promise;
        throw new Error('publish 503');
      });
      return release;
    };
    const outcomeAttempts = (client: FakeRouteClient) =>
      client.publish.mock.calls.filter(([p]) => p.message.type === 'exchange_outcome').length;

    it('fails a close that arrives while the outcome is publishing', async () => {
      const { client, open } = await startRuntime({ onExchange: () => ({}) });
      const release = holdThenFailOutcomes(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomeAttempts(client())).toBe(1));
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      release.resolve();

      await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
      expect(closes(client())).toEqual([]);
    });

    it('fails a close whose canceled outcome cannot be published', async () => {
      const { client, open } = await startRuntime({ onExchange: () => new Promise(() => {}) });
      failing(client(), 'exchange_outcome', 2);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));

      await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
      expect(closes(client())).toEqual([]);
    });

    it('does not retry the publish once a backend notice ends the session', async () => {
      const reasons: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: () => ({}),
        onSessionClose: (_ctx, reason) => {
          reasons.push(reason);
        },
      });
      const release = holdThenFailOutcomes(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomeAttempts(client())).toBe(1));
      client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));
      await vi.waitFor(() => expect(reasons).toEqual(['route_lost']));
      release.resolve();
      await new Promise((r) => setTimeout(r, 20));

      expect(outcomeAttempts(client())).toBe(1);
    });
  });
});

describe('instance sessions', () => {
  it('runs each session on its own client, as the instance id, with that session’s token, on its channel only', async () => {
    const clients: FakeRouteClient[] = [];
    const runtime = new InstanceSessions({
      maxSessions: 4,
      handlers: { onExchange: () => ({}) },
      createClient: () => {
        const client = fakeRouteClient(INSTANCE_ID);
        clients.push(client);
        return client as unknown as PubNub;
      },
    });
    runtimes.push(runtime);
    runtime.receive(sessionNew('s1'));
    runtime.receive(sessionNew('s2'));
    await vi.waitFor(() => expect(clients.map((c) => c.ofType('session_ready').length)).toEqual([1, 1]));

    expect(clients.map((c) => c.userId)).toEqual([INSTANCE_ID, INSTANCE_ID]);
    expect(clients.map((c) => c.setToken.mock.calls)).toEqual([[['token-s1']], [['token-s2']]]);
    expect(clients.map((c) => c.subscribe.mock.calls)).toEqual([
      [[{ channels: ['sess.s1'] }]],
      [[{ channels: ['sess.s2'] }]],
    ]);
    expect(clients[0].published.every((p) => p.channel === 'sess.s1')).toBe(true);
  });

  it('releases a session’s client once the session ends', async () => {
    const { client, open } = await startRuntime({ onExchange: () => ({}) });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));
    await vi.waitFor(() => expect(client().destroy).toHaveBeenCalledTimes(1));
    expect(client().unsubscribeAll).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no channel', { channel: undefined }],
    ['no token', { pamToken: '' }],
    ['no creator', { creatorId: undefined }],
    ['a zero TTL', { ttlMinutes: 0 }],
    ['another type', { type: 'SessionManifest' }],
    ['an org id that is not a string or null', { orgId: 7 }],
  ])('ignores an offer with %s', async (_what, fields) => {
    const { client, created, offer } = await startRuntime({ onExchange: () => ({}) });
    offer(SESSION, fields);
    await new Promise((r) => setTimeout(r, 0));
    expect(created).toEqual([]);
    expect(client().published).toEqual([]);
  });



  it('opens a session once however often it is offered, and not again after it ends', async () => {
    const onSessionOpen = vi.fn();
    const { client, offer } = await startRuntime({ onSessionOpen, onExchange: () => ({}) });
    offer(SESSION);
    offer(SESSION);
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));
    await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
    offer(SESSION);
    await new Promise((r) => setTimeout(r, 0));
    expect(onSessionOpen).toHaveBeenCalledTimes(1);
    expect(client().ofType('session_ready')).toHaveLength(1);
  });

  it('acts only on the creator’s exchanges and close, and on no one’s ending but the backend’s', async () => {
    const onExchange = vi.fn(() => ({}));
    const { client, open } = await startRuntime({ onExchange });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, 'uuid-intruder', exchangeMsg(1, 'ex1'));
    client().deliver(CHANNEL, 'uuid-intruder', fromConsumer(SESSION, 2, 'session_close'));
    client().deliver(CHANNEL, CONSUMER_UUID, backendEnd('failed', 'route_lost'));
    client().deliver(CHANNEL, 'uuid-intruder', backendEnd('failed', 'route_lost'));
    await new Promise((r) => setTimeout(r, 0));
    expect(onExchange).not.toHaveBeenCalled();

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex2'));
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex2', 'completed', undefined]]));
    expect(client().ofType('session_end')).toEqual([]);
  });

  it('ends with the last turn’s outcome as the session’s result', async () => {
    const { client, open } = await startRuntime({ onExchange: () => new Promise(() => {}) });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
    await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
    expect(closes(client())[0]).toMatchObject({
      type: 'session_end',
      sessionId: SESSION,
      state: 'closed',
      reason: 'consumer_closed',
      result: 'canceled',
    });
  });

  it('ends without a result when no turn ran', async () => {
    const { client, open } = await startRuntime({ onExchange: () => ({}) });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));
    await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
    expect(closes(client())[0]).not.toHaveProperty('result');
  });

  it('fails a session whose channel does not subscribe in time, without opening it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const onSessionOpen = vi.fn();
    const client = fakeRouteClient(INSTANCE_ID, { autoConnect: false });
    const runtime = new InstanceSessions({
      maxSessions: 1,
      handlers: { onSessionOpen, onExchange: () => ({}) },
      createClient: () => client as unknown as PubNub,
    });
    runtimes.push(runtime);
    runtime.receive(sessionNew(SESSION));
    await vi.advanceTimersByTimeAsync(SESSION_CONNECT_TIMEOUT_MS);
    expect(failures(client)).toEqual([expect.objectContaining({ reason: 'provider_error' })]);
    expect(onSessionOpen).not.toHaveBeenCalled();
    expect(runtime.openSessionCount).toBe(0);
  });

  it('reports the open session count as sessions open and end', async () => {
    const counts: number[] = [];
    const { client, offer } = await startRuntime(
      { onExchange: () => ({}) },
      { onSessionCountChange: (count) => counts.push(count) },
    );
    offer('s1');
    offer('s2');
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(2));
    client().deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 1, 'session_close'));
    await vi.waitFor(() => expect(counts).toEqual([1, 2, 1]));
  });

  it('closes every session provider_closed on a graceful stop, resolving once all have ended', async () => {
    const reasons: string[] = [];
    const { runtime, client, offer } = await startRuntime({
      onExchange: () => ({}),
      onSessionClose: (_ctx, reason) => {
        reasons.push(reason);
      },
    });
    offer('s1');
    offer('s2');
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(2));
    await runtime.closeSessions();
    expect(closes(client()).map((m) => [m.sessionId, m.reason])).toEqual([
      ['s1', 'provider_closed'],
      ['s2', 'provider_closed'],
    ]);
    expect(reasons).toEqual(['provider_closed', 'provider_closed']);
    expect(runtime.openSessionCount).toBe(0);
  });

  it('on a hard stop ends its sessions locally, publishing nothing, and takes no new ones', async () => {
    const reasons: string[] = [];
    const { runtime, client, created, open, offer } = await startRuntime({
      onExchange: () => ({}),
      onSessionClose: (_ctx, reason) => {
        reasons.push(reason);
      },
    });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    runtime.stop();
    await vi.waitFor(() => expect(reasons).toEqual(['route_lost']));
    offer('s2');
    expect(client().ofType('session_end')).toEqual([]);
    expect(created).toHaveLength(1);
  });

  it('reports an instance_ended from the backend', async () => {
    const onInstanceEnded = vi.fn();
    const runtime = new InstanceSessions({
      maxSessions: 1,
      handlers: { onExchange: () => ({}) },
      createClient: () => fakeRouteClient(INSTANCE_ID) as unknown as PubNub,
      onInstanceEnded,
    });
    runtimes.push(runtime);
    runtime.receive({ type: 'instance_ended' });
    expect(onInstanceEnded).toHaveBeenCalledTimes(1);
  });

  it('retries a session_end that cannot be published, then ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, open } = await startRuntime({ onExchange: () => ({}) });
    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(client().ofType('session_ready')).toHaveLength(1);
    // Two publish attempts per round: the first two rounds fail.
    failing(client(), 'session_end', 4);
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));

    await vi.advanceTimersByTimeAsync(5_000);

    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'consumer_closed' })]);
    expect(client().destroy).toHaveBeenCalled();
  });

  describe.each([
    ['the instance stops', (r: InstanceSessions) => r.stop()],
    [
      'the backend ends the session',
      (_r: InstanceSessions, c: FakeRouteClient) => c.deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost')),
    ],
    ['its token is refused', (_r: InstanceSessions, c: FakeRouteClient) => c.status('PNAccessDeniedCategory')],
  ] as const)('when %s while a session_end waits to be retried', (_name, end) => {
    it('cancels the wait, leaving no timer behind', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { runtime, client, open } = await startRuntime({ onExchange: () => ({}) });
      open();
      await vi.advanceTimersByTimeAsync(0);
      failing(client(), 'session_end', Number.POSITIVE_INFINITY);
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      end(runtime, client());
      await vi.advanceTimersByTimeAsync(0);

      expect(vi.getTimerCount()).toBe(0);
      expect(client().destroy).toHaveBeenCalled();
    });
  });

  it('honours a close the creator published before the session’s channel was subscribed', async () => {
    const onSessionOpen = vi.fn();
    const { client, offer } = await startRuntime({ onSessionOpen, onExchange: () => ({}) });
    client().history[CHANNEL] = [
      { uuid: CONSUMER_UUID, message: fromConsumer(SESSION, 1, 'session_close'), timetoken: '1' },
    ];

    offer(SESSION);

    await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
    expect(closes(client())[0]).toMatchObject({ reason: 'consumer_closed' });
    expect(onSessionOpen).not.toHaveBeenCalled();
    expect(client().ofType('session_ready')).toEqual([]);
  });

  it('ends a session locally when its token is refused, releasing its client', async () => {
    const reasons: string[] = [];
    const { client, open } = await startRuntime({
      onExchange: () => ({}),
      onSessionClose: (_ctx, reason) => {
        reasons.push(reason);
      },
    });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));

    client().status('PNAccessDeniedCategory');

    await vi.waitFor(() => expect(reasons).toEqual(['session_access_revoked']));
    await vi.waitFor(() => expect(client().destroy).toHaveBeenCalled());
  });

  it('refuses an offer that arrives while it drains', async () => {
    const onSessionOpen = vi.fn();
    const { runtime, client, offer } = await startRuntime({ onSessionOpen, onExchange: () => ({}) });
    await runtime.closeSessions();

    offer(SESSION);

    await vi.waitFor(() => expect(failures(client())).toHaveLength(1));
    expect(failures(client())[0]).toMatchObject({ reason: 'provider_at_capacity' });
    expect(onSessionOpen).not.toHaveBeenCalled();
  });

  it('keeps an unsent ending and its client through a long outage, and publishes it once it can', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, open } = await startRuntime({ onExchange: () => ({}) });
    open();
    await vi.advanceTimersByTimeAsync(0);
    failing(client(), 'session_end', 40);
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(closes(client())).toEqual([]);
    expect(client().destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'consumer_closed' })]);
    expect(client().destroy).toHaveBeenCalled();
  });

  it('publishes no second ending for a repeated offer while it drains, held or ended', async () => {
    const closing = deferred();
    const { runtime, client, offer } = await startRuntime({
      onExchange: () => ({}),
      onSessionClose: () => closing.promise,
    });
    offer('s1');
    offer('s2');
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(2));
    client().deliver(sessionChannel('s2'), CONSUMER_UUID, fromConsumer('s2', 1, 'session_close'));
    closing.resolve();
    await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
    const draining = runtime.closeSessions();

    offer('s1');
    offer('s2');
    await draining;

    const ends = client().ofType('session_end').map((m) => [m.sessionId, m.state, m.reason]);
    expect(ends).toEqual([
      ['s2', 'closed', 'consumer_closed'],
      ['s1', 'closed', 'provider_closed'],
    ]);
  });

  it('acts on no managed-wire ending from the backend, only on session_end', async () => {
    const { client, open } = await startRuntime({ onExchange: () => ({}) });
    open();
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));

    client().deliver(CHANNEL, BACKEND_UUID, { type: 'session_closed', sessionId: SESSION, seq: 0, reason: 'idle_timeout' });
    client().deliver(CHANNEL, BACKEND_UUID, { type: 'session_failed', sessionId: SESSION, seq: 0, error: 'route_lost' });
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex1'));
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));

    client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));
    await vi.waitFor(() => expect(client().destroy).toHaveBeenCalled());
    expect(client().ofType('session_end')).toEqual([]);
  });
});
