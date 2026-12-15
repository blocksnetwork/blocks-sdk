import type { TokenResult } from '@blocks-network/sdk';

import { PROTOCOL_VERSION_HEADER, CURRENT_PROTOCOL_VERSION } from './protocol-headers.js';
import type { EntryHandle } from './task-client-cache.js';

/** Well under claude.ai's 10 s call timeout, so the client sees our 503 rather than its own timeout. */
export const EXCHANGE_TIMEOUT_MS = 5_000;
export const DEFAULT_RETRY_AFTER_SECONDS = 5;
const MAX_RETRY_AFTER_SECONDS = 60;
const GRANT_REUSE_MARGIN_MS = 15_000;
/** Enough for the grants a 300 s call can see at one exchange a minute. */
const REMEMBERED_GRANTS = 8;
const REDACTED = '[redacted]';

export function redactSecrets(text: string, secrets: readonly string[]): string {
  return secrets.reduce((out, secret) => (secret ? out.split(secret).join(REDACTED) : out), text);
}

/** The backend's consumer JWT for one MCP access token. */
export interface Grant {
  token: string;
  expiresAt: number;
  userId?: string;
}

export class GrantRefusedError extends Error {
  constructor() {
    super('The access token was not accepted. Sign in again.');
    this.name = 'GrantRefusedError';
  }
}

export class GrantUnavailableError extends Error {
  constructor(readonly retryAfterSeconds: number = DEFAULT_RETRY_AFTER_SECONDS) {
    super('The sign-in service is unavailable. Retry shortly.');
    this.name = 'GrantUnavailableError';
  }
}

function retryAfterSeconds(header: string | null): number {
  const seconds = Number(header?.trim());
  if (!header?.trim() || !Number.isInteger(seconds) || seconds < 1) return DEFAULT_RETRY_AFTER_SECONDS;
  return Math.min(seconds, MAX_RETRY_AFTER_SECONDS);
}

function grantFromBody(body: unknown, now: number): Grant | undefined {
  const { token, expiresIn, userId } = (body ?? {}) as Record<string, unknown>;
  if (typeof token !== 'string' || !token) return undefined;
  if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) return undefined;
  return { token, expiresAt: now + expiresIn * 1000, ...(typeof userId === 'string' ? { userId } : {}) };
}

async function exchangeOnce(url: string, bearer: string, fetchFn: typeof fetch, signal: AbortSignal): Promise<Grant> {
  const response = await fetchFn(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bearer}`,
      [PROTOCOL_VERSION_HEADER]: CURRENT_PROTOCOL_VERSION,
      'Content-Type': 'application/json',
    },
    body: '{}',
    signal,
  });
  if (response.status === 401) {
    await response.body?.cancel().catch(() => {});
    throw new GrantRefusedError();
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    console.warn(`MCP token exchange failed: HTTP ${response.status}.`);
    if (response.status === 429) throw new GrantUnavailableError(retryAfterSeconds(response.headers.get('retry-after')));
    throw new GrantUnavailableError();
  }
  const grant = grantFromBody(await response.json().catch(() => undefined), Date.now());
  if (!grant) {
    console.warn('MCP token exchange failed: malformed response body.');
    throw new GrantUnavailableError();
  }
  return grant;
}

export async function exchangeMcpToken(opts: {
  baseUrl: string;
  bearer: string;
  fetchImpl?: typeof fetch;
}): Promise<Grant> {
  const url = `${opts.baseUrl.replace(/\/+$/, '')}/api/v1/auth/agent/consumer-token`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS);
  try {
    return await exchangeOnce(url, opts.bearer, opts.fetchImpl ?? fetch, controller.signal);
  } catch (err) {
    if (err instanceof GrantRefusedError || err instanceof GrantUnavailableError) throw err;
    // A fixed reason only: a fetch error can carry the request it failed on.
    console.warn(`MCP token exchange failed: ${controller.signal.aborted ? 'timed out' : 'backend unreachable'}.`);
    throw new GrantUnavailableError();
  } finally {
    clearTimeout(timer);
  }
}

/** One per cache entry, shared by both billing modes' TaskClients, the direct-HTTP tools and the org lookup. */
export class GrantSource {
  private grant: Grant | undefined;
  private inFlight: Promise<Grant> | undefined;
  private readonly issued: string[] = [];

  constructor(
    private readonly exchange: () => Promise<Grant>,
    private readonly entry: EntryHandle,
    /** Epoch ms of the MCP access token's expiry. */
    readonly expiresAt: number | undefined,
  ) {}

  get(): Promise<Grant> {
    const grant = this.grant;
    if (grant && grant.expiresAt - Date.now() > GRANT_REUSE_MARGIN_MS) return Promise.resolve(grant);
    this.inFlight ??= this.exchange()
      .then(
        (fresh) => {
          this.grant = fresh;
          this.issued.push(fresh.token);
          if (this.issued.length > REMEMBERED_GRANTS) this.issued.shift();
          this.entry.admit();
          return fresh;
        },
        (err: unknown) => {
          if (err instanceof GrantRefusedError) this.entry.evict();
          throw err;
        },
      )
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  issuedTokens(): readonly string[] {
    return this.issued;
  }

  /** The SDK's refresh timer calls this too: an idle entry evicts itself instead of exchanging. */
  readonly tokenProvider = async (): Promise<TokenResult> => {
    if (!this.entry.inUse()) {
      this.entry.evict();
      throw new Error('The credential is no longer in use.');
    }
    const grant = await this.get();
    const expiresIn = Math.max(1, Math.floor((grant.expiresAt - Date.now()) / 1000));
    return { token: grant.token, expiresIn, ...(grant.userId ? { userId: grant.userId } : {}) };
  };
}
