import { TaskClient, BLOCKS_MAX_UPLOAD_BYTES } from '@blocks-network/sdk';

import { sharedDeps } from './deps.js';
import { orgIdFromConsumerJwt } from './credential-org.js';
import { TaskClientCache } from './task-client-cache.js';
import { DEFAULT_HTTP_MAX_FILE_BYTES, MAX_FILE_BYTES_ENV } from './hosted-files.js';
import { GrantRefusedError, GrantSource, exchangeMcpToken, redactSecrets } from './oauth-grant.js';
import { readMcpToken } from './oauth-resource.js';
import type { ToolDeps, TaskClientLike } from './tools.js';

export interface RequestScope {
  deps: ToolDeps;
  /** Rejects with GrantRefusedError (answer 401) or any other error (answer 503). */
  authorize(): Promise<void>;
  /** Blanks both tokens in text bound for the client, whatever echoed them. */
  redact(text: string): string;
  close(): void;
}

export type HostedTaskClientCache = TaskClientCache<TaskClient, GrantSource>;

export const HTTP_MAX_TIMEOUT_MS = 300_000;
export const HTTP_PROGRESS_INTERVAL_MS = 20_000;

const DEFAULT_CACHE_MAX = 500;
const DEFAULT_IDLE_TTL_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;

export interface TaskClientCacheConfig {
  maxEntries: number;
  idleTtlMs: number;
}

function positiveInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < 1 || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`${name} must be a positive integer, got "${raw}".`);
  }
  return Number(raw);
}

export function parseTaskClientCacheConfig(env: NodeJS.ProcessEnv): TaskClientCacheConfig {
  return {
    maxEntries: positiveInteger(env, 'MCP_TASK_CLIENT_CACHE_MAX', DEFAULT_CACHE_MAX),
    idleTtlMs: positiveInteger(env, 'MCP_TASK_CLIENT_IDLE_TTL_MS', DEFAULT_IDLE_TTL_MS),
  };
}

/** How long in-flight calls may run after SIGTERM before their connections are closed. */
export function parseShutdownGraceMs(env: NodeJS.ProcessEnv): number {
  return positiveInteger(env, 'MCP_SHUTDOWN_GRACE_MS', DEFAULT_SHUTDOWN_GRACE_MS);
}

export const BILLING_TOOLS_ENV = 'MCP_BILLING_TOOLS';

export function parseBillingTools(env: NodeJS.ProcessEnv): boolean {
  const raw = env[BILLING_TOOLS_ENV]?.trim();
  if (!raw || raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${BILLING_TOOLS_ENV} must be "true" or "false", got "${raw}".`);
}

export function parseHttpMaxFileBytes(
  env: NodeJS.ProcessEnv,
  maxUploadBytes: number = BLOCKS_MAX_UPLOAD_BYTES,
): number {
  const maxBytes = positiveInteger(env, MAX_FILE_BYTES_ENV, DEFAULT_HTTP_MAX_FILE_BYTES);
  if (maxBytes > maxUploadBytes) {
    throw new Error(`${MAX_FILE_BYTES_ENV} must be at most the SDK upload limit of ${maxUploadBytes} bytes, got ${maxBytes}.`);
  }
  return maxBytes;
}

/** The listener passes only MCP-token-shaped bearers, so every entry has a grant. */
function requireGrant(grant: GrantSource | undefined): GrantSource {
  if (!grant) throw new GrantRefusedError();
  return grant;
}

export function createTaskClientCache(config: TaskClientCacheConfig): HostedTaskClientCache {
  return new TaskClientCache<TaskClient, GrantSource>({
    ...config,
    openGrant: (bearer, entry) => {
      const token = readMcpToken(bearer);
      if (!token) return undefined;
      const exchange = async () => exchangeMcpToken({ baseUrl: await sharedDeps.getBaseUrl(), bearer });
      return new GrantSource(exchange, entry, token.expiresAt);
    },
    createClient: async (_bearer, billingMode, onAuthError, grant) =>
      TaskClient.create({ tokenProvider: requireGrant(grant).tokenProvider, billingMode, onAuthError }),
    resolveOrgId: async (_bearer, grant) => orgIdFromConsumerJwt((await requireGrant(grant).get()).token),
  });
}

/** A backstop: the tools refuse local paths over HTTP before they reach these. */
function refuseLocalFiles(): never {
  throw new Error('Local file paths are not available when the server runs over HTTP.');
}

export function createHttpRequestScopeBuilder(
  cache: HostedTaskClientCache,
  maxFileBytes: number = DEFAULT_HTTP_MAX_FILE_BYTES,
  billingTools = true,
): (bearer: string) => RequestScope {
  return (bearer) => {
    const lease = cache.acquire(bearer);
    const grant = lease.grant;
    const grantToken = async () => (await requireGrant(grant).get()).token;
    const deps: ToolDeps = {
      ...sharedDeps,
      getApiKey: grantToken,
      getOrgId: () => lease.getOrgId(),
      getTaskClient: (billingMode = 'free') =>
        lease.getTaskClient(billingMode) as unknown as Promise<TaskClientLike>,
      validateFilePath: refuseLocalFiles,
      resolveSavePath: refuseLocalFiles,
      writeFile: refuseLocalFiles,
      fileSize: refuseLocalFiles,
      filePartFromPath: refuseLocalFiles,
      maxTimeoutMs: HTTP_MAX_TIMEOUT_MS,
      progressIntervalMs: HTTP_PROGRESS_INTERVAL_MS,
      hostedFileMaxBytes: maxFileBytes,
      billingTools,
    };
    return {
      deps,
      authorize: async () => void (await grantToken()),
      redact: (text) => redactSecrets(text, [bearer, ...(grant?.issuedTokens() ?? [])]),
      close: () => lease.release(),
    };
  };
}
