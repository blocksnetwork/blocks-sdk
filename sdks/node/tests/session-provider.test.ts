// The provider session runtime at the instance-channel boundary: PubNub is faked.
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type PubNub from 'pubnub';
import { DEFAULTS } from '../src/defaults.js';
import { ConnectionRequiredError, unavailableConnectionsClient } from '../src/runtime/connections.js';
import { SessionAuthRequiredError } from '../src/runtime/sessions/session-errors.js';
import { CURRENT_PROTOCOL_VERSION } from '../src/runtime/protocol-version.js';
import { PUBLISH_RETRY_MS } from '../src/runtime/sessions/publish-retry.js';
import {
  InstanceSessions,
  type InstanceSessionsOptions,
  SESSION_CONNECT_TIMEOUT_MS,
} from '../src/runtime/sessions/instance-sessions.js';
import {
  MAX_HELD_CREATOR_MESSAGES,
  MAX_PENDING_EXCHANGES,
  MAX_SETTLED_EXCHANGE_IDS,
  SESSION_OPEN_TIMEOUT_MS,
} from '../src/runtime/sessions/provider-session.js';
import type { ExchangeContext, SessionProviderOptions } from '../src/runtime/sessions/provider-types.js';
import { resolveSessionLimits, type SessionLimits } from '../src/runtime/sessions/session-timers.js';
import type { FileUploadAuth } from '../src/runtime/file-upload.js';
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
  opts: {
    maxSessions?: number;
    limits?: Partial<SessionLimits>;
    onSessionCountChange?: (count: number) => void;
    sessionsFor?: InstanceSessionsOptions['sessionsFor'];
    upload?: FileUploadAuth;
    inputs?: { id: string; required: boolean }[];
  } = {},
) {
  const shared = fakeRouteClient(INSTANCE_ID);
  const created: string[] = [];
  const runtime = new InstanceSessions({
    maxSessions: opts.maxSessions ?? 4,
    handlers,
    limits: { ...resolveSessionLimits({}, undefined), ...opts.limits },
    upload: opts.upload,
    connectionsFor: unavailableConnectionsClient,
    inputs: opts.inputs,
    createClient: () => {
      created.push(shared.userId);
      return shared as unknown as PubNub;
    },
    sessionsFor: opts.sessionsFor,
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

/** Tries per publish before it fails: the first and one per retry wait. */
const PUBLISH_TRIES = PUBLISH_RETRY_MS.length + 1;
const RETRY_SPAN_MS = PUBLISH_RETRY_MS.reduce((total, ms) => total + ms, 0);

const unavailable = () =>
  Object.assign(new Error('publish 503'), {
    status: { statusCode: 503, category: 'PNServerErrorCategory', errorData: {} },
  });

const failing = (client: FakeRouteClient, type: string, times: number) => {
  let left = times;
  const publish = client.publish.getMockImplementation()!;
  client.publish.mockImplementation(async (params) => {
    if (params.message.type === type && left-- > 0) throw unavailable();
    return publish(params);
  });
};

const uploadedRef = (size: number) => ({
  kind: 'file',
  channel: CHANNEL,
  fileId: 'f1',
  fileName: 'out.bin',
  mimeType: 'application/octet-stream',
  size,
});

/** The three upload calls; `holdRequest` leaves request-upload pending until its signal aborts. */
function stubUploads(artifactRef: object, opts: { holdRequest?: boolean } = {}) {
  const requests: Array<{ url: string; body?: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ url, body });
      if (url.endsWith('/request-upload')) {
        if (opts.holdRequest) {
          return new Promise<Response>((_, reject) =>
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            ),
          );
        }
        return Response.json({ uploadId: 'u1', uploadUrl: 'https://s3.test/up', formFields: [] });
      }
      if (url.endsWith('/confirm-upload')) return Response.json({ uploadId: 'u1', artifactRef });
      return new Response(null, { status: 204 });
    }),
  );
  onTestFinished(() => vi.unstubAllGlobals());
  return requests;
}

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

  it("exposes the offer's delegation on ctx, and parents exchange.sessions to the running exchange", async () => {
    const delegation = {
      parentSessionId: 'root-s',
      parentExchangeId: 'root-ex',
      rootSessionId: 'root-s',
      subjectUserId: 'user-1',
      depth: 1,
    };
    const sessions = { openSession: vi.fn(), call: vi.fn() };
    const sessionsFor = vi.fn(() => sessions);
    let seen: { delegation?: unknown; sessions?: unknown } = {};
    const { client, offer } = await startRuntime(
      {
        onExchange: (ctx, exchange) => {
          seen = { delegation: ctx.delegation, sessions: exchange.sessions };
          return {};
        },
      },
      { sessionsFor },
    );
    offer(SESSION, { delegation });
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex1'));
    await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));

    expect(seen).toEqual({ delegation, sessions });
    expect(sessionsFor).toHaveBeenCalledWith({ sessionId: SESSION, exchangeId: 'ex1' });
  });

  it.each([
    ['a depth below 1', { depth: 0 }],
    ['a missing subject', { subjectUserId: undefined }],
  ])('serves a session whose delegation has %s as one with none', async (_what, broken) => {
    let delegation: unknown = 'unset';
    const { client, offer } = await startRuntime({
      onSessionOpen: (ctx) => {
        delegation = ctx.delegation;
      },
      onExchange: () => ({}),
    });
    offer(SESSION, {
      delegation: {
        parentSessionId: 'p',
        parentExchangeId: 'e',
        rootSessionId: 'p',
        subjectUserId: 'u',
        depth: 1,
        ...broken,
      },
    });
    await vi.waitFor(() => expect(client().ofType('session_ready')).toHaveLength(1));
    expect(delegation).toBeUndefined();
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

  const CONNECT_URL = 'https://app.example/connect/o/salesforce?agent=crm';
  it.each([
    ['a token refused mid-session', new ConnectionRequiredError('salesforce', 'not_connected', CONNECT_URL), 'auth_required'],
    ['a refused child open', new SessionAuthRequiredError(undefined, 'salesforce', 'not_connected', CONNECT_URL), 'auth_required'],
    ['a refusal whose link is not http(s)', new ConnectionRequiredError('salesforce', 'not_connected', 'javascript:alert(1)'), 'handler_error'],
  ])('publishes the user-must-connect outcome for %s only when it passes the relay check', async (_name, thrown, error) => {
    const { client, open } = await startRuntime({
      onExchange: () => {
        throw thrown;
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', error]]));
    const [outcome] = client().ofType('exchange_outcome');
    if (error === 'auth_required') {
      expect(outcome.details).toEqual({ integration: 'salesforce', reason: 'not_connected', connectUrl: CONNECT_URL });
    } else {
      expect(outcome).not.toHaveProperty('details');
    }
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
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i, `ex${i}`));
    }
    const overflow = `ex${MAX_PENDING_EXCHANGES + 1}`;
    await vi.waitFor(() =>
      expect(outcomes(client())).toEqual([[overflow, 'failed', 'session_backpressure']]),
    );
    hold.resolve();
    await vi.waitFor(() => expect(outcomes(client())).toHaveLength(MAX_PENDING_EXCHANGES + 1));
    expect(handled).not.toContain(overflow);
  });

  describe('against the card\'s declared inputs', () => {
    const inputs = [
      { id: 'prompt', required: true },
      { id: 'image', required: false },
    ];
    it.each([
      ['a part without a partId', [{ text: 'x' }], 'PART_ID_MISSING'],
      ['a repeated partId', [{ partId: 'prompt', text: 'a' }, { partId: 'prompt', text: 'b' }], 'PART_ID_DUPLICATE'],
      ['an undeclared partId', [{ partId: 'prompt', text: 'a' }, { partId: 'audio', text: 'b' }], 'PART_ID_UNKNOWN'],
      ['no part for a required input', [{ partId: 'image', text: 'a' }], 'REQUIRED_INPUT_MISSING'],
      ['no parts at all', [], 'REQUIRED_INPUT_MISSING'],
    ])('refuses %s with invalid_input, without the handler, and stays ready', async (_name, requestParts, reason) => {
      const handled: string[] = [];
      const { client, open } = await startRuntime(
        {
          onExchange: (_ctx, exchange) => {
            handled.push(exchange.exchangeId);
            return {};
          },
        },
        { inputs },
      );
      open({ exchangeId: 'bad', requestParts });
      await vi.waitFor(() =>
        expect(client().ofType('exchange_outcome')).toEqual([
          expect.objectContaining({ exchangeId: 'bad', state: 'failed', error: 'invalid_input', reason }),
        ]),
      );
      client().deliver(
        CHANNEL,
        CONSUMER_UUID,
        fromConsumer(SESSION, 2, 'exchange', { exchangeId: 'good', requestParts: [{ partId: 'prompt', text: 'ok' }] }),
      );
      await vi.waitFor(() => expect(outcomes(client())).toContainEqual(['good', 'completed', undefined]));
      expect(handled).toEqual(['good']);
      expect(client().ofType('session_end')).toEqual([]);
    });

    it('accepts no parts when every declared input is optional', async () => {
      const { client, open } = await startRuntime(
        { onExchange: () => ({}) },
        { inputs: [{ id: 'image', required: false }] },
      );
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
    });

    it('checks nothing when the card declares no inputs', async () => {
      const { client, open } = await startRuntime({ onExchange: () => ({}) }, { inputs: [] });
      open({ exchangeId: 'ex1', requestParts: [{ text: 'unlabeled' }] });
      await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
    });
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
      client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i, `ex${i}`));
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
        client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i, `ex${i}`));
      }
      const publish = client().publish.getMockImplementation()!;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_outcome') await outcomeGate.promise;
        return publish(params);
      });
      const overflow = MAX_PENDING_EXCHANGES + 1;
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
        client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(i, `ex${i}`));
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
    client().deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 1, 'session_close'));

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

  it('uploads an artifact over the inline limit into the session and publishes its reference', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    const fileRef = uploadedRef(big.length);
    const requests = stubUploads(fileRef);
    const { client, open } = await startRuntime(
      {
        onExchange: () => ({
          artifacts: [{ data: big, mimeType: 'application/octet-stream', fileName: 'out.bin', outputId: 'o1' }],
        }),
      },
      { upload: { baseUrl: 'https://api.test' } },
    );
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
    expect(requests.map((r) => r.url)).toEqual([
      'https://api.test/api/v1/files/request-upload',
      'https://s3.test/up',
      'https://api.test/api/v1/files/confirm-upload',
    ]);
    expect(requests[0].body).toEqual({
      role: 'session-output',
      sessionId: SESSION,
      exchangeId: 'ex1',
      fileName: 'out.bin',
      fileSize: big.length,
      mimeType: 'application/octet-stream',
      outputId: 'o1',
    });
    expect(client().ofType('exchange_artifact')).toEqual([
      expect.objectContaining({ exchangeId: 'ex1', artifactRef: fileRef, outputId: 'o1' }),
    ]);
  });

  it('publishes an artifact the handler did not await before the outcome, in call order', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    const fileRef = uploadedRef(big.length);
    stubUploads(fileRef);
    const { client, open } = await startRuntime(
      {
        onExchange: (_ctx, exchange) => {
          void exchange.publishArtifact(big, { mimeType: 'application/octet-stream' });
          void exchange.publishArtifact('small', { mimeType: 'text/plain' });
          return {};
        },
      },
      { upload: { baseUrl: 'https://api.test' } },
    );
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
    const order = client()
      .publish.mock.calls.map(([params]) => params.message)
      .filter((m) => m.exchangeId === 'ex1')
      .map((m) => [m.type, (m.artifactRef as { kind?: string } | undefined)?.kind]);
    expect(order).toEqual([
      ['exchange_artifact', 'file'],
      ['exchange_artifact', 'inline'],
      ['exchange_outcome', undefined],
    ]);
  });

  it('aborts an upload its exchange outlived, publishing no artifact, and serves the next exchange', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    stubUploads(uploadedRef(big.length), { holdRequest: true });
    const { client, open } = await startRuntime(
      {
        onExchange: async (_ctx, exchange) => {
          if (exchange.exchangeId === 'ex1') {
            await exchange.publishArtifact(big, { mimeType: 'application/octet-stream' });
          }
          return {};
        },
      },
      { upload: { baseUrl: 'https://api.test' }, limits: { exchangeMs: 50 } },
    );
    open({ exchangeId: 'ex1', requestParts: [] });
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'exchange', { exchangeId: 'ex2', requestParts: [] }));
    await vi.waitFor(() =>
      expect(outcomes(client())).toEqual([
        ['ex1', 'failed', 'exchange_timeout'],
        ['ex2', 'completed', undefined],
      ]),
    );
    expect(client().ofType('exchange_artifact')).toEqual([]);
  });

  it('survives an unawaited upload its exchange outlived, with no unhandled rejection', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    stubUploads(uploadedRef(big.length), { holdRequest: true });
    const { client, open } = await startRuntime(
      {
        onExchange: async (_ctx, exchange) => {
          void exchange.publishArtifact(big, { mimeType: 'application/octet-stream' });
          await new Promise(() => {});
          return {};
        },
      },
      { upload: { baseUrl: 'https://api.test' }, limits: { exchangeMs: 50 } },
    );
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', 'exchange_timeout']]));
    await new Promise((r) => setTimeout(r, 20));
    expect(client().ofType('exchange_artifact')).toEqual([]);
  });

  it('publishes an artifact started before the handler threw ahead of the failed outcome', async () => {
    const { client, open } = await startRuntime({
      onExchange: (_ctx, exchange) => {
        void exchange.publishArtifact('partial', { mimeType: 'text/plain' });
        throw new Error('boom');
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]));
    const order = client()
      .publish.mock.calls.map(([params]) => params.message)
      .filter((m) => m.exchangeId === 'ex1')
      .map((m) => m.type);
    expect(order).toEqual(['exchange_artifact', 'exchange_outcome']);
  });

  it('completes an exchange whose handler caught its artifact failure', async () => {
    const big = Buffer.alloc(DEFAULTS.inlineLimitBytes + 1, 1);
    const { client, open } = await startRuntime({
      onExchange: async (_ctx, exchange) => {
        await exchange.publishArtifact(big, { mimeType: 'application/octet-stream' }).catch(() => undefined);
        await exchange.publishArtifact('fallback', { mimeType: 'text/plain' });
        return {};
      },
    });
    open({ exchangeId: 'ex1', requestParts: [] });
    await vi.waitFor(() => expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]));
    expect(client().ofType('exchange_artifact')).toHaveLength(1);
  });

  it('fails the exchange for an artifact over the inline limit with no backend to upload to', async () => {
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

  describe('when the policy gate refuses an answer', () => {
    /** The PubNub error a Before Publish abort with the gate's marker rejects a publish with. */
    const policyRefusal = (error = 'policy_rejected') =>
      Object.assign(new Error('Forbidden'), {
        status: {
          statusCode: 403,
          errorData: {
            message: { ok: false, error: { code: 'PolicyRejected', error, message: 'Never quote a price.' } },
          },
        },
      });
    const refusing = (client: FakeRouteClient, error?: string) => {
      const publish = client.publish.getMockImplementation()!;
      client.publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_artifact') throw policyRefusal(error);
        return publish(params);
      });
    };
    const artifactAttempts = (client: FakeRouteClient) =>
      client.publish.mock.calls.filter(([p]) => p.message.type === 'exchange_artifact').length;

    it.each(['policy_rejected', 'policy_unavailable'])(
      'ends the exchange failed · with the refusal error though the handler returns normally (%s)',
      async (error) => {
        const { client, open } = await startRuntime({
          onExchange: async (_ctx, exchange) => {
            await exchange.publishArtifact('It costs $5.').catch(() => undefined);
            return {};
          },
        });
        refusing(client(), error);
        open({ exchangeId: 'ex1', requestParts: [] });
        await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
        expect(outcomes(client())).toEqual([['ex1', 'failed', error]]);
      },
    );

    it('does not retry a refused publish', async () => {
      const { client, open } = await startRuntime({
        onExchange: () => ({ artifacts: [{ data: 'It costs $5.', mimeType: 'text/plain' }] }),
      });
      refusing(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      expect(artifactAttempts(client())).toBe(1);
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'policy_rejected']]);
    });

    it('ends the session with result failed after a rejected last exchange', async () => {
      const { client, open } = await startRuntime({
        onExchange: async (_ctx, exchange) => {
          await exchange.publishArtifact('It costs $5.').catch(() => undefined);
          return {};
        },
      });
      refusing(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
      expect(closes(client())[0]).toMatchObject({ reason: 'consumer_closed', result: 'failed' });
    });

    const refuseAndHang = async (_ctx: unknown, exchange: ExchangeContext) => {
      await exchange.publishArtifact('It costs $5.').catch(() => undefined);
      await new Promise<void>((resolve) => exchange.cancelSignal.addEventListener('abort', () => resolve()));
      return {};
    };

    it('still ends it failed · policy_rejected when a close cancels it after the refusal', async () => {
      const { client, open } = await startRuntime({ onExchange: refuseAndHang });
      refusing(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(artifactAttempts(client())).toBe(1));
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'policy_rejected']]);
      expect(closes(client())[0]).toMatchObject({ result: 'failed' });
    });

    it('still ends it failed · policy_rejected when a close lands while the refused publish is pending', async () => {
      const held = deferred();
      const { client, open } = await startRuntime({
        onExchange: async (_ctx, exchange) => {
          await exchange.publishArtifact('It costs $5.').catch(() => undefined);
          return {};
        },
      });
      const publish = client().publish.getMockImplementation()!;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_artifact') {
          await held.promise;
          throw policyRefusal();
        }
        return publish(params);
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(artifactAttempts(client())).toBe(1));
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      held.resolve();
      await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'policy_rejected']]);
      expect(closes(client())[0]).toMatchObject({ result: 'failed' });
    });

    it('ends it failed · policy_rejected, not exchange_timeout, when it times out after the refusal', async () => {
      const { client, open } = await startRuntime(
        { onExchange: refuseAndHang },
        { limits: { exchangeMs: 100 } },
      );
      refusing(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'policy_rejected']]);
    });

    it('ends it failed · policy_rejected when buffered progress is refused after the handler returns', async () => {
      const { client, open } = await startRuntime({
        onExchange: (_ctx, exchange) => {
          exchange.reportStatus('quoting');
          return {};
        },
      });
      const publish = client().publish.getMockImplementation()!;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_progress') throw policyRefusal();
        return publish(params);
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'policy_rejected']]);
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      await vi.waitFor(() => expect(closes(client())).toHaveLength(1));
      expect(closes(client())[0]).toMatchObject({ result: 'failed' });
    });

    it('treats a 403 without the marker as an ordinary failure, not retried', async () => {
      const { client, open } = await startRuntime({
        onExchange: () => ({ artifacts: [{ data: 'hi', mimeType: 'text/plain' }] }),
      });
      const publish = client().publish.getMockImplementation()!;
      let left = 1;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_artifact' && left-- > 0) {
          throw Object.assign(new Error('Forbidden'), { status: { statusCode: 403, errorData: {} } });
        }
        return publish(params);
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.waitFor(() => expect(outcomes(client())).toHaveLength(1));
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]);
      expect(artifactAttempts(client())).toBe(1);
    });
  });

  describe('when a publish fails', () => {
    const reply = () => ({ artifacts: [{ data: 'hi', mimeType: 'text/plain' }] });

    it('retries after 0.5, 1 and 2 s with the same message, and delivers once', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { client, open } = await startRuntime({ onExchange: reply });
      const start = Date.now();
      const tries: Array<{ at: number; message: Record<string, unknown> }> = [];
      const publish = client().publish.getMockImplementation()!;
      client().publish.mockImplementation(async (params) => {
        if (params.message.type === 'exchange_artifact') {
          tries.push({ at: Date.now() - start, message: structuredClone(params.message) });
          if (tries.length <= 3) throw unavailable();
        }
        return publish(params);
      });
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(0);
      const first = tries[0].at;

      await vi.advanceTimersByTimeAsync(3_499);
      expect(outcomes(client())).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);

      expect(tries.map((t) => t.at - first)).toEqual([0, 500, 1_500, 3_500]);
      for (const t of tries) expect(t.message).toEqual(tries[0].message);
      expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]);
      expect(client().ofType('exchange_artifact')).toHaveLength(1);
    });

    it('fails the exchange when its artifact cannot be published', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, open } = await startRuntime({ onExchange: reply });
      failing(client(), 'exchange_artifact', PUBLISH_TRIES);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);
      expect(outcomes(client())).toEqual([['ex1', 'failed', 'handler_error']]);
    });

    it('fails the session when an exchange outcome cannot be published', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, open } = await startRuntime({ onExchange: () => ({}) });
      failing(client(), 'exchange_outcome', PUBLISH_TRIES);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);
      expect(failures(client())).toHaveLength(1);
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
    });

    it('fails the session when session_ready cannot be published', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const onExchange = vi.fn(reply);
      const { client, open } = await startRuntime({ onExchange });
      failing(client(), 'session_ready', PUBLISH_TRIES);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);
      expect(failures(client())).toHaveLength(1);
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
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));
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
    client().deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 1, 'session_close'));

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
        throw unavailable();
      });
      return release;
    };
    const outcomeAttempts = (client: FakeRouteClient) =>
      client.publish.mock.calls.filter(([p]) => p.message.type === 'exchange_outcome').length;

    it('fails a close that arrives while the outcome is publishing', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, open } = await startRuntime({ onExchange: () => ({}) });
      const release = holdThenFailOutcomes(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(outcomeAttempts(client())).toBe(1);
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));
      release.resolve();

      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);
      expect(failures(client())).toHaveLength(1);
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
      expect(closes(client())).toEqual([]);
    });

    it('fails a close whose canceled outcome cannot be published', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { client, open } = await startRuntime({ onExchange: () => new Promise(() => {}) });
      failing(client(), 'exchange_outcome', PUBLISH_TRIES);
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(client().ofType('session_ready')).toHaveLength(1);
      client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'session_close'));

      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);
      expect(failures(client())).toHaveLength(1);
      expect(failures(client())[0]).toMatchObject({ reason: 'provider_error' });
      expect(closes(client())).toEqual([]);
    });

    it('does not retry the publish once a backend notice ends the session', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const reasons: string[] = [];
      const { client, open } = await startRuntime({
        onExchange: () => ({}),
        onSessionClose: (_ctx, reason) => {
          reasons.push(reason);
        },
      });
      const release = holdThenFailOutcomes(client());
      open({ exchangeId: 'ex1', requestParts: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(outcomeAttempts(client())).toBe(1);
      client().deliver(CHANNEL, BACKEND_UUID, backendEnd('failed', 'route_lost'));
      await vi.advanceTimersByTimeAsync(0);
      expect(reasons).toEqual(['route_lost']);
      release.resolve();
      await vi.advanceTimersByTimeAsync(RETRY_SPAN_MS);

      expect(outcomeAttempts(client())).toBe(1);
    });
  });
});

describe('session time limits', () => {
  const IDLE_MS = 60_000;
  const EXCHANGE_MS = 5_000;
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

  it('closes a session idle_timeout once it sits idle past its limit, counting from its last turn', async () => {
    fakeTimers();
    const turn = deferred<{ artifacts: [] }>();
    const onSessionClose = vi.fn();
    const { client, open } = await startRuntime(
      { onExchange: () => turn.promise, onSessionClose },
      { limits: { idleMs: IDLE_MS } },
    );
    open();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex1'));

    await vi.advanceTimersByTimeAsync(IDLE_MS * 2);
    expect(closes(client())).toEqual([]);
    turn.resolve({ artifacts: [] });
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(closes(client())).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(closes(client())).toEqual([
      expect.objectContaining({ state: 'closed', reason: 'idle_timeout', result: 'completed' }),
    ]);
    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'idle_timeout');
  });

  it('restarts the idle clock once a refused turn’s outcome is published', async () => {
    fakeTimers();
    const PUBLISH_MS = 5_000;
    const { client, open } = await startRuntime(
      { onExchange: () => ({}) },
      { limits: { idleMs: IDLE_MS }, inputs: [{ id: 'prompt', required: true }] },
    );
    const publish = client().publish.getMockImplementation()!;
    client().publish.mockImplementation(async (params) => {
      if (params.message.type === 'exchange_outcome') {
        await new Promise((r) => setTimeout(r, PUBLISH_MS));
      }
      return publish(params);
    });
    open();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'exchange', { exchangeId: 'bad', requestParts: [] }));
    await vi.advanceTimersByTimeAsync(PUBLISH_MS);
    expect(outcomes(client())).toEqual([['bad', 'failed', 'invalid_input']]);

    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(closes(client())).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'idle_timeout' })]);
  });

  it('closes a session that never receives an exchange once its idle limit passes', async () => {
    fakeTimers();
    const { client, open } = await startRuntime({ onExchange: () => ({}) }, { limits: { idleMs: IDLE_MS } });
    open();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(closes(client())).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(closes(client())).toEqual([{ ...closes(client())[0], reason: 'idle_timeout' }]);
    expect(closes(client())[0]).not.toHaveProperty('result');
  });

  it('publishes a timed-out turn’s outcome before the next turn starts, though its handler returns at once', async () => {
    fakeTimers();
    const started: string[] = [];
    const { client, open } = await startRuntime(
      {
        onExchange: (_ctx, exchange) => {
          started.push(exchange.exchangeId);
          if (exchange.exchangeId !== 'ex1') return { artifacts: [] };
          return new Promise((resolve) =>
            exchange.cancelSignal.addEventListener('abort', () => resolve({ artifacts: [] })),
          );
        },
      },
      { limits: { exchangeMs: EXCHANGE_MS } },
    );
    open({ exchangeId: 'ex1', requestParts: textParts('slow') });
    await vi.advanceTimersByTimeAsync(0);
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    const outcomePublished = deferred();
    const publish = client().publish.getMockImplementation()!;
    client().publish.mockImplementationOnce(async (params) => {
      await outcomePublished.promise;
      return publish(params);
    });

    await vi.advanceTimersByTimeAsync(EXCHANGE_MS);
    expect(started).toEqual(['ex1']);

    outcomePublished.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toEqual(['ex1', 'ex2']);
    expect(outcomes(client())).toEqual([
      ['ex1', 'failed', 'exchange_timeout'],
      ['ex2', 'completed', undefined],
    ]);
  });

  it('fails a turn past its limit exchange_timeout, signals its handler, and keeps the session ready', async () => {
    fakeTimers();
    const signals: AbortSignal[] = [];
    const firstTurn = deferred<{ artifacts: [] }>();
    const { client, open } = await startRuntime(
      {
        onExchange: (_ctx, exchange) => {
          signals.push(exchange.cancelSignal);
          return exchange.exchangeId === 'ex1' ? firstTurn.promise : { artifacts: [] };
        },
      },
      { limits: { exchangeMs: EXCHANGE_MS } },
    );
    open({ exchangeId: 'ex1', requestParts: textParts('slow') });
    await vi.advanceTimersByTimeAsync(0);
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));

    await vi.advanceTimersByTimeAsync(EXCHANGE_MS);
    expect(outcomes(client())).toEqual([['ex1', 'failed', 'exchange_timeout']]);
    expect(signals[0].aborted).toBe(true);
    // Exchanges never overlap: the next waits for the timed-out handler to return.
    expect(signals).toHaveLength(1);

    firstTurn.resolve({ artifacts: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(client())).toEqual([
      ['ex1', 'failed', 'exchange_timeout'],
      ['ex2', 'completed', undefined],
    ]);
    expect(client().ofType('session_end')).toEqual([]);
  });

  it('times out a turn longer than setTimeout can hold only at its limit', async () => {
    fakeTimers();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1_000;
    const { client, open } = await startRuntime(
      { onExchange: () => new Promise(() => {}) },
      { limits: { exchangeMs: thirtyDaysMs } },
    );
    open({ exchangeId: 'ex1', requestParts: textParts('long') });

    await vi.advanceTimersByTimeAsync(thirtyDaysMs - 1);
    expect(outcomes(client())).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(outcomes(client())).toEqual([['ex1', 'failed', 'exchange_timeout']]);
  });

  it.each([
    ['the defaults, with no card maximum', {}, undefined, 600, 3_600],
    ['the card maximum over the defaults', {}, { maxSessionIdleSec: 30, maxExchangeSec: 40 }, 30, 40],
    ['the defaults under a larger card maximum', {}, { maxSessionIdleSec: 1_200, maxExchangeSec: 7_200 }, 600, 3_600],
    [
      'an option under the card maximum',
      { maxSessionIdleSec: 5, maxExchangeSec: 6 },
      { maxSessionIdleSec: 30, maxExchangeSec: 40 },
      5,
      6,
    ],
    [
      'the card maximum over a larger option',
      { maxSessionIdleSec: 100, maxExchangeSec: 100 },
      { maxSessionIdleSec: 30, maxExchangeSec: 40 },
      30,
      40,
    ],
    [
      'the defaults when the option is not a positive integer',
      { maxSessionIdleSec: 1.5, maxExchangeSec: 0 },
      undefined,
      600,
      3_600,
    ],
    ['at most the lifetime', { maxSessionIdleSec: 10 ** 9, maxExchangeSec: 10 ** 9 }, undefined, 2_592_000, 2_592_000],
  ])('resolves the limits from %s', (_name, options, card, idleSec, exchangeSec) => {
    expect(resolveSessionLimits(options, card)).toEqual({
      idleMs: idleSec * 1_000,
      exchangeMs: exchangeSec * 1_000,
    });
  });
});

describe('instance sessions', () => {
  it('runs each session on its own client, as the instance id, with that session’s token, on its channel only', async () => {
    const clients: FakeRouteClient[] = [];
    const runtime = new InstanceSessions({
      limits: resolveSessionLimits({}, undefined),
      maxSessions: 4,
      handlers: { onExchange: () => ({}) },
      connectionsFor: unavailableConnectionsClient,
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
      limits: resolveSessionLimits({}, undefined),
      maxSessions: 1,
      handlers: { onSessionOpen, onExchange: () => ({}) },
      connectionsFor: unavailableConnectionsClient,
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
      limits: resolveSessionLimits({}, undefined),
      maxSessions: 1,
      handlers: { onExchange: () => ({}) },
      connectionsFor: unavailableConnectionsClient,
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
    // The first two rounds fail every try.
    failing(client(), 'session_end', 2 * PUBLISH_TRIES);
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 1, 'session_close'));

    // Two rounds' tries, then the 1 s and 2 s end waits between rounds.
    await vi.advanceTimersByTimeAsync(2 * RETRY_SPAN_MS + 3_000);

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
    failing(client(), 'session_end', 20 * PUBLISH_TRIES);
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

describe('replay after a reconnect', () => {
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const reconnect = (client: FakeRouteClient) => client.status('PNReconnectedCategory');
  const stored = (seq: number, type: string, fields: Record<string, unknown> = {}) => ({
    uuid: CONSUMER_UUID,
    message: fromConsumer(SESSION, seq, type, fields),
    timetoken: String(1_000 + seq),
  });
  const storedExchange = (seq: number, exchangeId: string) =>
    stored(seq, 'exchange', { exchangeId, requestParts: textParts(exchangeId) });
  const historyDown = () => Promise.reject(new Error('History unavailable'));

  async function readySession(handlers: Handlers, opts: Parameters<typeof startRuntime>[1] = {}) {
    const runtime = await startRuntime(handlers, opts);
    runtime.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(runtime.client().ofType('session_ready')).toHaveLength(1);
    return runtime;
  }

  it('runs an exchange published while the subscription was down, once across reconnects', async () => {
    fakeTimers();
    const ran: string[] = [];
    const { client } = await readySession({
      onExchange: (_ctx, exchange) => {
        ran.push(exchange.exchangeId);
        return {};
      },
    });
    client().history[CHANNEL] = [storedExchange(1, 'ex1')];
    client().fetchMessages.mockImplementationOnce(historyDown);

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);

    expect(ran).toEqual(['ex1']);
    expect(outcomes(client())).toEqual([['ex1', 'completed', undefined]]);
  });

  it('keeps a live cancel held behind its missed exchange when a read fails, so the retry cancels it', async () => {
    fakeTimers();
    const onExchange = vi.fn(() => ({}));
    const { client } = await readySession({ onExchange });
    client().history[CHANNEL] = [storedExchange(1, 'ex1')];
    client().fetchMessages.mockImplementationOnce(historyDown);

    reconnect(client());
    client().deliver(CHANNEL, CONSUMER_UUID, fromConsumer(SESSION, 2, 'exchange_cancel', { exchangeId: 'ex1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(client())).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(onExchange).not.toHaveBeenCalled();
    expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]);
  });

  it('fills a live gap from History after the reorder window and runs the exchanges in seq order', async () => {
    fakeTimers();
    const ran: string[] = [];
    const { client } = await readySession({
      onExchange: (_ctx, exchange) => {
        ran.push(exchange.exchangeId);
        return {};
      },
    });
    client().history[CHANNEL] = [storedExchange(1, 'ex1')];

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    await vi.advanceTimersByTimeAsync(749);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(ran).toEqual(['ex1', 'ex2']);
  });

  it('gives up after its last retry and applies what it held, skipping the missing seq', async () => {
    fakeTimers();
    const ran: string[] = [];
    const { client } = await readySession({
      onExchange: (_ctx, exchange) => {
        ran.push(exchange.exchangeId);
        return {};
      },
    });
    client().fetchMessages.mockImplementation(historyDown);

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    await vi.advanceTimersByTimeAsync(750 + 1_000 + 2_000 + 4_000 + 8_000 + 16_000 - 1);
    expect(ran).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(ran).toEqual(['ex2']);
    expect(client().fetchMessages).toHaveBeenCalledTimes(1 + 6);
  });

  it.each([
    ['the creator’s session_close', stored(1, 'session_close'), 'consumer_closed', 1],
    [
      'the backend’s session_end',
      { uuid: BACKEND_UUID, message: backendEnd('closed', 'max_lifetime'), timetoken: '1001' },
      'max_lifetime',
      0,
    ],
  ])('ends the session on %s published while it was down', async (_name, entry, reason, endsPublished) => {
    fakeTimers();
    const onSessionClose = vi.fn();
    const { client } = await readySession({ onExchange: () => ({}), onSessionClose });
    client().history[CHANNEL] = [entry];

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);

    expect(onSessionClose.mock.calls).toEqual([[expect.anything(), reason]]);
    expect(client().ofType('session_end')).toHaveLength(endsPublished);
  });

  it('cancels the running exchange at once when ctx.close() is called during a read', async () => {
    fakeTimers();
    const read = deferred<never>();
    let close!: () => Promise<void>;
    const { client } = await readySession({
      onExchange: (ctx, exchange) => {
        close = ctx.close;
        return new Promise((_resolve, reject) =>
          exchange.cancelSignal.addEventListener('abort', () => reject(new Error('canceled'))),
        );
      },
    });
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex1'));
    await vi.advanceTimersByTimeAsync(0);
    client().fetchMessages.mockImplementationOnce(() => read.promise);
    reconnect(client());

    void close();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]);
    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'provider_closed' })]);
  });

  it('publishes no session_ready when onSessionOpen closes during a read', async () => {
    fakeTimers();
    const read = deferred<never>();
    const opening = deferred();
    const { client, open } = await startRuntime({
      onSessionOpen: async (ctx) => {
        await opening.promise;
        await ctx.close();
      },
      onExchange: () => ({}),
    });
    open();
    await vi.advanceTimersByTimeAsync(0);
    client().fetchMessages.mockImplementationOnce(() => read.promise);
    reconnect(client());

    opening.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(client().ofType('session_ready')).toEqual([]);
    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'provider_closed' })]);
  });

  /** Stored in History, as every publish is; `live` also delivers it to the subscription. */
  function publishCreator(client: FakeRouteClient, entry: ReturnType<typeof stored>, live: boolean) {
    (client.history[CHANNEL] ??= []).push(entry);
    if (live) client.deliver(CHANNEL, entry.uuid, entry.message, undefined, entry.timetoken);
  }

  /** Holds the next History read until the returned release; it then reads what History holds by then. */
  function holdNextRead(client: FakeRouteClient): () => void {
    const gate = deferred();
    const real = client.fetchMessages.getMockImplementation()!;
    client.fetchMessages.mockImplementationOnce(async (args) => {
      await gate.promise;
      return real(args);
    });
    return gate.resolve;
  }

  const readEnds = (client: FakeRouteClient) => client.fetchMessages.mock.calls.map(([args]) => args.end);

  it('retries from where the read began, so a live message meanwhile does not skip a missed ending', async () => {
    fakeTimers();
    const onSessionClose = vi.fn();
    const { client } = await readySession({ onExchange: () => ({}), onSessionClose });
    publishCreator(client(), storedExchange(1, 'ex1'), true);
    await vi.advanceTimersByTimeAsync(0);
    client().history[CHANNEL].push({
      uuid: BACKEND_UUID,
      message: backendEnd('closed', 'max_lifetime'),
      timetoken: '1002',
    });
    client().fetchMessages.mockImplementationOnce(historyDown);

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    publishCreator(client(), { ...storedExchange(2, 'ex2'), timetoken: '1003' }, true);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(readEnds(client()).slice(-2)).toEqual(['1001', '1001']);
    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'max_lifetime');
  });

  it('reads a read queued behind another back to where it was asked for', async () => {
    fakeTimers();
    const onSessionClose = vi.fn();
    const { client } = await readySession({ onExchange: () => ({}), onSessionClose });
    publishCreator(client(), storedExchange(1, 'ex1'), true);
    await vi.advanceTimersByTimeAsync(0);
    const releaseFirst = holdNextRead(client());
    const releaseSecond = holdNextRead(client());

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    reconnect(client());
    publishCreator(client(), { ...storedExchange(2, 'ex2'), timetoken: '1003' }, true);
    releaseFirst();
    await vi.advanceTimersByTimeAsync(0);
    // Absent from the first read's page, below the live message the second read waited behind.
    client().history[CHANNEL].splice(1, 0, {
      uuid: BACKEND_UUID,
      message: backendEnd('closed', 'max_lifetime'),
      timetoken: '1002',
    });
    releaseSecond();
    await vi.advanceTimersByTimeAsync(0);

    expect(readEnds(client()).slice(-2)).toEqual(['1001', '1001']);
    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'max_lifetime');
  });

  it('settles an exchange canceled in the same read without running its handler', async () => {
    fakeTimers();
    const onExchange = vi.fn(() => ({}));
    const { client } = await readySession({ onExchange });
    publishCreator(client(), storedExchange(1, 'ex1'), false);
    publishCreator(client(), stored(2, 'exchange_cancel', { exchangeId: 'ex1' }), false);

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);

    expect(onExchange).not.toHaveBeenCalled();
    expect(outcomes(client())).toEqual([['ex1', 'canceled', undefined]]);
  });

  it('holds what a conforming creator sends during a long gap, then recovers it once History fills the gap', async () => {
    fakeTimers();
    const turns = new Map(['ex1', 'ex2', 'ex3', 'ex4'].map((id) => [id, deferred<{ artifacts: [] }>()]));
    const ran: string[] = [];
    const { client } = await readySession(
      {
        onExchange: (_ctx, exchange) => {
          ran.push(exchange.exchangeId);
          return turns.get(exchange.exchangeId)?.promise ?? {};
        },
      },
      { limits: { idleMs: 600_000 } },
    );
    for (let seq = 1; seq <= 4; seq++) publishCreator(client(), storedExchange(seq, `ex${seq}`), true);
    await vi.advanceTimersByTimeAsync(0);
    publishCreator(client(), storedExchange(5, 'ex5'), false);
    const release = holdNextRead(client());

    for (let seq = 6; seq <= 9; seq++) {
      publishCreator(client(), stored(seq, 'exchange_cancel', { exchangeId: `ex${seq - 5}` }), true);
    }
    for (const turn of turns.values()) turn.resolve({ artifacts: [] });
    const later = Array.from({ length: MAX_PENDING_EXCHANGES - 1 }, (_, k) => 10 + k);
    for (const seq of later) publishCreator(client(), storedExchange(seq, `ex${seq}`), true);
    // Every exchange it has not seen settle may be canceled: the missed one and the held ones.
    let seq = 10 + later.length;
    for (const id of ['ex5', ...later.map((n) => `ex${n}`)]) {
      publishCreator(client(), stored(seq++, 'exchange_cancel', { exchangeId: id }), true);
    }
    await vi.advanceTimersByTimeAsync(750);
    expect(failures(client())).toEqual([]);
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(failures(client())).toEqual([]);
    expect(ran).toEqual(['ex1', 'ex2', 'ex3', 'ex4']);
    expect(outcomes(client()).slice(4)).toEqual(
      ['ex5', ...later.map((n) => `ex${n}`)].map((id) => [id, 'canceled', undefined]),
    );
  });

  it.each([
    ['more held exchanges than a creator may have pending', MAX_PENDING_EXCHANGES, (seq: number) => exchangeMsg(seq, `ex${seq}`)],
    [
      'more held messages than the backstop',
      MAX_HELD_CREATOR_MESSAGES,
      (seq: number) => fromConsumer(SESSION, seq, 'exchange_cancel', { exchangeId: `unknown-${seq}` }),
    ],
  ])('fails the session provider_error on %s, skipping nothing', async (_name, limit, message) => {
    fakeTimers();
    const onExchange = vi.fn(() => ({}));
    const cleanup = deferred();
    const { client } = await readySession({ onExchange, onSessionClose: () => cleanup.promise });
    client().fetchMessages.mockImplementation(historyDown);

    for (let seq = 2; seq < 2 + limit; seq++) client().deliver(CHANNEL, CONSUMER_UUID, message(seq));
    await vi.advanceTimersByTimeAsync(0);
    expect(client().ofType('session_end')).toEqual([]);
    client().deliver(CHANNEL, CONSUMER_UUID, message(2 + limit));
    // While onSessionClose holds the teardown, nothing is held: no gap waits on History.
    const readsAtFailure = client().fetchMessages.mock.calls.length;
    for (let seq = 3 + limit; seq < 3 + 2 * limit; seq++) client().deliver(CHANNEL, CONSUMER_UUID, message(seq));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client().fetchMessages.mock.calls.length).toBe(readsAtFailure);
    cleanup.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(failures(client())).toEqual([expect.objectContaining({ reason: 'provider_error' })]);
    expect(onExchange).not.toHaveBeenCalled();
  });

  it('holds no creator message above a gap while an ordinary close tears down', async () => {
    fakeTimers();
    const cleanup = deferred();
    let close!: () => Promise<void>;
    const { client } = await readySession({
      onSessionOpen: (ctx) => {
        close = ctx.close;
      },
      onExchange: () => ({}),
      onSessionClose: () => cleanup.promise,
    });
    void close();
    await vi.advanceTimersByTimeAsync(0);
    const readsAtClose = client().fetchMessages.mock.calls.length;

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(client().fetchMessages.mock.calls.length).toBe(readsAtClose);
    cleanup.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'provider_closed' })]);
  });

  it.each([
    ['publishes', true],
    ['fails to publish', false],
  ])('starts the next replayed exchange only after a canceled one’s outcome %s', async (_name, delivered) => {
    fakeTimers();
    const ran: string[] = [];
    const { client } = await readySession({
      onExchange: (_ctx, exchange) => {
        ran.push(exchange.exchangeId);
        return {};
      },
    });
    const canceledPublish = deferred();
    const publish = client().publish.getMockImplementation()!;
    client().publish.mockImplementation(async (params) => {
      if (params.message.type === 'exchange_outcome' && params.message.state === 'canceled') {
        await canceledPublish.promise;
        if (!delivered) throw new Error('publish failed');
      }
      return publish(params);
    });
    publishCreator(client(), storedExchange(1, 'exA'), false);
    publishCreator(client(), stored(2, 'exchange_cancel', { exchangeId: 'exA' }), false);
    publishCreator(client(), storedExchange(3, 'exB'), false);

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    canceledPublish.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(ran).toEqual(delivered ? ['exB'] : []);
  });

  it('replays from the last message applied in order, not from one held above a gap', async () => {
    fakeTimers();
    const { client } = await readySession({ onExchange: () => ({}) });
    const callsBefore = client().fetchMessages.mock.calls.length;
    publishCreator(client(), storedExchange(1, 'ex1'), true);
    publishCreator(client(), storedExchange(2, 'ex2'), false);
    publishCreator(client(), storedExchange(3, 'ex3'), true);

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);

    expect(readEnds(client()).slice(callsBefore)).toEqual(['1001', '1003']);
    expect(outcomes(client()).map(([id]) => id)).toEqual(['ex1', 'ex2', 'ex3']);
  });

  it('releases a gap the read shows missing at once, while a gap opened during the read keeps its window', async () => {
    fakeTimers();
    const ran: string[] = [];
    const { client } = await readySession({
      onExchange: (_ctx, exchange) => {
        ran.push(exchange.exchangeId);
        return {};
      },
    });
    publishCreator(client(), stored(2, 'exchange', { exchangeId: 'ex2', requestParts: [] }), true);
    const release = holdNextRead(client());

    reconnect(client());
    await vi.advanceTimersByTimeAsync(0);
    // Published after the read's History snapshot, so the read cannot show seq 3 missing.
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(4, 'ex4'));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(ran).toEqual(['ex2']);
    publishCreator(client(), stored(3, 'exchange', { exchangeId: 'ex3', requestParts: [] }), true);
    await vi.advanceTimersByTimeAsync(0);

    expect(ran).toEqual(['ex2', 'ex3', 'ex4']);
  });

  it('opens after a failed first read and applies what the retry finds', async () => {
    fakeTimers();
    const onSessionClose = vi.fn();
    const { client, open } = await startRuntime({ onExchange: () => ({}), onSessionClose });
    client().fetchMessages.mockImplementationOnce(historyDown);
    client().history[CHANNEL] = [stored(1, 'session_close')];

    open();
    await vi.advanceTimersByTimeAsync(0);
    expect(client().ofType('session_ready')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'consumer_closed');
  });

  it('runs reads one at a time, each from the cursor as it was asked for', async () => {
    fakeTimers();
    const { client } = await readySession({ onExchange: () => ({}) });
    const callsBefore = client().fetchMessages.mock.calls.length;
    publishCreator(client(), storedExchange(1, 'ex1'), false);
    const release = holdNextRead(client());

    reconnect(client());
    reconnect(client());
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(3, 'ex3'));
    await vi.advanceTimersByTimeAsync(750);
    expect(client().fetchMessages.mock.calls.length - callsBefore).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(readEnds(client()).slice(callsBefore)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the idle clock from expiring while a held message waits on History', async () => {
    fakeTimers();
    const IDLE_MS = 10_000;
    const onSessionClose = vi.fn();
    const { client } = await readySession(
      { onExchange: () => ({}), onSessionClose },
      { limits: { idleMs: IDLE_MS } },
    );
    await vi.advanceTimersByTimeAsync(IDLE_MS - 500);
    publishCreator(client(), storedExchange(1, 'ex1'), false);
    const release = holdNextRead(client());

    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(2, 'ex2'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onSessionClose).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(outcomes(client()).map(([id]) => id)).toEqual(['ex1', 'ex2']);
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(onSessionClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'idle_timeout');
  });

  it('gives a turn that settles during a read the full idle limit once the read ends', async () => {
    fakeTimers();
    const IDLE_MS = 10_000;
    const turn = deferred<{ artifacts: [] }>();
    const onSessionClose = vi.fn();
    const { client } = await readySession(
      { onExchange: () => turn.promise, onSessionClose },
      { limits: { idleMs: IDLE_MS } },
    );
    client().deliver(CHANNEL, CONSUMER_UUID, exchangeMsg(1, 'ex1'));
    await vi.advanceTimersByTimeAsync(0);
    const release = holdNextRead(client());
    reconnect(client());

    turn.resolve({ artifacts: [] });
    await vi.advanceTimersByTimeAsync(9_000);
    release();
    await vi.advanceTimersByTimeAsync(IDLE_MS - 1);
    expect(onSessionClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'idle_timeout');
  });

  it('pauses the idle clock during a read and resumes it with the time it had left', async () => {
    fakeTimers();
    const IDLE_MS = 10_000;
    const read = deferred<{ channels: Record<string, never[]> }>();
    const { client } = await readySession({ onExchange: () => ({}) }, { limits: { idleMs: IDLE_MS } });
    await vi.advanceTimersByTimeAsync(6_000);
    client().fetchMessages.mockImplementationOnce(() => read.promise);

    reconnect(client());
    // Past the idle limit, inside the History page deadline.
    await vi.advanceTimersByTimeAsync(9_000);
    expect(closes(client())).toEqual([]);
    read.resolve({ channels: {} });
    await vi.advanceTimersByTimeAsync(4_000 - 1);
    expect(closes(client())).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);

    expect(closes(client())).toEqual([expect.objectContaining({ reason: 'idle_timeout' })]);
  });
});
