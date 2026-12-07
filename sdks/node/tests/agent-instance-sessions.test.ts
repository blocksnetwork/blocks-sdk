import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAgentInstance } from '../src/runtime/agent-instance.js';
import {
  CONSUMER_UUID,
  type FakeRouteClient,
  fakeRouteClient,
  fromConsumer,
  INSTANCE_ID,
  sessionChannel,
  sessionNew,
} from './helpers/session-provider-fakes.js';
import { makeTestCard } from './helpers/test-card.js';

const AGENT_ID = 'cccccccc-3333-3333-3333-333333333333';
const CONTROL_CHANNEL = `agent.${AGENT_ID}.control`;
const INSTANCE_CHANNEL = `agent.${AGENT_ID}.7f6c1f5e-6b1d-4c63-9f1e-3f8a2b1c0d9e`;

const clients: FakeRouteClient[] = [];
// The next control client the instance creates for itself, when a test needs one it owns.
const ownedControl = vi.hoisted(() => ({ next: undefined as unknown }));
vi.mock('../src/runtime/pubnub-client.js', () => ({
  createPubNubClient: vi.fn((config: { userId?: string }) => {
    if (ownedControl.next && config.userId?.startsWith('AG-')) {
      const owned = ownedControl.next;
      ownedControl.next = undefined;
      return owned;
    }
    const client = fakeRouteClient(config.userId ?? '');
    clients.push(client);
    return client;
  }),
}));

// A fake to stand in for the instance's session runtime, when a test sets one; else the real one.
const provided = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../src/runtime/sessions/instance-sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/runtime/sessions/instance-sessions.js')>();
  return {
    ...actual,
    InstanceSessions: class {
      constructor(options: ConstructorParameters<typeof actual.InstanceSessions>[0]) {
        // A constructor that returns an object yields that object.
        return (provided.current ?? new actual.InstanceSessions(options)) as never;
      }
    },
  };
});

function fakeOpenSessions() {
  let count = 0;
  const listeners: Array<() => void> = [];
  const set = (n: number) => {
    if (n === count) return;
    count = n;
    for (const listener of listeners) listener();
  };
  return {
    get openSessionCount() {
      return count;
    },
    closeSessions: vi.fn(async () => set(0)),
    onSessionCountChange: (listener: () => void) => {
      listeners.push(listener);
    },
    receive: vi.fn(),
    stop: vi.fn(),
    set,
  };
}

interface Call {
  method: string;
  path: string;
  authorization: string | null;
  body: unknown;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** `renewable` adds the renewable control token a real backend sends `instanceChannel` with. */
function mockBackend({ instanceChannel, renewable = true }: { instanceChannel?: string; renewable?: boolean }) {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? 'GET',
      path: url.pathname,
      authorization: headers.get('Authorization'),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.pathname.startsWith('/api/v1/registry/agents')) {
      return json(200, {
        agent: { agentName: url.searchParams.get('agentName'), billingMode: 'free', listing: 'public' },
      });
    }
    if (url.pathname.endsWith('config.json') || url.pathname.includes('/cdm')) {
      return json(200, {
        api: { baseUrl: 'http://backend.test' },
        playground: { publishKey: 'pub-pg', subscribeKey: 'sub-pg' },
        network: { publishKey: 'pub-net', subscribeKey: 'sub-net' },
      });
    }
    if (url.pathname === '/api/v1/auth/agent/connect') {
      return json(200, {
        accessToken: 'agent-jwt',
        refreshToken: 'refresh',
        agentId: AGENT_ID,
        controlChannel: CONTROL_CHANNEL,
        ...(instanceChannel ? { instanceChannel } : {}),
        ...(renewable ? { pamToken: 'control-token', pamTokenTtlMinutes: 1440 } : {}),
        instanceId: INSTANCE_ID,
      });
    }
    if (url.pathname === '/api/v1/connections/token') {
      return json(200, { accessToken: 'oauth-access', tokenType: 'Bearer', expiresAt: '', scopes: [], extra: {} });
    }
    return json(200, {});
  }) as unknown as typeof fetch;
  return calls;
}

/** `autoConnect` reports the control subscription connected as soon as it is made. */
function controlPubNub({ autoConnect = true } = {}) {
  const listeners: Array<{ message?: (event: unknown) => void; status?: (event: unknown) => void }> = [];
  const pubnub = {
    publish: vi.fn(async () => ({ timetoken: '1' })),
    addListener: (l: { message?: (event: unknown) => void; status?: (event: unknown) => void }) =>
      listeners.push(l),
    removeListener: vi.fn(),
    subscribe: vi.fn(() => {
      if (autoConnect) queueMicrotask(connected);
    }),
    unsubscribe: vi.fn(),
    setFilterExpression: vi.fn(),
    setState: vi.fn(async () => ({})),
    setToken: vi.fn(),
    destroy: vi.fn(),
    _configuration: { keySet: { publishKey: 'pub', subscribeKey: 'sub' } },
  };
  const control = (message: unknown, channel = CONTROL_CHANNEL) =>
    listeners[0].message?.({ channel, message, userMetadata: {} });
  const connected = () => {
    for (const l of listeners) l.status?.({ category: 'PNConnectedCategory', operation: 'PNSubscribeOperation' });
  };
  return { pubnub, control, connected };
}

describe('startAgentInstance with session handlers', () => {
  const originalFetch = globalThis.fetch;
  let stop: (() => void) | undefined;
  beforeEach(() => {
    clients.length = 0;
    process.env.BLOCKS_API_KEY = 'bk_test';
  });
  afterEach(() => {
    stop?.();
    globalThis.fetch = originalFetch;
  });

  it('subscribes to its instance channel and serves a session the backend offers there', async () => {
    const calls = mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control, connected } = controlPubNub({ autoConnect: false });
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      concurrency: 3,
      onExchange: () => ({}),
    });
    stop = handle.stop;

    await vi.waitFor(() =>
      expect(pubnub.subscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] }),
    );
    for (const [args] of pubnub.setState.mock.calls as unknown as [{ state: object }][]) {
      expect(args.state).not.toHaveProperty('status');
    }
    connected();
    await vi.waitFor(() => expect(pubnub.setState).toHaveBeenLastCalledWith({
      channels: [CONTROL_CHANNEL],
      state: expect.objectContaining({ status: 'offered', sessions: 0, maxSessions: 3 }),
    }));

    control(sessionNew('s1'), INSTANCE_CHANNEL);
    const sessionClient = clients.find((c) => c.userId === INSTANCE_ID) as FakeRouteClient;
    await vi.waitFor(() => expect(sessionClient.ofType('session_ready')).toHaveLength(1));
    await vi.waitFor(() =>
      expect(pubnub.setState).toHaveBeenLastCalledWith({
        channels: [CONTROL_CHANNEL],
        state: expect.objectContaining({ sessions: 1 }),
      }),
    );
    sessionClient.deliver(sessionChannel('s1'), CONSUMER_UUID, fromConsumer('s1', 1, 'session_close'));
    await vi.waitFor(() => expect(sessionClient.ofType('session_end')).toHaveLength(1));
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/auth/agent/connect']);
    expect(calls[0].body).toMatchObject({ maxSessions: 3 });
  });

  it("gets a session handler the opener's token with the agent credential and the session id", async () => {
    const calls = mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control } = controlPubNub();
    const tokens: string[] = [];
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      onSessionOpen: async (ctx) => {
        tokens.push((await ctx.connections.getToken('google')).accessToken);
      },
      onExchange: () => ({}),
    });
    stop = handle.stop;
    await vi.waitFor(() => expect(pubnub.setState).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: expect.objectContaining({ status: 'offered' }) }),
    ));

    control(sessionNew('s1'), INSTANCE_CHANNEL);

    await vi.waitFor(() => expect(tokens).toEqual(['oauth-access']));
    const tokenCalls = calls.filter((c) => c.path === '/api/v1/connections/token');
    expect(tokenCalls).toEqual([
      expect.objectContaining({
        method: 'POST',
        authorization: 'Bearer agent-jwt',
        body: { sessionId: 's1', integration: 'google' },
      }),
    ]);
  });

  it('closes an idle session at the card’s maximum when the option asks for longer', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control } = controlPubNub();
    const onSessionClose = vi.fn();
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard({ runtime: { handler: './h.ts', maxSessionIdleSec: 1 } }),
      baseUrl: 'http://backend.test',
      maxSessionIdleSec: 600,
      onExchange: () => ({}),
      onSessionClose,
    });
    stop = handle.stop;
    await vi.waitFor(() =>
      expect(pubnub.setState).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: expect.objectContaining({ status: 'offered' }) }),
      ),
    );

    control(sessionNew('s1'), INSTANCE_CHANNEL);

    await vi.waitFor(() => expect(onSessionClose).toHaveBeenCalledWith(expect.anything(), 'idle_timeout'), {
      timeout: 3_000,
    });
  });

  it('refuses an exchange that does not match the card’s declared inputs', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control } = controlPubNub();
    const onExchange = vi.fn(() => ({}));
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard({
        io: { inputs: [{ id: 'prompt', contentType: 'text/plain', required: true }] },
      }),
      baseUrl: 'http://backend.test',
      onExchange,
    });
    stop = handle.stop;
    await vi.waitFor(() =>
      expect(pubnub.setState).toHaveBeenLastCalledWith(
        expect.objectContaining({ state: expect.objectContaining({ status: 'offered' }) }),
      ),
    );

    control(sessionNew('s1'), INSTANCE_CHANNEL);
    const sessionClient = clients.find((c) => c.userId === INSTANCE_ID) as FakeRouteClient;
    await vi.waitFor(() => expect(sessionClient.ofType('session_ready')).toHaveLength(1));
    sessionClient.deliver(
      sessionChannel('s1'),
      CONSUMER_UUID,
      fromConsumer('s1', 1, 'exchange', { exchangeId: 'ex1', requestParts: [{ partId: 'other', text: 'x' }] }),
    );

    await vi.waitFor(() =>
      expect(sessionClient.ofType('exchange_outcome')).toEqual([
        expect.objectContaining({ exchangeId: 'ex1', error: 'invalid_input', reason: 'PART_ID_UNKNOWN' }),
      ]),
    );
    expect(onExchange).not.toHaveBeenCalled();
  });

  it('sends no maxSessions at connect when it serves no sessions', async () => {
    const calls = mockBackend({});
    const { pubnub } = controlPubNub();
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      handler: async () => ({}),
    });
    stop = handle.stop;

    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].body).not.toHaveProperty('maxSessions');
  });

  it('declares the card’s runtime.maxSessions in Presence State when the option is not set', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, connected } = controlPubNub();
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard({ runtime: { handler: './h.ts', concurrency: 2, maxSessions: 5 } }),
      baseUrl: 'http://backend.test',
      concurrency: 2,
      onExchange: () => ({}),
    });
    stop = handle.stop;

    await vi.waitFor(() => expect(pubnub.subscribe).toHaveBeenCalled());
    connected();
    await vi.waitFor(() =>
      expect(pubnub.setState).toHaveBeenLastCalledWith({
        channels: [CONTROL_CHANNEL],
        state: expect.objectContaining({ status: 'offered', maxSessions: 5 }),
      }),
    );
  });

  it.each([
    ['names no instance channel', {}],
    ['gives no renewable control token', { instanceChannel: INSTANCE_CHANNEL, renewable: false }],
  ])('serves tasks only, offering nothing, when connect %s', async (_when, backend) => {
    mockBackend(backend);
    const { pubnub, control } = controlPubNub();
    const handler = vi.fn(async () => ({}));
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      handler,
      onExchange: () => ({}),
    });
    stop = handle.stop;

    await vi.waitFor(() => expect(pubnub.subscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL] }));
    control({ type: 'StartTask', taskId: 't1', ownerId: 'user-1', writeToken: 'w' });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    control(sessionNew('s1'), INSTANCE_CHANNEL);
    const subscribed = clients.flatMap((c) => c.subscribe.mock.calls as unknown as [{ channels: string[] }][]);
    expect(subscribed.flatMap(([args]) => args.channels)).not.toContain(sessionChannel('s1'));
    for (const [args] of pubnub.setState.mock.calls as unknown as [{ state: object }][]) {
      expect(args.state).not.toHaveProperty('status');
    }
  });
});

describe('control-channel Presence State of a session provider', () => {
  const originalFetch = globalThis.fetch;
  let sessions: ReturnType<typeof fakeOpenSessions>;
  beforeEach(() => {
    clients.length = 0;
    sessions = fakeOpenSessions();
    provided.current = sessions;
    process.env.BLOCKS_API_KEY = 'bk_test';
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  type ControlPubNub = ReturnType<typeof controlPubNub>['pubnub'];
  const states = (pubnub: ControlPubNub) =>
    (pubnub.setState.mock.calls as unknown as Array<[{ state: Record<string, unknown> }]>).map(
      ([{ state }]) => state,
    );
  const lastState = (pubnub: ControlPubNub) => states(pubnub).at(-1);
  const start = (pubnub: ControlPubNub, extra: Record<string, unknown> = {}) =>
    startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      onExchange: () => ({}),
      ...extra,
    });
  const lastWriteBeforeTheLeave = (pubnub: ControlPubNub) =>
    expect(pubnub.setState.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      pubnub.unsubscribe.mock.invocationCallOrder[0],
    );

  it('writes no status while no session can be opened on it, and draining before it leaves', async () => {
    provided.current = undefined;
    mockBackend({});
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const state of states(pubnub)) {
      expect(state).not.toHaveProperty('status');
      expect(state).not.toHaveProperty('sessions');
    }

    await handle.stopAndWait();

    expect(lastState(pubnub)).toMatchObject({ status: 'draining', sessions: 0 });
    lastWriteBeforeTheLeave(pubnub);
  });

  it('is offered with its session count once it has sessions to offer, and draining before it leaves', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);

    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered', sessions: 0 }));
    expect(lastState(pubnub)).toMatchObject({ activeTasks: 0, concurrency: expect.any(Number) });
    sessions.set(2);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered', sessions: 2 }));
    sessions.set(1);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered', sessions: 1 }));

    await handle.stopAndWait();
    expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] });
    lastWriteBeforeTheLeave(pubnub);
    expect(lastState(pubnub)).toMatchObject({ status: 'draining' });
  });

  it('sends draining only after an earlier write settles, and serves until it lands', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    let settle!: () => void;
    pubnub.setState.mockImplementationOnce(() => new Promise((resolve) => (settle = () => resolve({}))));
    sessions.set(1);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ sessions: 1 }));
    const writesBefore = pubnub.setState.mock.calls.length;

    let stopped = false;
    const stopping = handle.stopAndWait().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pubnub.setState.mock.calls).toHaveLength(writesBefore);
    expect(pubnub.removeListener).not.toHaveBeenCalled();
    expect(pubnub.unsubscribe).not.toHaveBeenCalled();

    settle();
    await stopping;
    expect(stopped).toBe(true);
    expect(lastState(pubnub)).toMatchObject({ status: 'draining' });
    lastWriteBeforeTheLeave(pubnub);
  });

  it('destroys a control client it owns only after its leave has had time to go out', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    ownedControl.next = pubnub;
    const handle = await startAgentInstance({
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      onExchange: () => ({}),
    });
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let left = false;
      const stopping = handle.stopAndWait().then(() => (left = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(lastState(pubnub)).toMatchObject({ status: 'draining' });
      expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] });
      expect(pubnub.destroy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(999);
      expect(pubnub.destroy).not.toHaveBeenCalled();
      expect(left).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(pubnub.destroy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns from stop() at once for a session provider, and still drains before it leaves', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));

    handle.stop();

    expect(pubnub.unsubscribe).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] }));
    expect(lastState(pubnub)).toMatchObject({ status: 'draining' });
    lastWriteBeforeTheLeave(pubnub);
  });

  it('runs a task while a Presence write is held', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control } = controlPubNub();
    let ran = false;
    const handle = await start(pubnub, {
      handler: async () => {
        ran = true;
        return {};
      },
    });
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    pubnub.setState.mockImplementation(() => new Promise(() => {}));

    control({ type: 'StartTask', taskId: 't-1', ownerId: 'alice' });

    await vi.waitFor(() => expect(ran).toBe(true));
    handle.stop();
  });

  it('closes its open sessions before it leaves, waiting for one still opening', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    sessions.set(2);
    // One session closes at once; the other is still opening, so its close lands later.
    sessions.closeSessions.mockImplementation(async () => {
      sessions.set(1);
      setTimeout(() => sessions.set(0), 100);
    });
    let openAtTheLeave: number | undefined;
    pubnub.unsubscribe.mockImplementation(() => {
      openAtTheLeave = sessions.openSessionCount;
    });

    await handle.stopAndWait();

    expect(sessions.closeSessions).toHaveBeenCalledTimes(1);
    expect(openAtTheLeave).toBe(0);
  });

  it('waits for the leave before resolving stopAndWait(), with a client the caller owns', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let left = false;
      const stopping = handle.stopAndWait().then(() => (left = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] });

      await vi.advanceTimersByTimeAsync(999);
      expect(left).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await stopping;
      expect(pubnub.destroy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces a burst behind a held write into one write of the final state', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    let release!: () => void;
    pubnub.setState.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({}))));
    sessions.set(1);
    await vi.waitFor(() => expect(release).toBeDefined());
    const writes = pubnub.setState.mock.calls.length;
    sessions.set(2);
    sessions.set(3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pubnub.setState.mock.calls).toHaveLength(writes);

    release();

    await vi.waitFor(() => expect(pubnub.setState.mock.calls).toHaveLength(writes + 1));
    expect(lastState(pubnub)).toMatchObject({ sessions: 3 });
    handle.stop();
  });

  it('still leaves within the drain budget when a session close hangs', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    sessions.set(1);
    sessions.closeSessions.mockImplementation(() => new Promise<void>(() => {}));

    const started = Date.now();
    handle.stop();

    await vi.waitFor(() => expect(pubnub.unsubscribe).toHaveBeenCalled(), { timeout: 3000 });
    expect(Date.now() - started).toBeLessThan(2500);
  });

  it('stops polling the session count at the drain deadline when it never reaches 0', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mockBackend({ instanceChannel: INSTANCE_CHANNEL });
      const { pubnub } = controlPubNub();
      const handle = await start(pubnub);
      await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
      sessions.set(1);
      // The closes resolve, but a session still opening holds the count at 1.
      sessions.closeSessions.mockImplementation(async () => {});
      let reads = 0;
      const count = Object.getOwnPropertyDescriptor(sessions, 'openSessionCount')!.get!;
      Object.defineProperty(sessions, 'openSessionCount', {
        get: () => {
          reads++;
          return count.call(sessions);
        },
      });

      const stopped = handle.stopAndWait();
      await vi.advanceTimersByTimeAsync(10_000);
      await stopped;
      const atStop = reads;
      await vi.advanceTimersByTimeAsync(1_000);

      expect(reads).toBe(atStop);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dispatches a task that arrives while the drain is under way', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub, control } = controlPubNub();
    let ran = false;
    const handle = await start(pubnub, {
      handler: async () => {
        ran = true;
        return {};
      },
    });
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
    pubnub.setState.mockImplementation(() => new Promise(() => {}));

    handle.stop();
    control({ type: 'StartTask', taskId: 't-1', ownerId: 'alice' });

    await vi.waitFor(() => expect(ran).toBe(true));
    expect(pubnub.unsubscribe).not.toHaveBeenCalled();
  });

  it('drains and leaves once when stop() is called again', async () => {
    mockBackend({ instanceChannel: INSTANCE_CHANNEL });
    const { pubnub } = controlPubNub();
    const handle = await start(pubnub);
    await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));

    const first = handle.stopAndWait();
    const second = handle.stopAndWait();
    await Promise.all([first, second]);

    expect(second).toBe(first);
    expect(states(pubnub).filter((state) => state.status === 'draining')).toHaveLength(1);
    expect(pubnub.unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('leaves the channel when the draining state never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      mockBackend({ instanceChannel: INSTANCE_CHANNEL });
      const { pubnub } = controlPubNub();
      const handle = await start(pubnub);
      await vi.waitFor(() => expect(lastState(pubnub)).toMatchObject({ status: 'offered' }));
      pubnub.setState.mockImplementation(() => new Promise(() => {}));

      handle.stop();
      await vi.advanceTimersByTimeAsync(1_999);
      expect(pubnub.unsubscribe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, INSTANCE_CHANNEL] });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['serves tasks only', {}],
    ['brings its own instanceId', { instanceId: 'AG-echo_agent-own', onExchange: () => ({}) }],
  ])('carries no session keys for an instance that %s', async (_name, extra) => {
    // Neither gets a renewable token or an instance channel from a real backend.
    mockBackend({});
    const { pubnub } = controlPubNub();
    const handle = await startAgentInstance({
      pubnub: pubnub as never,
      agentName: 'echo_agent',
      card: makeTestCard(),
      baseUrl: 'http://backend.test',
      handler: async () => ({}),
      ...extra,
    });
    await vi.waitFor(() => expect(lastState(pubnub)).toBeDefined());

    void handle.stop();
    expect(pubnub.unsubscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL] });
    for (const [{ state }] of pubnub.setState.mock.calls as unknown as Array<[{ state: object }]>) {
      expect(state).not.toHaveProperty('status');
      expect(state).not.toHaveProperty('sessions');
    }
  });
});
