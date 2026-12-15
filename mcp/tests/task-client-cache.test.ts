import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskClientCache, type BillingMode } from '../src/task-client-cache.js';

const IDLE_TTL_MS = 600_000;
const SWEEP_INTERVAL_MS = 60_000;

interface FakeClient {
  bearer: string;
  billingMode: BillingMode;
  destroy: ReturnType<typeof vi.fn>;
}

let caches: Array<TaskClientCache<FakeClient>> = [];

interface CacheLimits {
  maxEntries?: number;
  idleTtlMs?: number;
  sweepIntervalMs?: number;
}

function makeCache(limits: CacheLimits = {}) {
  const created: FakeClient[] = [];
  const authErrors = new Map<string, () => void>();
  const createClient = vi.fn(async (bearer: string, billingMode: BillingMode, onAuthError: () => void) => {
    if (bearer.startsWith('bad_')) throw new Error('consumer-token failed: HTTP 401');
    const client = { bearer, billingMode, destroy: vi.fn() };
    created.push(client);
    authErrors.set(`${bearer}:${billingMode}`, onAuthError);
    return client;
  });
  const resolveOrgId = vi.fn(async (bearer: string) => `org_of_${bearer}`);
  const cache = new TaskClientCache<FakeClient>({
    maxEntries: 10,
    idleTtlMs: IDLE_TTL_MS,
    sweepIntervalMs: SWEEP_INTERVAL_MS,
    ...limits,
    createClient,
    resolveOrgId,
  });
  caches.push(cache);
  return { cache, created, createClient, resolveOrgId, authErrors };
}

async function useOnce(cache: TaskClientCache<FakeClient>, bearer: string): Promise<FakeClient> {
  const lease = cache.acquire(bearer);
  const client = await lease.getTaskClient('free');
  lease.release();
  return client;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const cache of caches) cache.destroyAll();
  caches = [];
  vi.useRealTimers();
});

describe('TaskClientCache', () => {
  it('reuses one client per credential and billing mode, also for concurrent first calls, and destroys them all on eviction', async () => {
    const { cache, createClient } = makeCache();

    const leases = Array.from({ length: 5 }, () => cache.acquire('bk_a'));
    const clients = await Promise.all(leases.map((l) => l.getTaskClient('free')));
    for (const lease of leases) lease.release();
    const later = await useOnce(cache, 'bk_a');
    const other = await useOnce(cache, 'bk_b');
    const mixed = cache.acquire('bk_a');
    const paid = await mixed.getTaskClient('paid');
    const freeAgain = await mixed.getTaskClient('free');
    mixed.release();

    expect(new Set([...clients, later, freeAgain]).size).toBe(1);
    expect(other).not.toBe(later);
    expect(paid).not.toBe(later);
    expect(createClient.mock.calls.map(([bearer, mode]) => [bearer, mode])).toEqual([
      ['bk_a', 'free'],
      ['bk_b', 'free'],
      ['bk_a', 'paid'],
    ]);

    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS);
    await vi.waitFor(() => {
      expect(later.destroy).toHaveBeenCalledOnce();
      expect(paid.destroy).toHaveBeenCalledOnce();
    });
  });

  it('resolves the org once per credential', async () => {
    const { cache, resolveOrgId } = makeCache();

    const first = cache.acquire('bk_a');
    const second = cache.acquire('bk_a');
    const orgs = await Promise.all([first.getOrgId(), second.getOrgId(), cache.acquire('bk_b').getOrgId()]);

    expect(orgs).toEqual(['org_of_bk_a', 'org_of_bk_a', 'org_of_bk_b']);
    expect(resolveOrgId.mock.calls).toEqual([
      ['bk_a', undefined],
      ['bk_b', undefined],
    ]);
  });

  it('destroys an idle client after the idle TTL and creates a new one on the next call', async () => {
    const { cache, createClient } = makeCache();
    const first = await useOnce(cache, 'bk_a');

    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS - SWEEP_INTERVAL_MS);
    expect(first.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL_MS);

    await vi.waitFor(() => expect(first.destroy).toHaveBeenCalledOnce());
    expect(cache.size).toBe(0);
    const second = await useOnce(cache, 'bk_a');
    expect(second).not.toBe(first);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it('never destroys a client while a call holds it, however long the call runs', async () => {
    const { cache } = makeCache();
    const lease = cache.acquire('bk_a');
    const client = await lease.getTaskClient('free');

    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS * 3);
    expect(client.destroy).not.toHaveBeenCalled();

    lease.release();
    await vi.advanceTimersByTimeAsync(IDLE_TTL_MS);
    await vi.waitFor(() => expect(client.destroy).toHaveBeenCalledOnce());
  });

  it('never holds more entries than its max, evicting the idle one released longest ago', async () => {
    const { cache, created } = makeCache({ maxEntries: 3 });

    for (let i = 0; i < 20; i++) {
      await useOnce(cache, `bk_${i % 5}`);
      expect(cache.size).toBeLessThanOrEqual(3);
    }
    await useOnce(cache, 'bk_2');
    await useOnce(cache, 'bk_new');
    await vi.advanceTimersByTimeAsync(0);

    const live = created.filter((c) => c.destroy.mock.calls.length === 0).map((c) => c.bearer);
    expect(live.sort()).toEqual(['bk_2', 'bk_4', 'bk_new']);

    const overlapping = ['bk_2', 'bk_4', 'bk_new'].map((b) => cache.acquire(b));
    const held = await Promise.all(overlapping.map((l) => l.getTaskClient('free')));
    for (const lease of [...overlapping].reverse()) lease.release();
    await useOnce(cache, 'bk_newest');

    await vi.waitFor(() => expect(held[2].destroy).toHaveBeenCalledOnce());
    expect(held[0].destroy).not.toHaveBeenCalled();
    expect(held[1].destroy).not.toHaveBeenCalled();
  });

  it('runs a newcomer uncached when every cached entry is in use, and keeps the in-use ones', async () => {
    const { cache, createClient } = makeCache({ maxEntries: 2 });
    const leases = ['bk_a', 'bk_b', 'bk_c'].map((b) => cache.acquire(b));
    const clients = await Promise.all(leases.map((l) => l.getTaskClient('free')));

    expect(cache.size).toBe(2);
    leases[2].release();
    await vi.waitFor(() => expect(clients[2].destroy).toHaveBeenCalledOnce());
    expect(clients[0].destroy).not.toHaveBeenCalled();
    expect(clients[1].destroy).not.toHaveBeenCalled();

    leases[0].release();
    leases[1].release();
    expect(await useOnce(cache, 'bk_a')).toBe(clients[0]);
    expect(await useOnce(cache, 'bk_c')).not.toBe(clients[2]);
    expect(createClient).toHaveBeenCalledTimes(4);
    await vi.waitFor(() => expect(clients[1].destroy).toHaveBeenCalledOnce());
    expect(cache.size).toBe(2);
  });

  it('admits a credential only once the backend accepted it, so unproven bearers evict nothing', async () => {
    const { cache } = makeCache({ maxEntries: 1 });
    const real = await useOnce(cache, 'bk_a');

    cache.acquire('bk_never_used').release();
    const bad = cache.acquire('bad_key');
    await expect(bad.getTaskClient('free')).rejects.toThrow('HTTP 401');
    bad.release();
    await vi.advanceTimersByTimeAsync(0);

    expect(cache.size).toBe(1);
    expect(real.destroy).not.toHaveBeenCalled();
    expect(await useOnce(cache, 'bk_a')).toBe(real);
  });

  it('destroys the client of a request that ended while its first create was in flight', async () => {
    const { cache } = makeCache();
    const lease = cache.acquire('bk_a');

    const pending = lease.getTaskClient('free');
    lease.release();
    const client = await pending;

    await vi.waitFor(() => expect(client.destroy).toHaveBeenCalledOnce());
    expect(cache.size).toBe(0);
  });

  it('does not cache a failed org lookup', async () => {
    const { cache, resolveOrgId } = makeCache();
    resolveOrgId.mockRejectedValueOnce(new Error('Org lookup failed: HTTP 503'));
    const lease = cache.acquire('bk_a');

    await expect(lease.getOrgId()).rejects.toThrow('HTTP 503');
    await expect(lease.getOrgId()).resolves.toBe('org_of_bk_a');
    expect(resolveOrgId).toHaveBeenCalledTimes(2);
  });

  it('evicts a credential whose token refresh failed for good, destroying its client once the last call ends', async () => {
    const { cache, authErrors } = makeCache();
    const first = await useOnce(cache, 'bk_a');

    authErrors.get('bk_a:free')?.();

    await vi.waitFor(() => expect(first.destroy).toHaveBeenCalledOnce());
    const leases = [cache.acquire('bk_a'), cache.acquire('bk_a')];
    const [second] = await Promise.all(leases.map((l) => l.getTaskClient('free')));
    expect(second).not.toBe(first);

    authErrors.get('bk_a:free')?.();
    leases[0].release();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.destroy).not.toHaveBeenCalled();
    leases[1].release();

    await vi.waitFor(() => expect(second.destroy).toHaveBeenCalledOnce());
  });
});
