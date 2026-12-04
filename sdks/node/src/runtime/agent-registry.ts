/**
 * Agent Registry - REST-based agent card storage and discovery.
 *
 * All registry operations (register, fetch, get, remove) use the server-side
 * REST endpoints at /api/v1/registry/agents which handle registry metadata operations,
 * membership indexing, and audit events server-side.
 */

import os from 'node:os';
import {
  registryAllChannel,
  registryTagChannel,
  registryVisibilityChannel,
  registryLogChannel,
  normalizeTagSlug,
} from './channel-manager.js';
import { getEnv } from '../env.js';
import { log as baseLog } from './logger.js';
import { AgentAuthHttpError, type AgentAuth, type RegistrationPayload } from './agent-auth.js';
import {
  CURRENT_PROTOCOL_VERSION,
  connectProtocolVersions,
  SDK_VERSION,
  PROTOCOL_VERSION_HEADER,
} from './protocol-version.js';
import { captureAffinity, injectAffinity } from './write-affinity.js';

const log = (level: 'warn', message: string, meta?: Record<string, unknown>): void =>
  baseLog('[AgentRegistry]', level, message, meta);

// ============================================================================
// Types
// ============================================================================

/**
 * Scaling configuration for multi-instance support.
 */
export interface AgentScaling {
  expectedInstances: number;
  concurrency: number;
  maxPendingBacklog?: number;    // Default: 10 (applied at read time by On Interval function)
  maxRunningTimeSec?: number;    // No default (if unset, stuck-running detection is skipped)
}

/**
 * Tag object within an AgentCard.
 */
export interface AgentTag {
  id: string;
  name: string;
  description?: string;
  examples?: string[];
}

/**
 * Agent card payload (input schema) — authored by developers in agent-card.json.
 *
 * Uses the 9-section structure: identity, capabilities, io, streams,
 * security, services, tags, extensions, runtime.
 */
export interface AgentCard {
  identity: {
    agentName: string;
    displayName: string;
    description: string;
    version: string;
    provider: { organization: string; url?: string };
    documentationUrl?: string;
    repositoryUrl?: string;
    iconUrl?: string;
  };
  capabilities: {
    taskKinds: Array<'request' | 'pipe'>;
  };
  io?: {
    inputs?: Array<{
      id: string;
      description?: string;
      contentType: string;
      required: boolean;
      example?: unknown;
      schema?: unknown;
    }>;
    outputs?: Array<{
      id: string;
      description?: string;
      contentType: string;
      guaranteed: boolean;
      example?: unknown;
      schema?: unknown;
    }>;
  };
  streams?: Record<string, {
    direction: string;
    format: string;
    description?: string;
    affinity?: string;
    schema?: unknown;
    outboundSchema?: unknown;
    inboundSchema?: unknown;
    contentType?: string;
  }>;
  security?: {
    encryption?: {
      required: boolean;
      algorithm: string;
      consumerKeyRequired: boolean;
      agentPublicKey?: string;
      agentKeyUrl?: string;
      documentationUrl?: string;
    };
  };
  services?: {
    webhooks?: boolean;
  };
  tags: AgentTag[];
  extensions?: Record<string, unknown>;
  runtime?: {
    handler?: string;
    handlerExport?: string;
    concurrency?: number;
    expectedInstances?: number;
    maxPendingBacklog?: number;
    maxRunningTimeSec?: number;
    /**
     * The most sessions one instance holds at once (1 to 256).
     *
     * @experimental Part of the sessions preview; see {@link SessionProviderOptions}.
     */
    maxSessions?: number;
    /** @experimental Part of the sessions preview; see {@link SessionProviderOptions}. */
    maxSessionIdleSec?: number;
    /** @experimental Part of the sessions preview; see {@link SessionProviderOptions}. */
    maxExchangeSec?: number;
  };
  connections?: Array<{
    integration: string;
    scopes: string[];
    /** Defaults to true: Blocks refuses a task until the user has connected and approved. */
    required?: boolean;
  }>;
}

/**
 * Agent card payload (output/public schema) — served by the API.
 * Same as AgentCard minus the `runtime` section.
 */
export interface OutputAgentCard {
  identity: {
    agentName: string;
    displayName: string;
    description: string;
    version: string;
    provider: { organization: string; url?: string };
    documentationUrl?: string;
    repositoryUrl?: string;
    iconUrl?: string;
  };
  capabilities: {
    taskKinds: Array<'request' | 'pipe'>;
  };
  io?: AgentCard['io'];
  streams?: AgentCard['streams'];
  security?: AgentCard['security'];
  services?: AgentCard['services'];
  tags: AgentTag[];
  extensions?: Record<string, unknown>;
  connections?: AgentCard['connections'];
}

/**
 * Agent entry returned from registry queries.
 */
export interface AgentEntry {
  /** Agent name identifier */
  agentName: string;
  /** Display name */
  displayName: string;
  /** Human-readable description */
  description?: string;
  /** Tag objects from agent card */
  tags?: AgentTag[];
  /** Multi-instance scaling configuration */
  scaling?: AgentScaling;
  /** Full agent card payload */
  card?: AgentCard;
  /** Optional card reference (PubNub File ID or URL) */
  cardRef?: string;
  /** Optional short summary for list views */
  cardSummary?: string;
  /** Listing visibility */
  listing: 'private' | 'public';
  /** Server-derived billing tier. 'paid' when any pricing field > 0, else 'free'. */
  billingMode?: 'free' | 'paid';
  /** Creation timestamp (ISO string) */
  createdAt?: string;
  /** Last update timestamp (ISO string) */
  updatedAt?: string;
}

/**
 * Options for registering an agent.
 */
export interface ConnectAgentOptions {
  /**
   * @deprecated Omit it: the backend mints the instance id at connect and
   * `connectAgent` returns it. A caller-chosen id still connects, the way an
   * SDK from before the session wire did.
   */
  instanceId?: string;
  /**
   * @internal Billing mode — resolved by `startAgentInstance` from the registry
   * GET at boot. NOT a caller-supplied override. To change billing mode,
   * update the agent in the registry and restart the process.
   */
  billingMode: 'free' | 'paid';
  /** Human-readable description */
  description?: string;
  /** Tag objects advertised by this agent */
  tags?: AgentTag[];
  /** Multi-instance scaling configuration */
  scaling?: AgentScaling;
  /** Full agent card payload */
  card?: AgentCard;
  /** Optional card reference (PubNub File ID or URL) */
  cardRef?: string;
  /** Optional short summary for list views */
  cardSummary?: string;
  /** Listing visibility */
  listing?: 'private' | 'public';
  /** @experimental Part of the sessions preview; see {@link SessionProviderOptions}. */
  maxSessions?: number;
  /** Actor identifier for audit log */
  actor?: string;
  /** Request ID for audit log correlation */
  requestId?: string;
  baseUrl?: string;
  /** AgentAuth instance for API key-based authentication */
  agentAuth?: AgentAuth;
}

/**
 * Result of fetching the agent registry.
 */
export interface AgentRegistryResult {
  agents: AgentEntry[];
  next?: string;
  totalCount?: number;
}

/**
 * Audit log event for registry changes.
 */
export interface RegistryAuditEvent {
  event:
    | 'registry.agent.upsert'
    | 'registry.agent.delete'
    | 'registry.membership.add'
    | 'registry.membership.remove'
    | 'registry.bootstrap'
    | 'registry.clear';
  ts: number;
  source: string;
  agentName?: string;
  visibility?: 'public' | 'private';
  tags?: string[];
  cardHash?: string;
  cardRef?: string;
  summaryHash?: string;
  channel?: string;
  action?: string;
  requestId?: string;
  actor?: string;
  etags?: { user?: string; memberships?: string };
  note?: string;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Detect the host operating system via Node.js os.platform().
 * Returns the raw platform string (e.g. "linux", "darwin", "win32")
 * or "unknown" if detection fails.
 */
function detectDeviceOs(): string {
  try {
    return os.platform();
  } catch {
    return 'unknown';
  }
}

/**
 * Retry helper for transient network errors (DNS failures, timeouts, etc.)
 */
async function withRetry<T>(fn: () => Promise<T>, maxRetries = 3, baseDelayMs = 500): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      const errorStr = String(err);
      const isTransient =
        errorStr.includes('ENOTFOUND') ||
        errorStr.includes('ETIMEDOUT') ||
        errorStr.includes('ECONNRESET') ||
        errorStr.includes('NetworkIssues');
      if (!isTransient || attempt === maxRetries - 1) {
        throw err;
      }
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.random() * 100;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

// ============================================================================
// REST Helpers
// ============================================================================

function getBaseUrl(overrideUrl?: string): string {
  if (overrideUrl) return overrideUrl.replace(/\/+$/, '');
  throw new Error('[AgentRegistry] baseUrl is required: provide it via options or CDM config');
}

function registryUrl(query?: Record<string, string>, baseUrl?: string): string {
  let url = `${getBaseUrl(baseUrl)}/api/v1/registry/agents`;
  if (query) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') params.set(k, v);
    }
    const qs = params.toString();
    if (qs) url += '?' + qs;
  }
  return url;
}

async function registryFetch<T>(url: string, init?: RequestInit): Promise<{ data: T; status: number } | null> {
  const headers = new Headers(init?.headers);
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

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    const json = (await response.json().catch(() => ({}))) as {
      code?: string;
      message?: string;
    };
    const message = json.message ?? `HTTP ${response.status}`;
    throw new Error(`[AgentRegistry] Request failed: ${message}`);
  }

  const data = (await response.json()) as T;
  return { data, status: response.status };
}

// ============================================================================
// Response Mapping
// ============================================================================

interface ServerAgent {
  agentName: string;
  name?: string;
  description?: string;
  tags?: AgentTag[];
  listing?: 'private' | 'public';
  billingMode?: 'free' | 'paid';
  card?: AgentCard;
  cardRef?: string;
  cardSummary?: string;
  scaling?: AgentScaling;
  registeredAt?: string;
}

function mapServerAgentToEntry(agent: ServerAgent): AgentEntry {
  return {
    agentName: agent.agentName,
    displayName: agent.name ?? agent.agentName,
    description: agent.description,
    tags: agent.tags,
    scaling: agent.scaling,
    card: agent.card,
    cardRef: agent.cardRef,
    cardSummary: agent.cardSummary,
    listing: agent.listing ?? 'public',
    billingMode: agent.billingMode,
    createdAt: agent.registeredAt,
  };
}

// ============================================================================
// Registry Operations
// ============================================================================

/**
 * Reject the legacy `skills` field on an agent-card. `skills` was renamed
 * to `tags`; there is no wire/SDK alias. Without this guard, JS callers
 * who still pass `{ skills: [...] }` (e.g. reading a stale
 * `agent-card.json` from disk) would silently send the field over the
 * wire and only see the backend's generic rejection. This fails fast on
 * the client side with an actionable error.
 */
function assertNoLegacySkillsField(card: unknown): void {
  if (!card || typeof card !== 'object') return;
  if (!('skills' in card)) return;
  throw new Error(
    '[blocks-sdk] agent-card field `skills` was renamed to `tags`. ' +
      'Action: rename the field in your code (or in any agent-card.json you load) — ' +
      'same shape, only the key name changes. This SDK ships no compatibility alias. ' +
      'If you publish via `blocks-cli`, upgrading the CLI rewrites the field for you, ' +
      'but programmatic callers (this SDK) must rename.',
  );
}

/** A 400 that names `instanceId`: the answer to an id-less connect from a backend that does not mint. */
function predatesMinting(err: unknown): boolean {
  return err instanceof AgentAuthHttpError && err.status === 400 && /\binstanceId:/.test(err.message);
}

/**
 * Register or update an agent in the registry via REST.
 *
 * Sends a POST request to the dedicated registry endpoint which handles
 * all registry metadata operations (UUID metadata, memberships, audit events)
 * server-side.
 */
export async function connectAgent(
  agentName: string,
  options: ConnectAgentOptions,
): Promise<{
  pamToken?: string;
  pamTokenTtlMinutes?: number;
  agentId?: string;
  controlChannel?: string;
  instanceChannel?: string;
  instanceId: string;
}> {
  if (!/^[a-zA-Z0-9_]+$/.test(agentName)) {
    throw new Error(
      'agentName must contain only alphanumeric characters and underscores (no hyphens)',
    );
  }

  assertNoLegacySkillsField(options.card);

  const url = registryUrl(undefined, options.baseUrl);

  const cliVersion = getEnv('BLOCKS_CLI_VERSION');

  const ownInstanceId = options.instanceId !== undefined;
  const payload: RegistrationPayload = {
    agentName,
    ...(ownInstanceId ? { instanceId: options.instanceId } : {}),
    billingMode: options.billingMode,
    listing: options.listing,
    expectedInstances: options.scaling?.expectedInstances,
    concurrency: options.scaling?.concurrency,
    maxPendingBacklog: options.scaling?.maxPendingBacklog,
    maxRunningTimeSec: options.scaling?.maxRunningTimeSec,
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    deviceOs: detectDeviceOs(),
    sdkLanguage: 'Node',
    sdkVersion: SDK_VERSION,
    protocolVersions: connectProtocolVersions(ownInstanceId),
    preferredProtocolVersion: CURRENT_PROTOCOL_VERSION,
  };

  if (cliVersion) {
    payload.cliVersion = cliVersion;
  }

  let pamToken: string | undefined;

  // When AgentAuth is available, delegate registration to AgentAuth.init().
  // Registration is the auth entry point — AgentAuth.init() sends the
  // registration payload with the API key and stores the resulting tokens.
  if (!options.agentAuth) {
    throw new Error(
      '[AgentRegistry] agentAuth is required. Set BLOCKS_API_KEY and pass agentAuth to connectAgent.',
    );
  }

  const agentAuth = options.agentAuth;
  let sentInstanceId = options.instanceId;
  const result = await withRetry(async () => agentAuth.init(payload)).catch(async (err: unknown) => {
    if (ownInstanceId || !predatesMinting(err)) throw err;
    // A backend from before minting requires an instanceId; connect to it the
    // way an SDK from before minting does. A minting backend never answers so.
    log('warn', 'the backend does not mint instance ids yet; connecting with one chosen locally', {
      event: 'instance_id_minting_unavailable',
    });
    sentInstanceId = `AG-${agentName}-${crypto.randomUUID()}`;
    const legacy = { ...payload, instanceId: sentInstanceId, protocolVersions: connectProtocolVersions(true) };
    return withRetry(async () => agentAuth.init(legacy));
  });
  pamToken = result.pamToken ?? undefined;
  const instanceId = result.instanceId ?? sentInstanceId;
  if (!instanceId) {
    throw new Error('Connect response missing instanceId — server may be outdated');
  }
  return {
    pamToken,
    pamTokenTtlMinutes:
      typeof result.pamTokenTtlMinutes === 'number' && result.pamTokenTtlMinutes > 0 ? result.pamTokenTtlMinutes : undefined,
    agentId: result.agentId as string | undefined,
    controlChannel: result.controlChannel as string | undefined,
    instanceChannel: typeof result.instanceChannel === 'string' ? result.instanceChannel : undefined,
    instanceId,
  };
}

/**
 * Get a single agent by name.
 *
 * Pass `apiKey` to authenticate the lookup. Without it, the registry endpoint
 * returns 404 for private agents (existence-privacy) and the SDK cannot
 * resolve its own published record — leaving keyset routing stranded on the
 * playground default while connect mints a PAM token for the network keyset.
 */
export async function getAgent(
  agentName: string,
  options?: { baseUrl?: string; apiKey?: string },
): Promise<AgentEntry | null> {
  const url = registryUrl({ agentName }, options?.baseUrl);

  const init: RequestInit | undefined = options?.apiKey
    ? { headers: { Authorization: `Bearer ${options.apiKey}` } }
    : undefined;

  const result = await withRetry(async () =>
    registryFetch<{ agent: ServerAgent }>(url, init),
  );

  if (!result) return null;
  return mapServerAgentToEntry(result.data.agent);
}

/** Shared options for the exported registry list helpers. */
interface ListOptions {
  limit?: number;
  cursor?: string;
  baseUrl?: string;
  /** Bearer credential, sent as `Authorization: Bearer <apiKey>`. Optional on
   *  Blocks Network, where the listing is world-readable; required on a Blocks
   *  Enterprise deployment, which returns an empty page to an unauthenticated
   *  caller. */
  apiKey?: string;
}

/**
 * The one request path behind every registry list helper: build the URL, attach
 * the credential when there is one, retry, map.
 *
 * Extracted because the three exported helpers differed only in the query they
 * start from. Keeping the request in one place is what stops a newly added helper
 * from shipping without credential support — which on a Blocks Enterprise
 * deployment means an empty list and no error, the least debuggable failure this
 * surface has.
 */
async function fetchAgentList(
  base: Record<string, string>,
  options?: ListOptions,
): Promise<AgentRegistryResult> {
  const query = { ...base };
  if (options?.limit) query.limit = String(options.limit);
  if (options?.cursor) query.cursor = options.cursor;

  const url = registryUrl(query, options?.baseUrl);

  const init: RequestInit | undefined = options?.apiKey
    ? { headers: { Authorization: `Bearer ${options.apiKey}` } }
    : undefined;

  const result = await withRetry(async () =>
    registryFetch<{
      agents: ServerAgent[];
      next?: string | null;
      totalCount?: number;
    }>(url, init),
  );

  if (!result) return { agents: [], totalCount: 0 };

  return {
    agents: result.data.agents.map(mapServerAgentToEntry),
    next: result.data.next ?? undefined,
    totalCount: result.data.totalCount,
  };
}

/**
 * Fetch the agent registry (all agents).
 */
export async function fetchAgentRegistry(
  options?: ListOptions,
): Promise<AgentRegistryResult> {
  return fetchAgentList({ include: 'full' }, options);
}

/**
 * Fetch agents filtered by tag.
 */
export async function fetchAgentsByTag(
  tag: string,
  options?: ListOptions,
): Promise<AgentRegistryResult> {
  return fetchAgentList({ include: 'full', tag }, options);
}

/**
 * Fetch agents filtered by listing type.
 */
export async function fetchAgentsByListing(
  listing: 'private' | 'public',
  options?: ListOptions,
): Promise<AgentRegistryResult> {
  return fetchAgentList({ include: 'full', listing }, options);
}

/**
 * Remove an agent from the registry.
 *
 * Authenticates with an API key — `BLOCKS_API_KEY` — and not with the agent's own
 * runtime credential: removing an agent is a management action, and a runtime
 * holds no management standing. Passing a runtime credential here answered 403.
 *
 * `reason` goes to the audit log. Omitting it is deprecated; it is required from 2027-04-01.
 * A blank `reason` throws rather than being treated as omitted.
 */
export async function removeAgent(
  agentName: string,
  options?: { baseUrl?: string; reason?: string },
): Promise<boolean> {
  const reason = options?.reason?.trim();
  // A blank reason is a caller bug (e.g. an empty variable), not an omission.
  if (options?.reason !== undefined && !reason) {
    throw new Error('[AgentRegistry] removeAgent reason must not be blank');
  }
  const url = registryUrl({ agentName }, options?.baseUrl);

  const afToken = getEnv('BLOCKS_API_KEY');
  if (!reason) {
    log('warn', 'removeAgent called without a reason; a reason will be required from 2027-04-01', { agentName });
  }
  const result = await withRetry(async () =>
    registryFetch<{ agentName: string; status: string }>(url, {
      method: 'DELETE',
      headers: {
        ...(afToken ? { Authorization: `Bearer ${afToken}` } : {}),
        ...(reason ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(reason ? { body: JSON.stringify({ reason }) } : {}),
    }),
  );

  return result !== null;
}

// ============================================================================
// Re-exports for convenience
// ============================================================================

export {
  detectDeviceOs,
  registryAllChannel,
  registryTagChannel,
  registryVisibilityChannel,
  registryLogChannel,
  normalizeTagSlug,
};
