import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EXCHANGE_TIMEOUT_MS,
  GrantRefusedError,
  GrantSource,
  GrantUnavailableError,
  exchangeMcpToken,
  type Grant,
} from '../src/oauth-grant.js';
import { TaskClientCache, type BillingMode } from '../src/task-client-cache.js';
import { captureLogs } from './http-server.js';
import { BACKEND, mcpAccessToken } from './oauth-fixtures.js';

const GRANT_TTL_MS = 60_000;

interface FakeClient {
  billingMode: BillingMode;
  token: string;
  destroy: ReturnType<typeof vi.fn>;
}

let caches: Array<TaskClientCache<FakeClient, GrantSource>> = [];

/** A real cache whose entries hold real grant sources over a scripted exchange. */
function grantCache(exchange: () => Promise<Grant>, idleTtlMs = 600_000) {
  const exchangeMock = vi.fn(exchange);
  const providers = new Map<BillingMode, () => Promise<{ token: string; expiresIn: number }>>();
  const created: FakeClient[] = [];
  const cache = new TaskClientCache<FakeClient, GrantSource>({
    maxEntries: 10,
    idleTtlMs,
    sweepIntervalMs: 60_000,
    openGrant: (bearer, entry) => new GrantSource(exchangeMock, entry, Date.now() + 900_000),
    createClient: async (_bearer, billingMode, _onAuthError, grant) => {
      if (!grant) throw new Error('expected a grant');
      providers.set(billingMode, grant.tokenProvider);
      const client = { billingMode, token: (await grant.tokenProvider()).token, destroy: vi.fn() };
      created.push(client);
      return client;
    },
    resolveOrgId: async (_bearer, grant) => (await grant!.get()).token,
  });
  caches.push(cache);
  return { cache, exchangeMock, providers, created };
}

let issued = 0;
function freshGrant(ttlMs = GRANT_TTL_MS): Promise<Grant> {
  issued++;
  return Promise.resolve({ token: `grant_${issued}`, expiresAt: Date.now() + ttlMs, userId: 'user_1' });
}

beforeEach(() => {
  vi.useFakeTimers();
  issued = 0;
});

afterEach(() => {
  for (const cache of caches) cache.destroyAll();
  caches = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('GrantSource in the TaskClient cache', () => {
  it('makes one exchange for both billing modes, the org lookup and concurrent direct-HTTP reads', async () => {
    const { cache, exchangeMock, created } = grantCache(() => freshGrant());
    const lease = cache.acquire(mcpAccessToken());

    const [free, paid, orgToken, ...direct] = await Promise.all([
      lease.getTaskClient('free'),
      lease.getTaskClient('paid'),
      lease.getOrgId(),
      lease.grant!.get(),
      lease.grant!.get(),
    ]);

    expect(exchangeMock).toHaveBeenCalledOnce();
    expect([free.token, paid.token, orgToken, ...direct.map((g) => g.token)]).toEqual(Array(5).fill('grant_1'));
    expect(created).toHaveLength(2);
  });

  it('reuses a grant while more than 15 s remain and exchanges again after that', async () => {
    const { cache, exchangeMock } = grantCache(() => freshGrant());
    const lease = cache.acquire(mcpAccessToken());
    await lease.grant!.get();

    vi.advanceTimersByTime(GRANT_TTL_MS - 15_001);
    expect((await lease.grant!.get()).token).toBe('grant_1');
    vi.advanceTimersByTime(1);
    expect((await lease.grant!.get()).token).toBe('grant_2');
    expect(exchangeMock).toHaveBeenCalledTimes(2);
  });

  it('hands the SDK the time the grant has left, so its refresh lands before expiry', async () => {
    const { cache, providers } = grantCache(() => freshGrant());
    const lease = cache.acquire(mcpAccessToken());
    await lease.getTaskClient('free');

    vi.advanceTimersByTime(20_000);
    const result = await providers.get('free')!();

    expect(result).toEqual({ token: 'grant_1', expiresIn: 40, userId: 'user_1' });
  });

  it('stops exchanging once the entry is idle: the next SDK refresh drops it instead', async () => {
    const { cache, exchangeMock, providers, created } = grantCache(() => freshGrant());
    const bearer = mcpAccessToken();
    const lease = cache.acquire(bearer);
    await lease.getTaskClient('free');
    lease.release();

    await vi.advanceTimersByTimeAsync(48_000);
    await expect(providers.get('free')!()).rejects.toThrow('no longer in use');

    await vi.waitFor(() => expect(created[0].destroy).toHaveBeenCalledOnce());
    expect(exchangeMock).toHaveBeenCalledOnce();
    expect(cache.acquire(bearer).grant).not.toBe(lease.grant);
  });

  it('caches no failure, and drops a cached credential the backend later refused once its call ends', async () => {
    let answer: () => Promise<Grant> = () => Promise.reject(new GrantUnavailableError());
    const { cache, exchangeMock, created } = grantCache(() => answer());
    const bearer = mcpAccessToken();
    const lease = cache.acquire(bearer);

    await expect(lease.grant!.get()).rejects.toBeInstanceOf(GrantUnavailableError);
    answer = () => freshGrant();
    await lease.getTaskClient('free');
    await vi.advanceTimersByTimeAsync(GRANT_TTL_MS);
    answer = () => Promise.reject(new GrantRefusedError());
    await expect(lease.grant!.get()).rejects.toBeInstanceOf(GrantRefusedError);
    expect(created[0].destroy).not.toHaveBeenCalled();
    lease.release();
    answer = () => freshGrant();
    const next = cache.acquire(bearer);

    await vi.waitFor(() => expect(created[0].destroy).toHaveBeenCalledOnce());
    expect(next.grant).not.toBe(lease.grant);
    expect((await next.grant!.get()).token).toBe('grant_2');
    expect(exchangeMock).toHaveBeenCalledTimes(4);
  });
});

describe('TaskClientCache with grants', () => {
  it('drops an idle entry when its MCP token expires, before the idle TTL', async () => {
    const { cache, created } = grantCache(() => freshGrant(), 3_600_000);
    const bearer = mcpAccessToken();
    const lease = cache.acquire(bearer);
    await lease.getTaskClient('free');
    lease.release();

    await vi.advanceTimersByTimeAsync(899_999);
    const before = cache.acquire(bearer);
    expect(before.grant).toBe(lease.grant);
    before.release();
    await vi.advanceTimersByTimeAsync(1);
    const after = cache.acquire(bearer);

    expect(after.grant).not.toBe(lease.grant);
    await vi.waitFor(() => expect(created[0].destroy).toHaveBeenCalledOnce());
  });

  it('keeps an entry a call still holds past its MCP token expiry', async () => {
    const { cache, created } = grantCache(() => freshGrant(), 3_600_000);
    const lease = cache.acquire(mcpAccessToken());
    await lease.getTaskClient('free');

    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(created[0].destroy).not.toHaveBeenCalled();

    lease.release();
    cache.sweep();
    await vi.waitFor(() => expect(created[0].destroy).toHaveBeenCalledOnce());
  });
});

describe('exchangeMcpToken', () => {
  it('gives up after 5 s as unavailable, not refused, and logs a timeout without the token', async () => {
    const logs = captureLogs();
    const bearer = mcpAccessToken();
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
        ),
    );
    const pending = exchangeMcpToken({ baseUrl: BACKEND, bearer, fetchImpl });
    const settled = vi.fn();
    pending.then(settled, settled);

    await vi.advanceTimersByTimeAsync(EXCHANGE_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    await expect(pending).rejects.toBeInstanceOf(GrantUnavailableError);
    expect(logs).toEqual(['MCP token exchange failed: timed out.']);
    expect(logs.join('\n')).not.toContain(bearer);
  });
});
