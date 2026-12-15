import { createHash } from 'node:crypto';

export type BillingMode = 'free' | 'paid';

export interface DestroyableClient {
  destroy(): void;
}

export interface CacheGrant {
  /** Epoch ms after which the entry is dropped once idle, whatever its idle TTL. */
  readonly expiresAt?: number;
}

export interface EntryHandle {
  inUse(): boolean;
  /** Call only once the backend accepted the credential. */
  admit(): void;
  evict(): void;
}

export interface TaskClientCacheOptions<C extends DestroyableClient, G extends CacheGrant = CacheGrant> {
  maxEntries: number;
  idleTtlMs: number;
  sweepIntervalMs?: number;
  createClient(
    bearer: string,
    billingMode: BillingMode,
    onAuthError: () => void,
    grant: G | undefined,
  ): Promise<C>;
  resolveOrgId(bearer: string, grant: G | undefined): Promise<string>;
  openGrant?(bearer: string, entry: EntryHandle): G | undefined;
}

export interface CredentialLease<C, G = CacheGrant> {
  readonly grant: G | undefined;
  getTaskClient(billingMode: BillingMode): Promise<C>;
  getOrgId(): Promise<string>;
  release(): void;
}

type EntryState = 'pending' | 'cached' | 'evicted';

interface Entry<C, G> {
  key: string;
  grant?: G;
  clients: Map<BillingMode, Promise<C>>;
  orgId?: Promise<string>;
  leases: number;
  lastReleasedAt: number;
  state: EntryState;
}

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const MIN_SWEEP_INTERVAL_MS = 1_000;

export function credentialKey(bearer: string): string {
  return createHash('sha256').update(bearer).digest('hex');
}

/** Destroy waits for the last lease: a destroyed client stops refreshing its token, which breaks an in-flight call. */
export class TaskClientCache<C extends DestroyableClient, G extends CacheGrant = CacheGrant> {
  private readonly entries = new Map<string, Entry<C, G>>();
  private readonly pending = new Map<string, Entry<C, G>>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly options: TaskClientCacheOptions<C, G>) {
    this.sweepTimer = setInterval(
      () => this.sweep(),
      options.sweepIntervalMs ??
        Math.max(MIN_SWEEP_INTERVAL_MS, Math.min(DEFAULT_SWEEP_INTERVAL_MS, options.idleTtlMs)),
    );
    this.sweepTimer.unref();
  }

  get size(): number {
    return this.entries.size;
  }

  acquire(bearer: string): CredentialLease<C, G> {
    const entry = this.takeEntry(credentialKey(bearer), bearer);
    entry.leases++;
    let released = false;
    return {
      grant: entry.grant,
      getTaskClient: (billingMode) =>
        released
          ? Promise.reject(new Error('The request has ended.'))
          : this.clientFor(entry, bearer, billingMode),
      getOrgId: () =>
        released ? Promise.reject(new Error('The request has ended.')) : this.orgIdFor(entry, bearer),
      release: () => {
        if (released) return;
        released = true;
        entry.leases--;
        entry.lastReleasedAt = Date.now();
        if (entry.leases > 0) return;
        if (entry.state === 'cached') this.markMostRecentlyUsed(entry);
        else if (entry.state === 'pending') this.evict(entry);
        else destroyClients(entry);
      },
    };
  }

  sweep(): void {
    for (const entry of [...this.entries.values()]) {
      if (this.isIdleExpired(entry)) this.evict(entry);
    }
  }

  destroyAll(): void {
    clearInterval(this.sweepTimer);
    for (const entry of [...this.entries.values(), ...this.pending.values()]) {
      entry.state = 'evicted';
      destroyClients(entry);
    }
    this.entries.clear();
    this.pending.clear();
  }

  private takeEntry(key: string, bearer: string): Entry<C, G> {
    const cached = this.entries.get(key);
    if (cached && !this.isIdleExpired(cached)) {
      this.markMostRecentlyUsed(cached);
      return cached;
    }
    if (cached) this.evict(cached);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const entry: Entry<C, G> = {
      key,
      clients: new Map(),
      leases: 0,
      lastReleasedAt: Date.now(),
      state: 'pending',
    };
    entry.grant = this.options.openGrant?.(bearer, {
      inUse: () => entry.leases > 0,
      admit: () => this.admit(entry),
      evict: () => this.evict(entry),
    });
    this.pending.set(key, entry);
    return entry;
  }

  private markMostRecentlyUsed(entry: Entry<C, G>): void {
    this.entries.delete(entry.key);
    this.entries.set(entry.key, entry);
  }

  private admit(entry: Entry<C, G>): void {
    if (entry.state !== 'pending') return;
    this.pending.delete(entry.key);
    while (this.entries.size >= this.options.maxEntries) {
      const idle = [...this.entries.values()].find((e) => e.leases === 0);
      if (!idle) {
        entry.state = 'evicted';
        return;
      }
      this.evict(idle);
    }
    entry.state = 'cached';
    this.entries.set(entry.key, entry);
  }

  private isIdleExpired(entry: Entry<C, G>): boolean {
    if (entry.leases > 0) return false;
    const now = Date.now();
    const grantExpiresAt = entry.grant?.expiresAt;
    return now - entry.lastReleasedAt >= this.options.idleTtlMs || (grantExpiresAt !== undefined && now >= grantExpiresAt);
  }

  private evict(entry: Entry<C, G>): void {
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (this.pending.get(entry.key) === entry) this.pending.delete(entry.key);
    entry.state = 'evicted';
    if (entry.leases === 0) destroyClients(entry);
  }

  private clientFor(entry: Entry<C, G>, bearer: string, billingMode: BillingMode): Promise<C> {
    const existing = entry.clients.get(billingMode);
    if (existing) return existing;
    const created = this.options.createClient(bearer, billingMode, () => this.evict(entry), entry.grant);
    entry.clients.set(billingMode, created);
    created.then(
      () => this.admit(entry),
      () => {
        if (entry.clients.get(billingMode) !== created) return;
        entry.clients.delete(billingMode);
        if (entry.state === 'pending' && entry.clients.size === 0) this.evict(entry);
      },
    );
    return created;
  }

  private orgIdFor(entry: Entry<C, G>, bearer: string): Promise<string> {
    if (entry.orgId) return entry.orgId;
    const resolved = this.options.resolveOrgId(bearer, entry.grant);
    entry.orgId = resolved;
    resolved.then(
      () => this.admit(entry),
      () => {
        if (entry.orgId === resolved) entry.orgId = undefined;
      },
    );
    return resolved;
  }
}

function destroyClients<C extends DestroyableClient>(entry: { clients: Map<BillingMode, Promise<C>> }): void {
  for (const client of entry.clients.values()) {
    client.then((c) => c.destroy()).catch(() => {});
  }
  entry.clients.clear();
}
