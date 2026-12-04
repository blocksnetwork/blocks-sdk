/**
 * AgentAuth — API key-based authentication for agent instances.
 *
 * Authenticates by connecting the agent via POST /api/v1/auth/agent/connect
 * with the API key in the Bearer header. The connect response includes
 * a short-lived JWT and refresh token. Handles transparent token refresh
 * with Promise-based mutex to prevent concurrent refresh requests, and
 * provides authenticatedFetch() for automatic 401 retry.
 *
 * On refresh token invalidation, re-connects using the stored connect
 * payload (idempotent).
 */

import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER } from './protocol-version.js';
import { HTTP_TOO_MANY_REQUESTS, RateLimitHold } from './rate-limit.js';
import { captureAffinity, injectAffinity } from './write-affinity.js';

// ============================================================================
// Error codes returned by the backend
// ============================================================================

const ERROR_CODE_API_KEY_INVALID = 'API_KEY_INVALID';
const ERROR_CODE_REFRESH_TOKEN_INVALID = 'REFRESH_TOKEN_INVALID';
const ERROR_CODE_AGENT_FORCED_OFFLINE = 'AGENT_FORCED_OFFLINE';
const ERROR_CODE_INSTANCE_ID_NOT_MINTED = 'INSTANCE_ID_NOT_MINTED';

/** Message shown when an administrator has forced the agent offline. The SDK
 * owns this human-facing sentence; the backend's `error` field is its own full
 * sentence, so interpolating it here would double-render. */
function forcedOfflineMessage(): string {
  return 'Agent forced offline by an administrator. It must be re-enabled before it can reconnect.';
}

// ============================================================================
// Types
// ============================================================================

/**
 * Connect payload sent to POST /api/v1/auth/agent/connect.
 * Contains instance-specific fields needed for runtime credential issuance.
 *
 * `billingMode` is required: the backend validates it against the persisted
 * agent row and uses it to pick the PAM keyset. The SDK populates this
 * value from the registry GET at boot — providers do NOT override it.
 */
export interface RegistrationPayload {
  agentName: string;
  /** Absent on a session-wire connect: the backend mints it. */
  instanceId?: string;
  billingMode: 'free' | 'paid';
  listing?: 'private' | 'public';
  expectedInstances?: number;
  concurrency?: number;
  maxPendingBacklog?: number;
  maxRunningTimeSec?: number;
  /** @experimental Part of the sessions preview; see {@link SessionProviderOptions}. */
  maxSessions?: number;
  deviceOs?: string;
  sdkLanguage?: string;
  sdkVersion?: string;
  cliVersion?: string;
  protocolVersions?: string[];
  preferredProtocolVersion?: string;
  [key: string]: unknown;
}

/**
 * Full response from the registration endpoint, including agent data and tokens.
 */
export interface RegistrationResult {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  pamToken?: string;
  /** Present only with a session-wire instance's control token, which is renewed at 80%. */
  pamTokenTtlMinutes?: number;
  agentId?: string;
  /** The id this instance runs under: minted by the backend, or the one sent. */
  instanceId?: string;
  controlChannel?: string;
  [key: string]: unknown;
}

/** A session-wire instance's control token: bound to its instance id and renewed at 80%. */
export interface ControlToken {
  pamToken: string;
  ttlMinutes: number;
}

/** The renewable per-instance control token a connect or refresh response carries, if any. */
export function controlTokenOf(body: { pamToken?: unknown; pamTokenTtlMinutes?: unknown }): ControlToken | null {
  const { pamToken, pamTokenTtlMinutes } = body;
  if (typeof pamToken !== 'string' || pamToken === '') return null;
  if (typeof pamTokenTtlMinutes !== 'number' || !(pamTokenTtlMinutes > 0)) return null;
  return { pamToken, ttlMinutes: pamTokenTtlMinutes };
}

interface ErrorResponse {
  error: string;
  code?: string;
}

/**
 * Error thrown when the API key is permanently invalid (revoked, expired, etc.).
 * This is a fatal error — the agent should shut down.
 */
export class AgentAuthFatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentAuthFatalError';
  }
}

/** A connect or refresh answered with an HTTP error that is not fatal; `status` is that answer's. */
export class AgentAuthHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'AgentAuthHttpError';
  }
}

// ============================================================================
// AgentAuth
// ============================================================================

export class AgentAuth {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private accessToken: string | null = null;
  private refreshTokenValue: string | null = null;
  private refreshLock: Promise<unknown> | null = null;
  private registrationPayload: RegistrationPayload | null = null;
  private controlTokenListener: ((token: ControlToken) => void) | null = null;
  private readonly rateLimit = new RateLimitHold();

  constructor(apiKey: string, baseUrl: string) {
    if (!apiKey) throw new Error('apiKey is required');
    if (!baseUrl) throw new Error('baseUrl is required');
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /**
   * Connect the agent and obtain initial JWT + refresh token.
   * Connect is the auth entry point for runtime credential issuance.
   *
   * Sends POST to /api/v1/auth/agent/connect with the API key in the
   * Bearer header and the connect payload as JSON body.
   * Stores the payload for re-connect on refresh token invalidation.
   */
  async init(registrationPayload: RegistrationPayload): Promise<RegistrationResult> {
    const url = `${this.baseUrl}/api/v1/auth/agent/connect`;

    this.registrationPayload = registrationPayload;
    this.rateLimit.check('Agent connect');

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
      [PROTOCOL_VERSION_HEADER]: CURRENT_PROTOCOL_VERSION,
    };
    injectAffinity(headers);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(registrationPayload),
    });

    // Capture affinity even on non-OK responses; the server only sets the
    // header on 2xx/3xx, so this is a no-op otherwise.
    captureAffinity(response.headers);

    if (response.status === HTTP_TOO_MANY_REQUESTS) {
      throw this.rateLimit.record('Agent connect', response);
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as ErrorResponse;
      // Three connect failures are fatal (the agent can never obtain runtime
      // credentials, so the caller terminates the process): an administrator
      // force-offline, a revoked/invalid API key, and a minted id the backend
      // no longer issues (below). Everything else (transient 5xx, 404
      // not-published, network) is retryable and must stay non-blocking, so
      // throw the base Error and the caller does NOT exit.
      if (body.code === ERROR_CODE_AGENT_FORCED_OFFLINE) {
        throw new AgentAuthFatalError(forcedOfflineMessage());
      }
      if (body.code === ERROR_CODE_API_KEY_INVALID) {
        throw new AgentAuthFatalError(
          `API key invalid or revoked: ${body.error ?? 'API_KEY_INVALID'}`,
        );
      }
      // A re-connect resent a minted id the backend no longer has (the agent
      // was deleted and published again). The process's PubNub identity is
      // that id, so only a restart, which is minted a new one, recovers.
      if (body.code === ERROR_CODE_INSTANCE_ID_NOT_MINTED) {
        throw new AgentAuthFatalError(
          'Instance id no longer issued to this agent; restart the instance to be issued a new one.',
        );
      }
      throw new AgentAuthHttpError(
        response.status,
        `Agent registration failed: ${body.error ?? `HTTP ${response.status}`}`,
      );
    }

    const data = (await response.json()) as RegistrationResult;
    this.accessToken = data.accessToken;
    this.refreshTokenValue = data.refreshToken;
    // A re-connect must resend the minted id, or the backend mints another
    // and the instance's PubNub identity no longer matches it.
    if (registrationPayload.instanceId === undefined && typeof data.instanceId === 'string') {
      this.registrationPayload = { ...registrationPayload, instanceId: data.instanceId };
    }
    return data;
  }

  /**
   * Get the current access token (JWT). Returns null if init() has not been called.
   */
  getAccessToken(): string | null {
    return this.accessToken;
  }

  /**
   * Get the API key.
   */
  getApiKey(): string {
    return this.apiKey;
  }

  /** Gets every control token a refresh brings, renewal or fallback re-connect; not the first connect's. */
  onControlToken(listener: (token: ControlToken) => void): void {
    this.controlTokenListener = listener;
  }

  /**
   * Refresh the JWT. Uses a Promise-based mutex so concurrent callers
   * share a single refresh request instead of racing.
   */
  async refresh(): Promise<void> {
    if (this.refreshLock) {
      // Another refresh is already in progress — wait for it
      await this.refreshLock;
      return;
    }

    await this.locked(this._doRefresh());
  }

  /** Resolves true once the listener has been given the renewed token. */
  async renewControlToken(instanceId: string): Promise<boolean> {
    while (this.refreshLock) await this.refreshLock.catch(() => undefined);
    return (await this.locked(this._doRefresh(instanceId))) !== null;
  }

  private async locked<T>(run: Promise<T>): Promise<T> {
    this.refreshLock = run;
    try {
      return await run;
    } finally {
      if (this.refreshLock === run) this.refreshLock = null;
    }
  }

  private emitControlToken(body: { pamToken?: unknown; pamTokenTtlMinutes?: unknown }): ControlToken | null {
    const token = controlTokenOf(body);
    if (token) this.controlTokenListener?.(token);
    return token;
  }

  /**
   * Perform the actual refresh call. On REFRESH_TOKEN_INVALID, falls back
   * to full re-init. On API_KEY_INVALID, throws a fatal error. On a 429, and
   * then without a request until its Retry-After elapses, throws
   * RateLimitedError. Resolves with the control token the response brought.
   */
  private async _doRefresh(instanceId?: string): Promise<ControlToken | null> {
    const url = `${this.baseUrl}/api/v1/auth/agent/refresh`;
    this.rateLimit.check('Token refresh');

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'Content-Type': 'application/json',
    };
    injectAffinity(headers);

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        refreshToken: this.refreshTokenValue,
        ...(instanceId !== undefined ? { instanceId } : {}),
      }),
    });

    captureAffinity(response.headers);

    if (response.status === HTTP_TOO_MANY_REQUESTS) {
      throw this.rateLimit.record('Token refresh', response);
    }
    if (response.ok) {
      const data = (await response.json()) as {
        accessToken: string;
        refreshToken: string;
        pamToken?: unknown;
        pamTokenTtlMinutes?: unknown;
      };
      this.accessToken = data.accessToken;
      this.refreshTokenValue = data.refreshToken;
      return this.emitControlToken(data);
    }

    // Parse error response
    const body = (await response.json().catch(() => ({}))) as ErrorResponse;

    if (body.code === ERROR_CODE_REFRESH_TOKEN_INVALID) {
      // Refresh token invalid — re-register (idempotent)
      if (!this.registrationPayload) {
        throw new Error(
          'Cannot re-register: no registration payload stored. Call init() with a payload first.',
        );
      }
      // A new connect mints a new control token, which supersedes the old one.
      return this.emitControlToken(await this.init(this.registrationPayload));
    }

    if (body.code === ERROR_CODE_AGENT_FORCED_OFFLINE) {
      // Forced offline by an administrator — fatal. Must NOT fall into the
      // re-init path above, which would re-register and bypass the ban.
      throw new AgentAuthFatalError(forcedOfflineMessage());
    }

    if (body.code === ERROR_CODE_API_KEY_INVALID) {
      throw new AgentAuthFatalError(
        `API key invalid or revoked: ${body.error ?? 'API_KEY_INVALID'}`,
      );
    }

    // Unknown error
    throw new AgentAuthHttpError(
      response.status,
      `Token refresh failed: ${body.error ?? `HTTP ${response.status}`}`,
    );
  }

  /**
   * Fetch wrapper that automatically attaches the Bearer token and
   * retries once on 401 after refreshing the token. Injects the cached
   * `X-Write-Affinity` header on outgoing requests and captures any new
   * value from responses, so every call through AgentAuth participates
   * in read-replica routing automatically — no per-call-site wiring
   * required.
   */
  async authenticatedFetch(url: string, init?: RequestInit): Promise<Response> {
    const doFetch = async (token: string): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set('Authorization', `Bearer ${token}`);
      if (!headers.has(PROTOCOL_VERSION_HEADER)) {
        headers.set(PROTOCOL_VERSION_HEADER, CURRENT_PROTOCOL_VERSION);
      }
      const affinity: Record<string, string> = {};
      injectAffinity(affinity);
      for (const [k, v] of Object.entries(affinity)) {
        headers.set(k, v);
      }
      const response = await fetch(url, { ...init, headers });
      captureAffinity(response.headers);
      return response;
    };

    // First attempt
    const token = this.accessToken;
    if (!token) {
      throw new Error('AgentAuth not initialized — call init() first');
    }

    const response = await doFetch(token);

    if (response.status !== 401) {
      return response;
    }

    // 401 — refresh and retry once
    await this.refresh();

    const newToken = this.accessToken;
    if (!newToken) {
      throw new Error('Failed to obtain access token after refresh');
    }

    return doFetch(newToken);
  }
}
