import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  BlocksClient,
  SessionBackpressureError,
  SessionError,
  SessionFailedError,
  SessionAgentBusyError,
  SessionNoRouteError,
  SessionPaidAgentError,
  SessionNotFoundError,
  SessionsDisabledError,
  type AuthProvider,
  type OpenSessionOptions,
} from '../src/index.js';

interface FakePubNub {
  config: { userId: string };
  listeners: Array<{ message?: (e: unknown) => void; status?: (s: unknown) => void }>;
  setToken: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
  publish: ReturnType<typeof vi.fn>;
  reconnect: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  fetchMessages: ReturnType<typeof vi.fn>;
  downloadFile: ReturnType<typeof vi.fn>;
}

const pubnubs: FakePubNub[] = [];
/** History pages the next fakes answer, in order (an Error is thrown); empty once used. */
const historyPages: unknown[] = [];

vi.mock('pubnub', () => ({
  default: vi.fn().mockImplementation((config: { userId: string }) => {
    const fake: FakePubNub = {
      config,
      listeners: [],
      setToken: vi.fn(),
      subscribe: vi.fn(),
      publish: vi.fn(async () => ({ timetoken: '1' })),
      reconnect: vi.fn(),
      destroy: vi.fn(),
      fetchMessages: vi.fn(async () => {
        const next = historyPages.shift();
        if (next instanceof Error) throw next;
        return next ?? { channels: {} };
      }),
      downloadFile: vi.fn(),
    };
    pubnubs.push(fake);
    return {
      ...fake,
      addListener: (l: FakePubNub['listeners'][number]) => fake.listeners.push(l),
      removeListener: vi.fn(),
      unsubscribeAll: vi.fn(),
    };
  }),
}));

vi.mock('../src/runtime/cdm-config.js', () => ({
  DEFAULT_CDM_URL: 'https://cdm.test/config.json',
  fetchCdmConfig: vi.fn().mockResolvedValue({
    playground: { publishKey: 'pub-test', subscribeKey: 'sub-test' },
    network: { publishKey: 'pub-test', subscribeKey: 'sub-test' },
    api: { baseUrl: 'https://api.test' },
  }),
}));

const OPENED = {
  sessionId: 'ses1',
  sessionChannel: 'sess.rt1.ses1',
  pamToken: 'pam-token',
  ttlMinutes: 60,
  consumerTransportUuid: 'consumer-uuid',
  providerTransportUuid: 'provider-uuid',
  backendTransportUuid: 'backend-uuid',
};

const authProvider: AuthProvider = {
  getAuthHeader: () => 'Bearer consumer-jwt',
  onAuthFailure: async () => false,
};

let fetchMock: ReturnType<typeof vi.fn>;
let openResponse: (init?: RequestInit) => Response | Promise<Response>;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const createClient = (auth: AuthProvider = authProvider) =>
  BlocksClient.create({
    billingMode: 'free',
    // Explicit, so BLOCKS_* env in CI cannot redirect the client.
    baseUrl: 'https://api.test',
    subscribeKey: 'sub-test',
    publishKey: 'pub-test',
    authProvider: auth,
    rpcHeaders: { 'X-CSRF-Token': 'csrf' },
  });

const latest = () => pubnubs[pubnubs.length - 1];
const flush = () => new Promise((r) => setTimeout(r, 0));

function connect(pn = latest()) {
  for (const l of pn.listeners) l.status?.({ category: 'PNConnectedCategory' });
}

function deliver(publisher: string, message: Record<string, unknown>, timetoken?: string, pn = latest()) {
  for (const l of pn.listeners) {
    l.message?.({ channel: OPENED.sessionChannel, publisher, timetoken, message });
  }
}

const envelope = (fields: Record<string, unknown>) => ({
  protocolVersion: '2026-05-01',
  sessionId: OPENED.sessionId,
  ...fields,
});

const timetokenOf = (seq: number) => String(17000000000000000n + BigInt(seq));

let providerSeq = 0;
function fromProvider(fields: Record<string, unknown>, pn = latest()) {
  const seq = ++providerSeq;
  deliver(OPENED.providerTransportUuid, envelope({ seq, ...fields }), timetokenOf(seq), pn);
}

/** A backend notice carries no `seq` unless `fields` gives one, as a managed session's `seq: 0` does. */
function fromBackend(fields: Record<string, unknown>, pn = latest()) {
  deliver(OPENED.backendTransportUuid, envelope(fields), undefined, pn);
}

const providerMessage = (seq: number, fields: Record<string, unknown>) => ({
  timetoken: timetokenOf(seq),
  uuid: OPENED.providerTransportUuid,
  message: envelope({ seq, ...fields }),
});

const onlyOpenRequested = () =>
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://api.test/api/v1/sessions']);

const published = (pn = latest()) =>
  pn.publish.mock.calls.map(([p]) => (p as { message: Record<string, unknown> }).message);

/** Opens a session through the provider's `session_ready`. */
async function openReady(client: BlocksClient, options?: OpenSessionOptions) {
  const opening = client.openSession('echo-agent', options);
  await flush();
  connect();
  await flush();
  fromProvider({ type: 'session_ready' });
  return opening;
}

/** An open request that never answers, failing only when its signal aborts, as fetch does. */
const hangingOpen = (init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('aborted', 'AbortError')),
    ),
  );

beforeEach(() => {
  pubnubs.length = 0;
  historyPages.length = 0;
  providerSeq = 0;
  openResponse = () => json(201, OPENED);
  fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    url.endsWith('/api/v1/sessions') ? openResponse(init) : new Response(null, { status: 204 }),
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('BlocksClient.openSession', () => {
  it('opens on the backend, connects as the issued UUID, and publishes nothing before the instance is ready', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent', { idempotencyKey: 'k1' });
    await flush();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.test/api/v1/sessions');
    // Bearer transport: a same-origin browser must not attach the dashboard cookie.
    expect(init.credentials).toBe('omit');
    expect(JSON.parse(init.body as string)).toEqual({
      agentName: 'echo-agent',
      capabilities: ['managed'],
      idempotencyKey: 'k1',
    });
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer consumer-jwt',
      'Blocks-Protocol-Version': '2026-05-01',
      'X-CSRF-Token': 'csrf',
    });

    const pn = latest();
    expect(pn.config.userId).toBe(OPENED.consumerTransportUuid);
    expect(pn.setToken).toHaveBeenCalledWith(OPENED.pamToken);
    expect(pn.subscribe).toHaveBeenCalledWith({ channels: [OPENED.sessionChannel] });
    expect(pn.fetchMessages).not.toHaveBeenCalled();

    connect();
    await flush();
    expect(pn.fetchMessages).toHaveBeenCalledTimes(1);
    expect(pn.fetchMessages.mock.calls[0][0]).toMatchObject({ channels: [OPENED.sessionChannel] });

    let resolved = false;
    void opening.then(() => (resolved = true));
    await flush();
    expect(resolved).toBe(false);

    fromProvider({ type: 'session_ready' });
    const session = await opening;
    expect(session.sessionId).toBe(OPENED.sessionId);
    expect(session.state).toBe('ready');
    expect(pn.publish).not.toHaveBeenCalled();
    onlyOpenRequested();
  });

  it('opens on a session_ready the instance published before the subscription connected', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    latest().fetchMessages.mockResolvedValueOnce({
      channels: { [OPENED.sessionChannel]: [providerMessage(1, { type: 'session_ready' })] },
    });
    providerSeq = 1;

    connect();

    await expect(opening).resolves.toMatchObject({ state: 'ready' });
  });

  it('still opens on a live session_ready when the History read at open fails', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    latest().fetchMessages.mockRejectedValueOnce(new Error('history 503'));
    connect();
    await flush();

    fromProvider({ type: 'session_ready' });

    await expect(opening).resolves.toMatchObject({ state: 'ready' });
  });

  it.each([
    [404, 'SESSIONS_DISABLED', SessionsDisabledError],
    [422, 'SESSION_PAID_AGENT_UNSUPPORTED', SessionPaidAgentError],
    [503, 'SESSION_NO_ROUTE', SessionNoRouteError],
    [422, 'SESSION_E2E_UNSUPPORTED', SessionError],
    [503, 'SESSION_POLICY_UNAVAILABLE', SessionError],
  ])('rejects HTTP %i %s with its typed SessionError', async (status, code, ErrorClass) => {
    openResponse = () => json(status, { error: 'refused', code });
    const client = await createClient();
    const err = await client.openSession('echo-agent').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ErrorClass);
    expect(err).toBeInstanceOf(SessionError);
    expect((err as SessionError).code).toBe(code);
    expect(pubnubs).toHaveLength(0);
  });

  describe('an open every instance is too full to take', () => {
    const busy = () => json(503, { error: 'full', code: 'SESSION_AGENT_BUSY' });
    const opens = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/sessions')).length;

    it('retries after about 1, 2 and 4 s, then rejects with SessionAgentBusyError', async () => {
      vi.useFakeTimers();
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      onTestFinished(() => random.mockRestore());
      openResponse = busy;
      const client = await createClient();
      const err = client.openSession('echo-agent', { readyTimeoutMs: 60_000 }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(0);
      expect(opens()).toBe(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(opens()).toBe(2);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(opens()).toBe(3);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(opens()).toBe(4);

      expect(await err).toBeInstanceOf(SessionAgentBusyError);
      expect(pubnubs).toHaveLength(0);
    });

    it('opens once an instance has room', async () => {
      vi.useFakeTimers();
      let answers = 0;
      openResponse = () => (answers++ === 0 ? busy() : json(201, OPENED));
      const client = await createClient();
      const opening = client.openSession('echo-agent', { readyTimeoutMs: 60_000 });

      await vi.advanceTimersByTimeAsync(1_300);
      expect(opens()).toBe(2);
      connect();
      await vi.advanceTimersByTimeAsync(0);
      fromProvider({ type: 'session_ready' });

      await expect(opening).resolves.toMatchObject({ state: 'ready' });
    });

    it('does not wait past the ready deadline for another try', async () => {
      vi.useFakeTimers();
      openResponse = busy;
      const client = await createClient();
      const err = client.openSession('echo-agent', { readyTimeoutMs: 1_500 }).catch((e: unknown) => e);

      await vi.advanceTimersByTimeAsync(1_500);

      expect(await err).toBeInstanceOf(SessionAgentBusyError);
      expect(opens()).toBe(2);
    });
  });

  it('rejects with SessionFailedError when the session fails before it is ready, and releases the client', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    connect();
    await flush();
    fromBackend({ type: 'session_end', state: 'failed', reason: 'provider_at_capacity' });

    const err = await opening.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionFailedError);
    expect((err as SessionError).code).toBe('provider_at_capacity');
    expect(latest().destroy).toHaveBeenCalled();
    expect(published()).toEqual([]);
  });

  it('rejects with the real failure when the session fails in the tick it became ready', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    connect();
    await flush();

    fromProvider({ type: 'session_ready' });
    fromBackend({ type: 'session_end', state: 'failed', reason: 'route_lost' });

    const err = await opening.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SessionFailedError);
    expect((err as SessionError).code).toBe('route_lost');
  });

  it('cancels the session when the provider is not ready in time', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent', { readyTimeoutMs: 50 });
    await flush();
    connect();

    await expect(opening).rejects.toThrow(/not ready within 50 ms/);
    await flush();
    expect(published()).toEqual([
      expect.objectContaining({ type: 'session_close', sessionId: OPENED.sessionId, seq: 1 }),
    ]);
    expect(latest().destroy).toHaveBeenCalled();
    onlyOpenRequested();
  });

  it('accepts readyTimeoutMs at its 2-minute ceiling and asks the backend', async () => {
    const client = await createClient();

    const opening = client.openSession('echo-agent', { readyTimeoutMs: 120_000 });
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    client.destroy();
    await opening.catch(() => {});
  });

  it.each<unknown>([0, 120_001, Number.NaN, true, '1000'])(
    'refuses readyTimeoutMs %s before asking the backend for a session',
    async (readyTimeoutMs) => {
      const client = await createClient();

      await expect(
        client.openSession('echo-agent', { readyTimeoutMs: readyTimeoutMs as number }),
      ).rejects.toBeInstanceOf(
        RangeError,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each<unknown>([0, 2_592_000_001, Number.NaN, '1000'])(
    'refuses idleTimeoutMs %s before asking the backend for a session',
    async (idleTimeoutMs) => {
      const client = await createClient();

      await expect(
        client.openSession('echo-agent', { idleTimeoutMs: idleTimeoutMs as number }),
      ).rejects.toBeInstanceOf(RangeError);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it('closes a session that sends nothing once idleTimeoutMs passes', async () => {
    const client = await createClient();
    const session = await openReady(client, { idleTimeoutMs: 40 });

    await vi.waitFor(() =>
      expect(published().filter((m) => m.type === 'session_close')).toHaveLength(1),
    );
    expect(published().filter((m) => m.type === 'exchange')).toEqual([]);
    expect(session.state).toBe('closing');
    client.destroy();
  });

  it('closes a session idle past idleTimeoutMs, counting from its last outcome', async () => {
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const client = await createClient();
    const session = await openReady(client, { idleTimeoutMs: 60 });
    const exchange = session.send('hi');
    const closesSent = () => published().filter((m) => m.type === 'session_close');

    await wait(90);
    expect(closesSent()).toEqual([]);
    fromProvider({ type: 'exchange_outcome', exchangeId: exchange.exchangeId, state: 'completed' });
    await wait(30);
    expect(closesSent()).toEqual([]);

    await vi.waitFor(() => expect(closesSent()).toHaveLength(1));
    expect(session.state).toBe('closing');
    client.destroy();
  });

  it('counts the open request against readyTimeoutMs', async () => {
    openResponse = hangingOpen;
    const client = await createClient();

    await expect(client.openSession('echo-agent', { readyTimeoutMs: 50 })).rejects.toMatchObject({
      code: 'session_canceled',
      message: expect.stringMatching(/not ready within 50 ms/),
    });
    expect(pubnubs).toHaveLength(0);
  });

  it('counts a stalled credential refresh against readyTimeoutMs', async () => {
    const client = await BlocksClient.create({
      billingMode: 'free',
      baseUrl: 'https://api.test',
      subscribeKey: 'sub-test',
      publishKey: 'pub-test',
      authProvider: { ...authProvider, ensureReady: () => new Promise<void>(() => {}) },
    });

    await expect(client.openSession('echo-agent', { readyTimeoutMs: 50 })).rejects.toMatchObject({
      code: 'session_canceled',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits 10 s for the session_close of an unready open to publish, then lets go', async () => {
    vi.useFakeTimers();
    const client = await createClient();
    const opening = client.openSession('echo-agent', { readyTimeoutMs: 50 });
    const rejected = expect(opening).rejects.toThrow(/not ready within 50 ms/);
    await vi.advanceTimersByTimeAsync(0);
    latest().publish.mockImplementation(() => new Promise(() => {}));
    connect();

    await vi.advanceTimersByTimeAsync(50);
    await rejected;
    expect(published().map((m) => m.type)).toEqual(['session_close']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(latest().destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(latest().destroy).toHaveBeenCalled();
  });

  it('keeps the SDK credential when a caller header differs only in case', async () => {
    const client = await BlocksClient.create({
      billingMode: 'free',
      baseUrl: 'https://api.test',
      subscribeKey: 'sub-test',
      publishKey: 'pub-test',
      authProvider,
      rpcHeaders: { authorization: 'Bearer other', 'blocks-protocol-version': '1999-01-01' },
    });
    void client.openSession('echo-agent');
    await flush();

    const headers = (fetchMock.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(new Headers(headers).get('authorization')).toBe('Bearer consumer-jwt');
    expect(new Headers(headers).get('blocks-protocol-version')).toBe('2026-05-01');
  });

  it('refuses to create a client without exactly one credential', async () => {
    await expect(BlocksClient.create({ billingMode: 'free' })).rejects.toThrow(/exactly one/);
    await expect(
      BlocksClient.create({ billingMode: 'free', apiKey: 'bk_x', authProvider }),
    ).rejects.toThrow(/exactly one/);
  });
});

describe('A replayed open', () => {
  const replayed = (state: string) => () => json(200, { ...OPENED, idempotent: true, state });

  // The backend answers an ended session with SESSION_NOT_FOUND; a terminal replay is refused too.
  it.each(['ready', 'closing', 'closed', 'failed', 'canceled'])(
    'refuses a replay of a %s session at once, leaves it alone and frees the key',
    async (state) => {
      openResponse = replayed(state);
      const client = await createClient();
      const opens = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/sessions'));

      await expect(client.openSession('echo-agent', { idempotencyKey: 'k1' })).rejects.toMatchObject({
        code: 'session_already_open',
      });
      expect(pubnubs).toHaveLength(0);
      expect(
        fetchMock.mock.calls.filter(([url]) => String(url).includes('/beacons')),
      ).toHaveLength(0);
      await expect(client.openSession('echo-agent', { idempotencyKey: 'k1' })).rejects.toMatchObject({
        code: 'session_already_open',
      });
      expect(opens()).toHaveLength(2);
      client.destroy();
    },
  );

  it('refuses a second open under a key while its session is held here, sending nothing', async () => {
    const client = await createClient();
    const opens = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/sessions'));
    const again = () => client.openSession('echo-agent', { idempotencyKey: 'k1' });
    const first = again();

    await expect(again()).rejects.toMatchObject({ code: 'session_already_open' });
    await flush();
    connect();
    await flush();
    fromProvider({ type: 'session_ready' });
    const session = await first;
    await expect(again()).rejects.toMatchObject({ code: 'session_already_open' });
    expect(opens()).toHaveLength(1);

    const closing = session.close();
    await flush();
    fromProvider({ type: 'session_end', state: 'closed', reason: 'consumer_closed' });
    await closing;
    void again().catch(() => {});
    await flush();
    expect(opens()).toHaveLength(2);
    client.destroy();
  });

  it('keeps a key held while a session that failed to open is still tearing down', async () => {
    vi.useFakeTimers();
    const client = await createClient();
    const opens = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/sessions'));
    const again = () => client.openSession('echo-agent', { idempotencyKey: 'k1', readyTimeoutMs: 50 });
    const rejected = expect(again()).rejects.toThrow(/not ready within 50 ms/);
    await vi.advanceTimersByTimeAsync(0);
    latest().publish.mockImplementation(() => new Promise(() => {}));
    connect();
    await vi.advanceTimersByTimeAsync(50);
    await rejected;

    await expect(again()).rejects.toMatchObject({ code: 'session_already_open' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(latest().destroy).toHaveBeenCalled();
    void again().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(opens()).toHaveLength(2);
    client.destroy();
  });

  it('answers session_canceled, not session_already_open, once the client is destroyed', async () => {
    openResponse = hangingOpen;
    const client = await createClient();
    const first = client.openSession('echo-agent', { idempotencyKey: 'k1' }).catch((e) => e);
    client.destroy();

    await expect(client.openSession('echo-agent', { idempotencyKey: 'k1' })).rejects.toMatchObject({
      code: 'session_canceled',
    });
    await first;
  });

  it('keeps a key held until an abandoned open request settles', async () => {
    let answer = (_: Response) => {};
    openResponse = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const client = await createClient();
    const opens = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/v1/sessions'));
    const again = () => client.openSession('echo-agent', { idempotencyKey: 'k1', readyTimeoutMs: 20 });
    await expect(again()).rejects.toMatchObject({ code: 'session_canceled' });

    await expect(again()).rejects.toMatchObject({ code: 'session_already_open' });
    answer(json(201, OPENED));
    await flush();
    await flush();
    void again().catch(() => {});
    await flush();
    expect(opens()).toHaveLength(2);
    client.destroy();
  });

  it('leaves alone a replay that answers after its open was abandoned, closing nothing', async () => {
    let answer = (_: Response) => {};
    openResponse = () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      });
    const client = await createClient();
    const opening = client.openSession('echo-agent', { idempotencyKey: 'k1', readyTimeoutMs: 20 });
    await expect(opening).rejects.toBeDefined();

    answer(json(200, { ...OPENED, idempotent: true, state: 'ready' }));
    await flush();
    await flush();

    expect(pubnubs).toHaveLength(0);
    onlyOpenRequested();
    client.destroy();
  });

  it.each([
    ['a non-boolean idempotent', { idempotent: 'true', state: 'ready' }],
    ['a replay without a known state', { idempotent: true, state: 'paused' }],
  ])('refuses an open response with %s', async (_name, fields) => {
    openResponse = () => json(200, { ...OPENED, ...fields });
    const client = await createClient();

    await expect(client.openSession('echo-agent', { idempotencyKey: 'k1' })).rejects.toThrow(
      /invalid session/,
    );
    expect(pubnubs).toHaveLength(0);
    client.destroy();
  });

  it.each([
    ['a replay of a session that never reached ready', { idempotent: true, state: 'open' }],
    ['an explicit first open', { idempotent: false }],
  ])('opens normally on %s', async (_name, fields) => {
    openResponse = () => json(200, { ...OPENED, ...fields });
    const client = await createClient();

    const session = await openReady(client, { idempotencyKey: 'k1' });

    expect(session.state).toBe('ready');
    expect(latest().subscribe).toHaveBeenCalledWith({ channels: [OPENED.sessionChannel] });
    client.destroy();
  });

  it('refuses call() on a replay of a ready session, sending nothing', async () => {
    openResponse = replayed('ready');
    const client = await createClient();

    await expect(client.call('echo-agent', 'hi', { idempotencyKey: 'k1' })).rejects.toMatchObject({
      code: 'session_already_open',
    });
    expect(pubnubs).toHaveLength(0);
    client.destroy();
  });
});

describe('Session exchanges', () => {
  it('publishes each exchange with the next seq and resolves its outcome with every artifact', async () => {
    const session = await openReady(await createClient());
    const exchange = session.send('hello');
    await flush();
    expect(published()[0]).toMatchObject({
      type: 'exchange',
      seq: 1,
      exchangeId: exchange.exchangeId,
      requestParts: [{ partId: 'text', text: 'hello' }],
    });

    const progress: unknown[] = [];
    exchange.onProgress((p) => progress.push(p));
    const artifact = { kind: 'inline', data: 'aGk=', mimeType: 'text/plain' };
    fromProvider({
      type: 'exchange_progress',
      exchangeId: exchange.exchangeId,
      message: 'working',
    });
    fromProvider({
      type: 'exchange_artifact',
      exchangeId: exchange.exchangeId,
      artifactRef: artifact,
    });

    const late: unknown[] = [];
    exchange.onArtifact((ref) => late.push(ref));
    expect(late).toEqual([artifact]);

    fromProvider({ type: 'exchange_outcome', exchangeId: exchange.exchangeId, state: 'completed' });
    await expect(exchange.waitForOutcome()).resolves.toEqual({
      exchangeId: exchange.exchangeId,
      state: 'completed',
      artifacts: [artifact],
    });
    expect(progress).toEqual([{ exchangeId: exchange.exchangeId, message: 'working' }]);
  });

  it('names the parent exchange on the open and on every exchange of a session opened from one', async () => {
    const client = await createClient();
    const parent = { sessionId: 'root-s', exchangeId: 'root-ex', instanceId: 'AG-a-1' };
    const opening = client.sessionsFor(parent).openSession('echo-agent');
    await flush();
    connect();
    await flush();
    fromProvider({ type: 'session_ready' });
    const session = await opening;
    session.send('hello');
    await flush();

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ agentName: 'echo-agent', parent });
    expect(published()[0]).toMatchObject({
      type: 'exchange',
      parent: { sessionId: 'root-s', exchangeId: 'root-ex' },
    });
  });

  it('throws SessionBackpressureError on a ninth pending exchange without publishing it', async () => {
    const session = await openReady(await createClient());
    const exchanges = Array.from({ length: 8 }, (_, i) => session.send(`m${i}`));
    await flush();
    const publishes = latest().publish.mock.calls.length;

    expect(() => session.send('m8')).toThrow(SessionBackpressureError);
    await flush();
    expect(latest().publish.mock.calls.length).toBe(publishes);

    fromProvider({
      type: 'exchange_outcome',
      exchangeId: exchanges[0].exchangeId,
      state: 'completed',
    });
    expect(() => session.send('m8')).not.toThrow();
  });

  it('settles an unsettled exchange canceled when close() completes', async () => {
    const session = await openReady(await createClient());
    const exchange = session.send('hello');
    const closing = session.close();
    await flush();
    expect(session.state).toBe('closing');
    expect(published().at(-1)).toMatchObject({ type: 'session_close', seq: 2 });

    fromProvider({ type: 'session_end', state: 'closed', reason: 'consumer_closed' });
    await closing;
    await expect(exchange.waitForOutcome()).resolves.toMatchObject({ state: 'canceled' });
    expect(session.state).toBe('closed');
    expect(latest().destroy).toHaveBeenCalledTimes(1);
    onlyOpenRequested();
    await session.close();
    expect(published().filter((m) => m.type === 'session_close')).toHaveLength(1);
  });

  it('refuses a send made right after close()', async () => {
    const session = await openReady(await createClient());

    void session.close();

    expect(() => session.send('late')).toThrow(SessionError);
    await flush();
    expect(published().map((m) => m.type)).toEqual(['session_close']);
  });

  it('publishes one session_close when a state callback closes the session again', async () => {
    const session = await openReady(await createClient());
    session.onStateChange((state) => {
      if (state === 'closing') void session.close();
    });

    const closing = session.close();
    await flush();
    fromProvider({ type: 'session_end', state: 'closed', reason: 'consumer_closed' });
    await closing;

    expect(published().filter((m) => m.type === 'session_close')).toHaveLength(1);
  });

  it("ends the session locally when the instance's session_end does not arrive within 10 s", async () => {
    const session = await openReady(await createClient());
    vi.useFakeTimers();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(10_000 - 1);
    expect(session.state).toBe('closing');
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(session.state).toBe('closed');
    expect(latest().destroy).toHaveBeenCalled();
  });

  it.each([
    ['the backend, with no seq', fromBackend],
    ['the instance', fromProvider],
  ])('fails the session on a failed session_end from %s, once, with its reason', async (_, from) => {
    const session = await openReady(await createClient());
    const states: string[] = [];
    session.onStateChange((s) => states.push(s));
    const exchange = session.send('hello');

    from({ type: 'session_end', state: 'failed', reason: 'route_lost' });
    from({ type: 'session_end', state: 'failed', reason: 'route_lost' });
    await flush();

    expect(states).toEqual(['failed']);
    await expect(exchange.waitForOutcome()).resolves.toMatchObject({
      state: 'failed',
      error: 'route_lost',
    });
    expect(latest().destroy).toHaveBeenCalled();
    expect(() => session.send('again')).toThrow(SessionError);
  });

  it('ignores a session_end published by anyone but the instance', async () => {
    const session = await openReady(await createClient());
    const spoofed = envelope({ type: 'session_end', state: 'failed', reason: 'spoofed', seq: 2 });
    for (const publisher of [OPENED.consumerTransportUuid, 'stranger-uuid']) {
      deliver(publisher, spoofed, timetokenOf(2));
    }
    await flush();
    expect(session.state).toBe('ready');

    fromProvider({ type: 'session_end', state: 'closed', reason: 'provider_closed' });

    expect(session.state).toBe('closed');
  });

  it('calls no backend route but the open across three exchanges, a reconnect and close', async () => {
    const client = await createClient();
    const session = await openReady(client);
    const [first, second, third] = ['one', 'two', 'three'].map((text) => session.send(text));
    await flush();
    fromProvider({ type: 'exchange_outcome', exchangeId: first.exchangeId, state: 'completed' });
    fromProvider({ type: 'exchange_outcome', exchangeId: second.exchangeId, state: 'completed' });
    // The third outcome is lost live; the reconnect's History replay brings it.
    latest().fetchMessages.mockResolvedValue({
      channels: {
        [OPENED.sessionChannel]: [
          providerMessage(4, { type: 'exchange_outcome', exchangeId: third.exchangeId, state: 'completed' }),
        ],
      },
    });
    providerSeq = 4;
    for (const l of latest().listeners) l.status?.({ category: 'PNReconnectedCategory' });

    for (const exchange of [first, second, third]) {
      await expect(exchange.waitForOutcome(1_000)).resolves.toMatchObject({ state: 'completed' });
    }
    const closing = session.close();
    await flush();
    fromProvider({ type: 'session_end', state: 'closed', reason: 'consumer_closed' });
    await closing;

    expect(session.state).toBe('closed');
    onlyOpenRequested();
  });
});

describe('BlocksClient.call', () => {
  it('sends the input as the first exchange once the instance is ready, returns the outcome, and closes', async () => {
    const client = await createClient();
    const calling = client.call('echo-agent', 'hi');
    await flush();
    connect();
    await flush();
    expect(published()).toEqual([]);

    fromProvider({ type: 'session_ready' });
    await flush();
    const [first] = published();
    expect(first).toMatchObject({
      type: 'exchange',
      seq: 1,
      requestParts: [{ partId: 'text', text: 'hi' }],
    });
    const exchangeId = first.exchangeId as string;
    fromProvider({ type: 'exchange_outcome', exchangeId, state: 'completed' });
    await flush();
    fromProvider({ type: 'session_end', state: 'closed', reason: 'consumer_closed' });

    await expect(calling).resolves.toEqual({ exchangeId, state: 'completed', artifacts: [] });
    expect(published().map((m) => m.type)).toEqual(['exchange', 'session_close']);
    expect(latest().destroy).toHaveBeenCalled();
    onlyOpenRequested();
  });

  it('rejects input it cannot send before opening anything on the backend', async () => {
    const client = await createClient();
    await expect(client.call('echo-agent', 42 as never)).rejects.toThrow(TypeError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pubnubs).toHaveLength(0);
  });
});

describe('session file parts', () => {
  const fileRef = {
    kind: 'file',
    channel: OPENED.sessionChannel,
    fileId: 'f1',
    fileName: 'big.bin',
    mimeType: 'application/pdf',
    size: 40_000,
  };
  const uploadsAnswer = (release?: Promise<void>) => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/sessions')) return openResponse(init);
      if (url.endsWith('/request-upload')) {
        return json(200, { uploadId: 'u1', uploadUrl: 'https://s3.test/up', formFields: [] });
      }
      if (url.endsWith('/confirm-upload')) {
        await release;
        return json(200, { uploadId: 'u1', artifactRef: fileRef });
      }
      return new Response(null, { status: 204 });
    });
  };
  const requestUploadBody = () => {
    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/request-upload'));
    return call && JSON.parse((call[1] as RequestInit).body as string);
  };

  it('uploads a part over the inline limit into the session and sends its reference in the exchange', async () => {
    uploadsAnswer();
    const session = await openReady(await createClient());
    const exchange = session.send([
      { partId: 'doc', file: new Uint8Array(40_000), fileName: 'big.bin', contentType: 'application/pdf' },
    ]);
    await vi.waitFor(() => expect(published()).toHaveLength(1));

    expect(requestUploadBody()).toEqual({
      role: 'session-input',
      sessionId: OPENED.sessionId,
      exchangeId: exchange.exchangeId,
      fileName: 'big.bin',
      fileSize: 40_000,
      mimeType: 'application/pdf',
    });
    expect(published()[0]).toMatchObject({
      type: 'exchange',
      exchangeId: exchange.exchangeId,
      requestParts: [{ partId: 'doc', contentType: 'application/pdf', artifactRef: fileRef }],
    });
    expect(published()[0].requestParts).toEqual([
      { partId: 'doc', contentType: 'application/pdf', artifactRef: fileRef },
    ]);
  });

  it('inlines a part at or under the limit without calling the backend', async () => {
    const session = await openReady(await createClient());
    session.send([{ partId: 'doc', file: new Uint8Array([1, 2, 3]), fileName: 'a.bin' }]);
    await vi.waitFor(() => expect(published()).toHaveLength(1));
    expect(published()[0].requestParts).toEqual([
      {
        partId: 'doc',
        artifactRef: expect.objectContaining({ kind: 'inline', data: 'AQID', fileName: 'a.bin' }),
      },
    ]);
    expect(requestUploadBody()).toBeUndefined();
  });

  it('publishes a text sent after a file exchange only after it, in seq order', async () => {
    let release!: () => void;
    uploadsAnswer(new Promise<void>((r) => (release = r)));
    const session = await openReady(await createClient());
    const withFile = session.send([{ partId: 'doc', file: new Uint8Array(40_000), fileName: 'big.bin' }]);
    const text = session.send('after');
    await flush();
    expect(published()).toEqual([]);

    release();
    await vi.waitFor(() => expect(published()).toHaveLength(2));
    expect(published().map((m) => [m.exchangeId, m.seq])).toEqual([
      [withFile.exchangeId, 1],
      [text.exchangeId, 2],
    ]);
  });

  it('cancels an exchange still waiting on an upload locally, and never sends it or the one queued behind it', async () => {
    let release!: () => void;
    uploadsAnswer(new Promise<void>((r) => (release = r)));
    const session = await openReady(await createClient());
    const withFile = session.send([{ partId: 'doc', file: new Uint8Array(40_000), fileName: 'big.bin' }]);
    const queued = session.send('after');
    const kept = session.send('kept');
    await withFile.cancel();
    await queued.cancel();
    await expect(withFile.waitForOutcome()).resolves.toMatchObject({ state: 'canceled' });
    await expect(queued.waitForOutcome()).resolves.toMatchObject({ state: 'canceled' });

    release();
    await vi.waitFor(() => expect(published()).toHaveLength(1));
    await flush();
    expect(published()).toEqual([
      expect.objectContaining({ type: 'exchange', exchangeId: kept.exchangeId, seq: 1 }),
    ]);
  });

  it('aborts the upload of a canceled exchange, and never uploads a canceled one queued behind it', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/sessions')) return openResponse(init);
      if (url.endsWith('/request-upload')) {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        );
      }
      return new Response(null, { status: 204 });
    });
    const session = await openReady(await createClient());
    const first = session.send([{ partId: 'doc', file: new Uint8Array(40_000), fileName: 'a.bin' }]);
    const second = session.send([{ partId: 'doc', file: new Uint8Array(40_000), fileName: 'b.bin' }]);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    await second.cancel();
    await first.cancel();
    expect(signals[0].aborted).toBe(true);
    await flush();
    await flush();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/request-upload'))).toHaveLength(1);
    expect(published()).toEqual([]);
  });

  it('fails the exchange when its upload is refused, and still sends the next one', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/v1/sessions')) return openResponse(init);
      if (url.endsWith('/request-upload')) return json(404, { code: 'SESSION_NOT_FOUND' });
      return new Response(null, { status: 204 });
    });
    const session = await openReady(await createClient());
    const withFile = session.send([{ partId: 'doc', file: new Uint8Array(40_000), fileName: 'big.bin' }]);
    const text = session.send('after');
    await expect(withFile.waitForOutcome()).resolves.toMatchObject({
      state: 'failed',
      error: 'publish_failed',
    });
    await vi.waitFor(() => expect(published()).toHaveLength(1));
    expect(published()[0]).toMatchObject({ exchangeId: text.exchangeId, seq: 1 });
  });

  it('downloads a file reference with the session client', async () => {
    const session = await openReady(await createClient());
    const { downloadFile } = latest();
    downloadFile.mockResolvedValue({ data: new Uint8Array([9, 8, 7]) });
    await expect(session.downloadArtifact(fileRef as never)).resolves.toEqual(new Uint8Array([9, 8, 7]));
    expect(downloadFile).toHaveBeenCalledWith({
      channel: OPENED.sessionChannel,
      id: 'f1',
      name: 'big.bin',
    });
  });
});

describe('BlocksClient.destroy', () => {
    function expectClosedOnChannel() {
    expect(pubnubs).toHaveLength(1);
    const pn = latest();
    expect(pn.config.userId).toBe(OPENED.consumerTransportUuid);
    expect(pn.setToken).toHaveBeenCalledWith(OPENED.pamToken);
    expect(pn.subscribe).not.toHaveBeenCalled();
    expect(pn.publish).toHaveBeenCalledWith(
      expect.objectContaining({ channel: OPENED.sessionChannel, storeInHistory: true }),
    );
    expect(published(pn)).toEqual([
      expect.objectContaining({ type: 'session_close', sessionId: OPENED.sessionId, seq: 1 }),
    ]);
    expect(pn.destroy).toHaveBeenCalled();
    onlyOpenRequested();
  }

  it('rejects an open whose session_ready arrives while destroy() is closing it', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    connect();
    await flush();
    latest().publish.mockImplementationOnce(() => new Promise(() => {}));

    client.destroy();
    await flush();
    fromProvider({ type: 'session_ready' });

    await expect(opening).rejects.toMatchObject({ code: 'session_canceled' });
  });

  it('closes a session still subscribing on its channel, so the instance frees its seat, and calls no backend route', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();

    client.destroy();

    await expect(opening).rejects.toMatchObject({ code: 'session_canceled' });
    expect(published()).toEqual([expect.objectContaining({ type: 'session_close', seq: 1 })]);
    expect(latest().destroy).toHaveBeenCalled();
    onlyOpenRequested();
  });

  it('continues after the seqs an earlier holder of its creator id published, when it reopens a session', async () => {
    const replay = { ...OPENED, idempotent: true, state: 'open' };
    openResponse = () => json(200, replay);
    const client = await createClient();
    const opening = client.openSession('echo-agent', { idempotencyKey: 'k' });
    await flush();
    latest().fetchMessages.mockResolvedValueOnce({
      channels: {
        [OPENED.sessionChannel]: [
          { timetoken: '1', uuid: OPENED.consumerTransportUuid, message: envelope({ type: 'exchange', exchangeId: 'e1', requestParts: [], seq: 3 }) },
          { timetoken: '2', uuid: OPENED.providerTransportUuid, message: envelope({ type: 'session_ready', seq: 1 }) },
        ],
      },
    });
    connect();
    const session = await opening;

    session.send('next');
    await flush();

    expect(published().at(-1)).toMatchObject({ type: 'exchange', seq: 4 });
  });

  it('waits for the History read before it sends on a reopened session, though session_ready lands first', async () => {
    const replay = { ...OPENED, idempotent: true, state: 'open' };
    openResponse = () => json(200, replay);
    const client = await createClient();
    const opening = client.openSession('echo-agent', { idempotencyKey: 'k' });
    await flush();
    let answer!: (page: unknown) => void;
    latest().fetchMessages.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    connect();
    await flush();
    fromProvider({ type: 'session_ready' });
    let opened = false;
    void opening.then(() => (opened = true));
    await flush();
    expect(opened).toBe(false);

    answer({
      channels: {
        [OPENED.sessionChannel]: [
          { timetoken: '1', uuid: OPENED.consumerTransportUuid, message: envelope({ type: 'exchange', exchangeId: 'e1', requestParts: [], seq: 3 }) },
        ],
      },
    });
    const session = await opening;
    session.send('next');
    await flush();

    expect(published().at(-1)).toMatchObject({ type: 'exchange', seq: 4 });
  });

  it('ignores a managed-wire ending on a provider-served session', async () => {
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();
    connect();
    await flush();
    fromProvider({ type: 'session_ready' });
    const session = await opening;

    fromBackend({ type: 'session_failed', error: 'route_lost', seq: 0 });
    await flush();
    expect(session.state).toBe('ready');

    fromBackend({ type: 'session_end', state: 'failed', reason: 'route_lost' });
    await flush();
    expect(session.state).toBe('failed');
  });

  it('ends a session whose open request is still in flight', async () => {
    let answer!: (response: Response) => void;
    openResponse = () => new Promise<Response>((r) => (answer = r));
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();

    client.destroy();
    answer(json(201, OPENED));

    await expect(opening).rejects.toMatchObject({ code: 'session_canceled' });
    await flush();
    expectClosedOnChannel();
    await expect(client.openSession('echo-agent')).rejects.toMatchObject({
      code: 'session_canceled',
    });
  });

  it('closes on the channel an open abandoned at its ready deadline whose request answers late', async () => {
    let answer!: (response: Response) => void;
    openResponse = () => new Promise<Response>((r) => (answer = r));
    const client = await createClient();

    await expect(client.openSession('echo-agent', { readyTimeoutMs: 20 })).rejects.toMatchObject({
      code: 'session_canceled',
    });
    expect(pubnubs).toHaveLength(0);
    answer(json(201, OPENED));
    await flush();

    expectClosedOnChannel();
    client.destroy();
  });

  it('abandons an open request that has not answered', async () => {
    openResponse = hangingOpen;
    const client = await createClient();
    const opening = client.openSession('echo-agent');
    await flush();

    client.destroy();

    await expect(opening).rejects.toMatchObject({ code: 'session_canceled' });
    expect(pubnubs).toHaveLength(0);
  });
});

describe('Session transport failures', () => {
  it('drops a publish still queued when the session is released', async () => {
    const session = await openReady(await createClient());
    let resume!: () => void;
    latest().publish.mockImplementationOnce(() => new Promise<void>((r) => (resume = r)));
    session.send('stalled');
    const queued = session.send('queued');
    await flush();
    const calls = latest().publish.mock.calls.length;

    fromBackend({ type: 'session_end', state: 'failed', reason: 'route_lost' });
    await flush();
    resume();
    await flush();

    expect(latest().publish.mock.calls.length).toBe(calls);
    await expect(queued.waitForOutcome()).resolves.toMatchObject({ state: 'failed' });
  });

  it('settles an exchange failed when its publish fails', async () => {
    const session = await openReady(await createClient());
    latest().publish.mockRejectedValueOnce(new Error('network down'));

    const exchange = session.send('hello');

    await expect(exchange.waitForOutcome()).resolves.toMatchObject({
      state: 'failed',
      error: 'publish_failed',
    });
    expect(session.state).toBe('ready');
  });

  it.each(['policy_rejected', 'policy_unavailable'])(
    'settles an exchange the policy gate refuses failed with %s',
    async (code) => {
      const session = await openReady(await createClient());
      latest().publish.mockRejectedValueOnce(
        Object.assign(new Error('Forbidden'), {
          status: {
            statusCode: 403,
            errorData: { message: { ok: false, error: { code: 'PolicyRejected', error: code } } },
          },
        }),
      );

      const exchange = session.send('hello');

      await expect(exchange.waitForOutcome()).resolves.toMatchObject({ state: 'failed', error: code });
      expect(session.state).toBe('ready');
    },
  );
});

describe('Session token rotation', () => {
  const TOKEN_URL = 'https://api.test/api/v1/sessions/ses1/token';
  let tokenResponses: Array<() => Response | Promise<Response>>;

  const tokenCalls = () => fetchMock.mock.calls.filter(([url]) => url === TOKEN_URL);
  const deny = (pn = latest()) => {
    for (const l of pn.listeners) l.status?.({ category: 'PNAccessDeniedCategory' });
  };

  /** Faked before opening, so the rotation timer the open arms is under test control. */
  async function openWithFakeTimers() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const opening = createClient().then((client) => client.openSession('echo-agent'));
    await vi.advanceTimersByTimeAsync(0);
    connect();
    await vi.advanceTimersByTimeAsync(0);
    fromProvider({ type: 'session_ready' });
    return opening;
  }

  beforeEach(() => {
    tokenResponses = [];
    const answerOpen = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      url === TOKEN_URL
        ? (tokenResponses.shift() ?? (() => json(200, { pamToken: 'fresh', ttlMinutes: 60 })))()
        : answerOpen(url, init),
    );
  });

  it('fetches a fresh token at 80% of ttlMinutes and applies it without resubscribing', async () => {
    const session = await openWithFakeTimers();
    const pn = latest();
    tokenResponses.push(() => json(200, { pamToken: 'rotated', ttlMinutes: 10 }));

    await vi.advanceTimersByTimeAsync(48 * 60_000 - 1);
    expect(tokenCalls()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toHaveLength(1);
    expect(pn.setToken).toHaveBeenLastCalledWith('rotated');
    expect(pn.subscribe).toHaveBeenCalledTimes(1);

    // The next rotation follows the TTL the refresh answered.
    await vi.advanceTimersByTimeAsync(8 * 60_000);
    expect(tokenCalls()).toHaveLength(2);
    expect(session.state).toBe('ready');
  });

  it.each([
    ['a server error', () => json(503, { error: 'unavailable' })],
    ['rate limiting', () => json(429, { error: 'slow down' })],
  ])('retries a rotation that failed with %s, with backoff', async (_, answer) => {
    await openWithFakeTimers();
    tokenResponses.push(answer);

    await vi.advanceTimersByTimeAsync(48 * 60_000);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(tokenCalls()).toHaveLength(2);
    expect(latest().setToken).toHaveBeenLastCalledWith('fresh');
  });

  it('waits out the Retry-After of a rate-limited rotation before retrying', async () => {
    await openWithFakeTimers();
    tokenResponses.push(
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '90' },
        }),
    );

    await vi.advanceTimersByTimeAsync(48 * 60_000);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(90_000 - 1);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toHaveLength(2);
    expect(latest().setToken).toHaveBeenLastCalledWith('fresh');
  });

  it('stops retrying a failing rotation once the token has expired', async () => {
    const session = await openWithFakeTimers();
    for (let i = 0; i < 50; i++) tokenResponses.push(() => json(503, { error: 'unavailable' }));

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const attempts = tokenCalls().length;
    expect(attempts).toBeGreaterThan(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(tokenCalls()).toHaveLength(attempts);
    expect(session.state).toBe('ready');
  });

  it.each([
    ['answers SESSION_NOT_FOUND', () => json(404, { code: 'SESSION_NOT_FOUND', error: 'gone' })],
    ['refuses it', () => json(403, { error: 'forbidden' })],
  ])('does not retry a rotation the backend %s', async (_, answer) => {
    const session = await openWithFakeTimers();
    tokenResponses.push(answer);

    await vi.advanceTimersByTimeAsync(48 * 60_000);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    expect(tokenCalls()).toHaveLength(1);
    expect(session.state).toBe('ready');
  });

  it('refreshes once on a denial and resumes the parked subscription', async () => {
    const session = await openWithFakeTimers();
    const pn = latest();

    deny();
    deny();
    await vi.advanceTimersByTimeAsync(0);

    expect(tokenCalls()).toHaveLength(1);
    expect(pn.setToken).toHaveBeenLastCalledWith('fresh');
    expect(pn.reconnect).toHaveBeenCalledTimes(1);
    expect(session.state).toBe('ready');
  });

  it.each([
    ['answers SESSION_NOT_FOUND', () => json(404, { code: 'SESSION_NOT_FOUND', error: 'gone' })],
    ['refuses the refresh', () => json(403, { error: 'forbidden' })],
  ])('fails the session with session_access_revoked when the backend %s', async (_, answer) => {
    const session = await openWithFakeTimers();
    const exchange = session.send('hello');
    tokenResponses.push(answer);

    deny();
    await vi.advanceTimersByTimeAsync(0);

    expect(session.state).toBe('failed');
    await expect(exchange.waitForOutcome()).resolves.toMatchObject({
      state: 'failed',
      error: 'session_access_revoked',
    });
    expect(latest().destroy).toHaveBeenCalled();
  });

  it('holds proactive rotation while a rate-limited denial refresh waits', async () => {
    await openWithFakeTimers();
    tokenResponses.push(
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
        }),
    );

    await vi.advanceTimersByTimeAsync(48 * 60_000 - 10_000);
    deny();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls()).toHaveLength(1);

    // Rotation was due 10 s in; the denial's 20 s wait still holds.
    await vi.advanceTimersByTimeAsync(20_000 - 1);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toHaveLength(2);
    expect(latest().setToken).toHaveBeenLastCalledWith('fresh');
  });

  it('resumes the subscription when a rotation lands during a rate-limited denial wait', async () => {
    const session = await openWithFakeTimers();
    const pn = latest();
    let landRotation!: (r: Response) => void;
    tokenResponses.push(
      () => new Promise<Response>((resolve) => (landRotation = resolve)),
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '600' },
        }),
    );

    // A rotation is in flight when the denial's own refresh is held for 600 s.
    await vi.advanceTimersByTimeAsync(48 * 60_000);
    deny();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls()).toHaveLength(2);
    expect(pn.reconnect).not.toHaveBeenCalled();

    landRotation(json(200, { pamToken: 'rotated', ttlMinutes: 60 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(pn.setToken).toHaveBeenLastCalledWith('rotated');
    expect(pn.reconnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(600_000);
    expect(tokenCalls()).toHaveLength(2);
    expect(session.state).toBe('ready');
  });

  it('leaves the retries to a rate-limited denial wait when an in-flight rotation fails', async () => {
    await openWithFakeTimers();
    let landRotation!: (r: Response) => void;
    tokenResponses.push(
      () => new Promise<Response>((resolve) => (landRotation = resolve)),
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
        }),
    );

    await vi.advanceTimersByTimeAsync(48 * 60_000);
    deny();
    await vi.advanceTimersByTimeAsync(0);
    landRotation(json(503, { error: 'unavailable' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls()).toHaveLength(2);

    // Rotation's own 5 s retry would land inside the 20 s hold.
    await vi.advanceTimersByTimeAsync(20_000 - 1);
    expect(tokenCalls()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tokenCalls()).toHaveLength(3);
  });

  it('ignores a denial refresh that fails after a rotation already answered the denial', async () => {
    const session = await openWithFakeTimers();
    const pn = latest();
    let answerDenial!: (r: Response) => void;
    tokenResponses.push(
      () => new Promise<Response>((resolve) => (answerDenial = resolve)),
      () => json(200, { pamToken: 'rotated', ttlMinutes: 60 }),
    );

    await vi.advanceTimersByTimeAsync(48 * 60_000 - 1);
    deny();
    await vi.advanceTimersByTimeAsync(1);
    expect(pn.setToken).toHaveBeenLastCalledWith('rotated');
    expect(pn.reconnect).toHaveBeenCalledTimes(1);

    answerDenial(json(503, { error: 'unavailable' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(session.state).toBe('ready');
  });

  it('sends no denial retry once the session closes during the wait', async () => {
    const session = await openWithFakeTimers();
    tokenResponses.push(
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
        }),
    );

    deny();
    await vi.advanceTimersByTimeAsync(0);
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    await closing;
    const calls = tokenCalls().length;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(tokenCalls()).toHaveLength(calls);
  });

  it('waits out a rate-limited refresh after a denial instead of revoking', async () => {
    const session = await openWithFakeTimers();
    const pn = latest();
    tokenResponses.push(
      () =>
        new Response(JSON.stringify({ error: 'slow down' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '20' },
        }),
    );

    deny();
    await vi.advanceTimersByTimeAsync(0);
    expect(tokenCalls()).toHaveLength(1);
    expect(session.state).toBe('ready');

    deny();
    await vi.advanceTimersByTimeAsync(20_000 - 1);
    expect(tokenCalls()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(tokenCalls()).toHaveLength(2);
    expect(pn.setToken).toHaveBeenLastCalledWith('fresh');
    expect(pn.reconnect).toHaveBeenCalledTimes(1);
    expect(session.state).toBe('ready');
  });

  it('fails the session when the refreshed token is denied before it reconnects', async () => {
    const session = await openWithFakeTimers();

    deny();
    await vi.advanceTimersByTimeAsync(0);
    deny();
    await vi.advanceTimersByTimeAsync(0);

    expect(tokenCalls()).toHaveLength(1);
    expect(session.state).toBe('failed');
  });

  it('rejects the open with session_access_revoked when its token is denied and cannot be refreshed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    tokenResponses.push(() => json(404, { code: 'SESSION_NOT_FOUND', error: 'gone' }));
    const opening = createClient().then((client) => client.openSession('echo-agent'));
    const rejected = opening.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);

    deny();
    await vi.advanceTimersByTimeAsync(0);

    const err = await rejected;
    expect(err).toBeInstanceOf(SessionFailedError);
    expect((err as SessionError).code).toBe('session_access_revoked');
  });

  it('stops rotating once the session is closed', async () => {
    const session = await openWithFakeTimers();
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    await closing;

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(tokenCalls()).toHaveLength(0);
  });
});

/** Serves `messages` the way PubNub history does: newest first, `start` exclusive, `end` inclusive. */
function historyOf(messages: ReturnType<typeof providerMessage>[]) {
  return async (params: { start?: string; end?: string; count?: number }) => {
    const inSlice = messages.filter(
      (m) =>
        (params.start === undefined || BigInt(m.timetoken) < BigInt(params.start)) &&
        (params.end === undefined || BigInt(m.timetoken) >= BigInt(params.end)),
    );
    const page = inSlice.slice(-(params.count ?? 100));
    return { channels: { [OPENED.sessionChannel]: page } };
  };
}

/** A ready session with one sent exchange; `historyReads` lists the History reads made since. */
async function openWithExchange(auth?: AuthProvider) {
  const client = await createClient(auth);
  const session = await openReady(client);
  const exchange = session.send('hi');
  await flush();
  const { exchangeId } = exchange;
  const pn = latest();
  const before = pn.fetchMessages.mock.calls.length;
  const historyReads = () => pn.fetchMessages.mock.calls.slice(before).map(([params]) => params);
  return { client, session, exchange, exchangeId, historyReads };
}

describe('Session recovery', () => {
  it('refills a gap from history, so a lost artifact and outcome still arrive', async () => {
    const { client, exchange, exchangeId, historyReads } = await openWithExchange();
    const artifactRef = { kind: 'inline', mimeType: 'text/plain', data: 'aGk=' };
    latest().fetchMessages.mockResolvedValue({
      channels: {
        [OPENED.sessionChannel]: [
          providerMessage(2, { type: 'exchange_artifact', exchangeId, artifactRef }),
          providerMessage(3, { type: 'exchange_outcome', exchangeId, state: 'completed' }),
        ],
      },
    });
    providerSeq = 3;
    fromProvider({ type: 'exchange_progress', exchangeId, message: 'later' });

    const outcome = await exchange.waitForOutcome(5_000);

    expect(outcome).toMatchObject({ state: 'completed', artifacts: [artifactRef] });
    // From session_ready, the last message before the gap, not the progress held behind it.
    expect(historyReads()[0]).toMatchObject({ end: '17000000000000001' });
    onlyOpenRequested();
    client.destroy();
  });

  it('rejects a recovery whose History read fails, reading no backend record', async () => {
    const { client, session } = await openWithExchange();
    latest().fetchMessages.mockRejectedValue(new Error('history 503'));

    await expect(session.recover()).rejects.toThrow(/history 503/);

    onlyOpenRequested();
    client.destroy();
  });

  it('does not move the replay point on a message it drops, such as its own echo', async () => {
    const client = await createClient();
    const session = await openReady(client);
    const before = latest().fetchMessages.mock.calls.length;
    deliver(
      OPENED.consumerTransportUuid,
      { type: 'exchange', sessionId: OPENED.sessionId, seq: 1 },
      '17000000000000005',
    );

    await session.recover();

    expect(latest().fetchMessages.mock.calls[before][0]).toMatchObject({ end: '17000000000000001' });
    client.destroy();
  });

  it('replays history in full before a session_end that arrives during recovery ends it', async () => {
    const { client, session, exchange, exchangeId } = await openWithExchange();
    const artifactRef = { kind: 'inline', mimeType: 'text/plain', data: 'aGk=' };
    let releaseHistory = () => {};
    latest().fetchMessages.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseHistory = () =>
            resolve({
              channels: {
                [OPENED.sessionChannel]: [
                  providerMessage(2, { type: 'exchange_artifact', exchangeId, artifactRef }),
                  providerMessage(3, { type: 'exchange_outcome', exchangeId, state: 'completed' }),
                ],
              },
            });
        }),
    );

    const recovering = session.recover();
    await flush();
    fromBackend({ type: 'session_end', state: 'closed', reason: 'idle_timeout' });
    expect(session.state).toBe('ready');
    releaseHistory();
    await recovering;

    await expect(exchange.waitForOutcome(1_000)).resolves.toMatchObject({
      state: 'completed',
      artifacts: [artifactRef],
    });
    expect(session.state).toBe('closed');
    client.destroy();
  });

  it('runs overlapping recoveries one after another', async () => {
    const { client, session, historyReads } = await openWithExchange();
    let inFlight = 0;
    let most = 0;
    latest().fetchMessages.mockImplementation(async () => {
      most = Math.max(most, ++inFlight);
      await flush();
      inFlight--;
      return { channels: {} };
    });

    await Promise.all([session.recover(), session.recover()]);

    expect(historyReads()).toHaveLength(2);
    expect(most).toBe(1);
    client.destroy();
  });

  it('replays every history page in order, each message once', async () => {
    const { client, session, exchange, exchangeId, historyReads } = await openWithExchange();
    const progress = Array.from({ length: 250 }, (_, i) =>
      providerMessage(i + 2, { type: 'exchange_progress', exchangeId, message: `p${i + 2}` }),
    );
    latest().fetchMessages.mockImplementation(
      historyOf([
        ...progress,
        providerMessage(252, { type: 'exchange_outcome', exchangeId, state: 'completed' }),
      ]),
    );
    const seen: string[] = [];
    exchange.onProgress(({ message }) => seen.push(message as string));

    await session.recover();

    expect(historyReads()).toHaveLength(3);
    expect(seen).toEqual(progress.map((m) => m.message.message));
    await expect(exchange.waitForOutcome(1_000)).resolves.toMatchObject({ state: 'completed' });
    await session.recover();
    expect(historyReads()[3]).toMatchObject({ end: '17000000000000252' });
    client.destroy();
  });

  it('finishes a recovery whose pages each answer in time but together take longer than one deadline', async () => {
    const { client, session, exchange, exchangeId, historyReads } = await openWithExchange();
    const artifactRef = { kind: 'inline', mimeType: 'text/plain', data: 'aGk=' };
    const history = historyOf([
      providerMessage(2, { type: 'exchange_artifact', exchangeId, artifactRef }),
      ...Array.from({ length: 250 }, (_, i) =>
        providerMessage(i + 3, { type: 'exchange_progress', exchangeId, message: 'p' }),
      ),
      providerMessage(253, { type: 'exchange_outcome', exchangeId, state: 'completed' }),
    ]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    latest().fetchMessages.mockImplementation(async (params) => {
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      return history(params);
    });

    const recovering = session.recover();
    await vi.advanceTimersByTimeAsync(18_000);
    await recovering;

    expect(historyReads()).toHaveLength(3);
    await expect(exchange.waitForOutcome(0)).resolves.toMatchObject({
      state: 'completed',
      artifacts: [artifactRef],
    });
    client.destroy();
  });

  it('pages back through a long gap until it reaches the last message seen', async () => {
    const { client, session, exchange, exchangeId, historyReads } = await openWithExchange();
    const progress = Array.from({ length: 1_500 }, (_, i) =>
      providerMessage(i + 2, { type: 'exchange_progress', exchangeId, message: 'p' }),
    );
    latest().fetchMessages.mockImplementation(
      historyOf([
        ...progress,
        providerMessage(1_502, { type: 'exchange_outcome', exchangeId, state: 'completed' }),
      ]),
    );

    await session.recover();

    await expect(exchange.waitForOutcome(0)).resolves.toMatchObject({ state: 'completed' });
    expect(historyReads()).toHaveLength(16);
    client.destroy();
  });

  it('refuses a send from an artifact callback while the session is ending', async () => {
    const { client, session, exchange, exchangeId } = await openWithExchange();
    const inline = { kind: 'inline', mimeType: 'text/plain', data: 'aGk=' };
    let sendError: unknown;
    exchange.onArtifact(() => {
      try {
        session.send('more');
      } catch (err) {
        sendError = err;
      }
    });
    // seq 2 is missing, so the artifact waits behind a gap until the session ends.
    providerSeq = 2;
    fromProvider({ type: 'exchange_artifact', exchangeId, artifactRef: inline });
    const exchangesBefore = published().filter((m) => m.type === 'exchange').length;

    fromBackend({ type: 'session_end', state: 'closed', reason: 'idle_timeout' });
    await flush();

    expect(sendError).toBeInstanceOf(SessionError);
    expect(published().filter((m) => m.type === 'exchange')).toHaveLength(exchangesBefore);
    await expect(exchange.waitForOutcome(0)).resolves.toMatchObject({ artifacts: [inline] });
    client.destroy();
  });

  it('ends failed, not closed, when close() outlasts a recovery holding a failed session_end', async () => {
    const { client, session, exchange } = await openWithExchange();
    latest().fetchMessages.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const recovering = session.recover().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    fromBackend({ type: 'session_end', state: 'failed', reason: 'route_lost' });
    const closing = session.close();
    await vi.advanceTimersByTimeAsync(10_000);
    await closing;

    expect(session.state).toBe('failed');
    await expect(exchange.waitForOutcome(0)).resolves.toMatchObject({
      state: 'failed',
      error: 'route_lost',
    });
    await recovering;
    client.destroy();
  });
});

describe('BlocksClient.readTranscript', () => {
  const GRANT = {
    sessionId: OPENED.sessionId,
    agentName: 'echo-agent',
    sessionChannel: OPENED.sessionChannel,
    pamToken: 'read-token',
    ttlMinutes: 60,
    readerTransportUuid: 'obs-1',
    consumerTransportUuid: OPENED.consumerTransportUuid,
    providerTransportUuid: OPENED.providerTransportUuid,
    backendTransportUuid: OPENED.backendTransportUuid,
    state: 'closed',
    reason: 'consumer_closed',
    createdAt: '2026-12-04T14:00:00.000Z',
    endedAt: '2026-12-04T14:05:00.000Z',
  };

  it("mints a read token, reads the channel's History as the reader, and leaves no client behind", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.endsWith(`/sessions/${OPENED.sessionId}/read-token`) ? json(200, GRANT) : json(500, {}),
    );
    historyPages.push({
      channels: {
        [OPENED.sessionChannel]: [
          {
            timetoken: timetokenOf(1),
            uuid: OPENED.consumerTransportUuid,
            message: envelope({ seq: 1, type: 'exchange', exchangeId: 'e1', requestParts: [] }),
          },
          providerMessage(1, { type: 'exchange_outcome', exchangeId: 'e1', state: 'completed' }),
        ],
      },
    });
    const client = await createClient();

    const transcript = await client.readTranscript(OPENED.sessionId);

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      `https://api.test/api/v1/sessions/${OPENED.sessionId}/read-token`,
    ]);
    const reader = latest();
    expect(reader.config.userId).toBe('obs-1');
    expect(reader.setToken).toHaveBeenCalledWith('read-token');
    expect(reader.subscribe).not.toHaveBeenCalled();
    expect(reader.destroy).toHaveBeenCalled();
    expect(transcript).toMatchObject({ state: 'closed', reason: 'consumer_closed' });
    expect(transcript.turns.map((t) => [t.exchangeId, t.outcome?.state])).toEqual([['e1', 'completed']]);
  });

  it('refuses a session the caller may not read as an unknown one, opening no PubNub client', async () => {
    fetchMock.mockImplementation(async () => json(404, { code: 'SESSION_NOT_FOUND', error: 'Session not found' }));
    const client = await createClient();

    await expect(client.readTranscript('elsewhere')).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(pubnubs).toHaveLength(0);
  });

  const answerGrant = (grant: unknown) =>
    fetchMock.mockImplementation(async () => json(200, grant));

  it.each([
    ['without its reader id', { ...GRANT, readerTransportUuid: undefined }],
    ['with an unknown state', { ...GRANT, state: 'paused' }],
    ['for another session', { ...GRANT, sessionId: 'other' }],
  ])('refuses a grant %s before any reader uses it', async (_, grant) => {
    answerGrant(grant);
    const client = await createClient();

    await expect(client.readTranscript(OPENED.sessionId)).rejects.toThrow(/read-token/);
    expect(pubnubs).toHaveLength(0);
  });

  it('destroys the reader when History fails, and the next read starts a fresh one', async () => {
    let mint = 0;
    fetchMock.mockImplementation(async () =>
      json(200, { ...GRANT, readerTransportUuid: `obs-${++mint}` }),
    );
    historyPages.push(new Error('history down'));
    const client = await createClient();

    await expect(client.readTranscript(OPENED.sessionId)).rejects.toThrow('history down');
    const failed = latest();
    expect(failed.destroy).toHaveBeenCalled();

    await expect(client.readTranscript(OPENED.sessionId)).resolves.toMatchObject({ state: 'closed' });
    expect(latest()).not.toBe(failed);
    expect(latest().config.userId).toBe('obs-2');
    expect(latest().destroy).toHaveBeenCalled();
  });

  it('gives up a read-token request destroy() abandons, opening no reader', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => hangingOpen(init));
    const client = await createClient();

    const reading = client.readTranscript(OPENED.sessionId);
    await flush();
    client.destroy();

    await expect(reading).rejects.toMatchObject({ code: 'session_canceled' });
    expect(pubnubs).toHaveLength(0);
  });
});
