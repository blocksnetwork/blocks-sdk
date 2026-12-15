/**
 * Tool handlers for the Blocks Network MCP server.
 *
 * Each handler is a pure function that takes its dependencies (clients,
 * registry helpers, fs/path utilities) so it can be unit-tested without
 * touching the network or the filesystem.
 */

import { statSync } from 'node:fs';
import {
  textPart,
  filePart,
  filePartFromPath,
  type TaskInfo,
  type SendMessageRequestPart,
} from '@blocks-network/sdk';

import type { ApiKeySource, ListAgentsResult } from './registry-list.js';
import {
  MAX_AGENT_NAMES,
  AGENT_NAME_PATTERN,
  type AgentStatusResponse,
} from './agent-status.js';
import type { ConsumerBalance, TopUpSession } from './billing.js';
import { invalidIdMessage, type ToolIds } from './ids.js';
import { resolveTimeoutMs, watchLongCall, type LongCallWatch, type ToolCallContext } from './long-call.js';
import {
  bytesToBase64,
  decodeInlineFile,
  decodeUtf8Exact,
  localPathRefusal,
  overFileCapMessage,
  type InlineFile,
} from './hosted-files.js';

// ============================================================================
// Types — minimal local shapes mirroring @blocks-network/sdk surfaces.
// Using narrow interfaces (instead of importing the SDK classes) keeps
// the tests free of PubNub/runtime dependencies.
// ============================================================================

export interface ArtifactRef {
  fileName?: string;
  mimeType?: string;
  size?: number;
}

export interface DownloadedArtifact {
  fileName?: string;
  mimeType: string;
  data: Uint8Array;
}

export interface StreamDescriptor {
  localDirection: string;
  format: string;
  declaredStream?: string;
  streamId: string;
}

export interface StreamClient {
  events(): AsyncIterable<unknown>;
  bytes(): AsyncIterable<Uint8Array>;
}

export interface StreamRef {
  descriptor: StreamDescriptor;
  open(): StreamClient;
}

export interface ProgressEvent {
  message?: string;
}

export interface TerminalEvent {
  state: string;
  error?: string;
  reason?: string;
}

export interface TaskSessionLike {
  taskId: string;
  onProgress(cb: (event: ProgressEvent) => void): unknown;
  onStream(cb: (ref: StreamRef) => void): unknown;
  listArtifacts(): ArtifactRef[];
  listStreams(): StreamRef[];
  downloadArtifact(ref: ArtifactRef): Promise<DownloadedArtifact>;
  waitForTerminal(timeoutMs?: number): Promise<TerminalEvent>;
  close(): void;
  asyncClose(): Promise<void>;
}

export interface TaskClientLike {
  sendMessage(params: {
    agentName: string;
    requestParts: SendMessageRequestPart[];
    taskKind?: 'request' | 'pipe';
    duration?: number;
  }): Promise<TaskSessionLike>;
  getTask(taskId: string): Promise<TaskInfo>;
  listTasks(params: {
    agentName?: string;
    state?: string;
    limit?: number;
  }): Promise<{ tasks: TaskInfo[]; totalCount?: number }>;
  cancelTask(taskId: string): Promise<unknown>;
  pauseTask(taskId: string): Promise<unknown>;
  resumeTask(taskId: string): Promise<unknown>;
  retryTask(taskId: string): Promise<unknown>;
  connect(params: { taskId: string }): Promise<TaskSessionLike>;
}

export interface AgentEntryLike {
  agentName: string;
  card?: {
    io?: {
      inputs?: Array<{ id: string; contentType: string }>;
    };
  };
  billingMode?: 'free' | 'paid';
}

export interface ToolResult {
  [k: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ToolDeps {
  getBaseUrl(): Promise<string>;
  getApiKey: ApiKeySource;
  getTaskClient(billingMode?: 'free' | 'paid'): Promise<TaskClientLike>;
  getAgentByName(
    agentName: string,
    options: { baseUrl: string; apiKey?: string },
  ): Promise<AgentEntryLike | null>;
  listAgents(options: {
    baseUrl: string;
    getApiKey: ApiKeySource;
    /** Free-text search query (`q`); matches agent name, description, tags, etc. */
    q?: string;
    /** Filter to agents whose provider (organization) name matches (substring). */
    provider?: string;
    tag?: string;
    listing?: 'public' | 'private';
    /** Optional cap on the total number of agents to fetch across all pages. */
    maxAgents?: number;
  }): Promise<ListAgentsResult>;
  validateFilePath(filePath: string): string;
  resolveSavePath(filePath: string): string;
  writeFile(filePath: string, data: Uint8Array): void;
  fileSize(path: string): number;
  maxUploadBytes: number;
  filePartFromPath: typeof filePartFromPath;
  textPart: typeof textPart;
  getOrgId(): string | undefined | Promise<string | undefined>;
  fetchAgentStatus(options: {
    baseUrl: string;
    apiKey?: string;
    agentNames: string[];
  }): Promise<AgentStatusResponse>;
  getConsumerBalance(options: {
    baseUrl: string;
    apiKey: string;
    orgId: string;
  }): Promise<ConsumerBalance>;
  createConsumerTopUp(options: {
    baseUrl: string;
    apiKey: string;
    orgId: string;
    amountUsd: number;
  }): Promise<TopUpSession>;
  maxTimeoutMs?: number;
  progressIntervalMs?: number;
  /** Set only over HTTP: files travel inline as base64 up to this size, and local paths are refused. */
  hostedFileMaxBytes?: number;
  /** Set only over HTTP: false leaves check_balance and request_topup out of tools/list. */
  billingTools?: boolean;
}

// ============================================================================
// Helpers
// ============================================================================

const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled']);

function resolveBillingMode(task: TaskInfo): 'free' | 'paid' {
  const mode = task.billingMode as string | undefined;
  return mode === 'paid' ? 'paid' : 'free';
}

function toolError(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function invalidIds(ids: ToolIds): ToolResult | null {
  const message = invalidIdMessage(ids);
  return message ? toolError(message) : null;
}

function isTextLikeContentType(ct: string): boolean {
  return ct.startsWith('text/') || ct === 'application/json' || ct.endsWith('+json');
}

function isTextMimeType(mimeType: string): boolean {
  return mimeType.startsWith('text/') || mimeType === 'application/json';
}

function artifactSummary(fileName: string | undefined, mimeType: string, bytes: number, note = ''): string {
  return `[artifact: ${fileName ?? 'unnamed'}] (${mimeType}, ${bytes} bytes${note})`;
}

const UNDECLARED_REF_NOTE = 'size or type not declared, not downloaded';

/** A ref is the agent's own JSON, so its fields are checked as unknowns. */
function declaredSizeAndType(ref: ArtifactRef): { mimeType: string; size: number } | null {
  const { mimeType, size }: { mimeType?: unknown; size?: unknown } = ref;
  if (typeof mimeType !== 'string' || mimeType === '') return null;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return null;
  return { mimeType, size };
}

interface TextBudget {
  readonly maxBytes: number | undefined;
  readonly left: number;
  /** A miss spends the rest, so the text kept is always a prefix. */
  take(bytes: number): boolean;
}

function textBudget(maxBytes: number | undefined): TextBudget {
  let left = maxBytes ?? Infinity;
  return {
    maxBytes,
    get left() {
      return left;
    },
    take(bytes) {
      if (bytes > left) {
        left = 0;
        return false;
      }
      left -= bytes;
      return true;
    },
  };
}

function truncatedNote(budget: TextBudget): string {
  return `(truncated: one result holds at most ${budget.maxBytes} bytes of text)`;
}

function collectProgress(session: TaskSessionLike, watch: LongCallWatch, budget: TextBudget): string[] {
  const lines: string[] = [];
  let dropped = false;
  session.onProgress((event) => {
    if (!event.message) return;
    watch.forward(event.message);
    const line = `[progress] ${event.message}`;
    if (budget.take(Buffer.byteLength(line))) {
      lines.push(line);
    } else if (!dropped) {
      dropped = true;
      lines.push(`[progress] ${truncatedNote(budget)}`);
    }
  });
  return lines;
}

interface StreamOutput {
  label: string;
  chunks: string[];
  truncated: boolean;
}

function streamSections(streams: StreamOutput[], budget: TextBudget): string[] {
  const out: string[] = [];
  for (const s of streams) {
    if (s.chunks.length > 0) out.push(`[stream: ${s.label}]\n${s.chunks.join('')}`);
    if (s.truncated) out.push(`[stream: ${s.label}] ${truncatedNote(budget)}`);
  }
  return out;
}

function hostedTextNote(bytes: number, budget: number, maxBytes: number): string | null {
  if (bytes > maxBytes) return `, over the ${maxBytes}-byte inline limit`;
  if (bytes > budget) return `, not shown: one result holds at most ${maxBytes} bytes of text; use download_artifact`;
  return null;
}

async function appendHostedArtifacts(
  session: TaskSessionLike,
  refs: ArtifactRef[],
  out: string[],
  budget: TextBudget,
  maxBytes: number,
): Promise<void> {
  for (const ref of refs) {
    const { fileName } = ref;
    const declared = declaredSizeAndType(ref);
    if (!declared) {
      out.push(`[artifact: ${fileName ?? 'unnamed'}] (${UNDECLARED_REF_NOTE})`);
      continue;
    }
    const { mimeType, size } = declared;
    const declaredNote = isTextMimeType(mimeType) ? hostedTextNote(size, budget.left, maxBytes) : '';
    if (declaredNote !== null) {
      out.push(artifactSummary(fileName, mimeType, size, declaredNote));
      continue;
    }
    try {
      const { data } = await session.downloadArtifact(ref);
      const note = hostedTextNote(data.length, budget.left, maxBytes);
      const text = note === null ? decodeUtf8Exact(data) : null;
      if (text === null) {
        out.push(artifactSummary(fileName, mimeType, data.length, note ?? ', not valid UTF-8'));
        continue;
      }
      budget.take(data.length);
      out.push(`[artifact: ${fileName ?? 'unnamed'}]\n${text}`);
    } catch {
      out.push(`[artifact: ${fileName ?? 'unnamed'}] (download failed)`);
    }
  }
}

async function appendArtifacts(
  session: TaskSessionLike,
  refs: ArtifactRef[],
  out: string[],
  budget: TextBudget,
): Promise<void> {
  const { maxBytes } = budget;
  if (maxBytes !== undefined) return appendHostedArtifacts(session, refs, out, budget, maxBytes);
  for (const ref of refs) {
    try {
      const downloaded = await session.downloadArtifact(ref);
      if (isTextMimeType(downloaded.mimeType)) {
        const text = new TextDecoder().decode(downloaded.data);
        out.push(`[artifact: ${downloaded.fileName ?? 'unnamed'}]\n${text}`);
      } else {
        out.push(artifactSummary(downloaded.fileName, downloaded.mimeType, downloaded.data.length));
      }
    } catch {
      out.push(`[artifact: ${ref.fileName ?? 'unnamed'}] (download failed)`);
    }
  }
}

// ============================================================================
// Tool params
// ============================================================================

export interface SendTaskParams {
  agentName: string;
  message: string;
  filePath?: string;
  file?: InlineFile;
  inputs?: Record<string, string>;
  taskKind?: 'request' | 'pipe';
  duration?: number;
  timeoutMs?: number;
}

export interface GetTaskParams {
  taskId: string;
}

export interface ListTasksParams {
  agentName?: string;
  state?: string;
  limit?: number;
}

export interface CancelTaskParams {
  taskId: string;
}

export interface ListAgentsParams {
  tag?: string;
  /** Filter to agents whose provider (organization) name matches (substring, case-insensitive). */
  provider?: string;
  listing?: 'public' | 'private';
  limit?: number;
  /**
   * Include agents that have no online instances. Defaults to false: the
   * registry returns every registered agent regardless of whether any
   * instance is currently running, so by default we filter to agents with
   * at least one online instance to avoid surfacing unreachable agents.
   */
  includeOffline?: boolean;
}

export interface SearchAgentsParams {
  /**
   * Free-text search query; matches agent name, description, tags, etc.
   * Optional, but at least one of `query`, `provider`, or `tag` must be
   * supplied — a search with no constraints at all is rejected.
   */
  query?: string;
  /** Filter to agents whose provider (organization) name matches (substring, case-insensitive). */
  provider?: string;
  tag?: string;
  listing?: 'public' | 'private';
  limit?: number;
  /**
   * Include agents that have no online instances. Defaults to false so we
   * only surface agents that can actually take a task. See ListAgentsParams.
   */
  includeOffline?: boolean;
}

export interface GetAgentCardParams {
  agentName: string;
}

export interface ConnectTaskParams {
  taskId: string;
  timeoutMs?: number;
}

export interface DownloadArtifactParams {
  taskId: string;
  fileName: string;
  savePath?: string;
}

export interface TaskIdParams {
  taskId: string;
}

export interface GetAgentStatusParams {
  agentNames: string[];
}

export interface RequestTopUpParams {
  amountUsd: number;
}

// ============================================================================
// send_task
// ============================================================================

export async function sendTask(
  params: SendTaskParams,
  deps: ToolDeps,
  ctx?: ToolCallContext,
): Promise<ToolResult> {
  const invalid = invalidIds({ agentName: params.agentName });
  if (invalid) return invalid;
  const hostedMax = deps.hostedFileMaxBytes;
  if (hostedMax !== undefined && params.filePath !== undefined) return toolError(localPathRefusal('filePath'));
  const inlineFile =
    hostedMax !== undefined && params.file ? decodeInlineFile(params.file, hostedMax) : undefined;
  if (inlineFile && !inlineFile.ok) return toolError(inlineFile.message);

  const baseUrl = await deps.getBaseUrl();
  const apiKey = await deps.getApiKey();
  const entry = await deps.getAgentByName(params.agentName, { baseUrl, apiKey });
  const billingMode: 'free' | 'paid' = entry?.billingMode ?? 'free';
  const client = await deps.getTaskClient(billingMode);

  const declaredInputs = entry?.card?.io?.inputs ?? [];
  const textInput = declaredInputs.find((i) => isTextLikeContentType(i.contentType));
  const fileInput = declaredInputs.find((i) => !isTextLikeContentType(i.contentType));

  const requestParts: SendMessageRequestPart[] = [];
  const textPartId = textInput?.id ?? 'text';
  if ((textInput || declaredInputs.length === 0) && !params.inputs?.[textPartId]) {
    requestParts.push(deps.textPart(params.message, textPartId));
  }

  if (params.filePath) {
    const safePath = deps.validateFilePath(params.filePath);
    const size = deps.fileSize(safePath);
    if (size > deps.maxUploadBytes) {
      return {
        content: [
          {
            type: 'text',
            text: `File too large (${size} bytes). Maximum upload size is ${deps.maxUploadBytes} bytes.`,
          },
        ],
        isError: true,
      };
    }
    requestParts.push(
      await deps.filePartFromPath(safePath, {
        partId: fileInput?.id ?? 'file',
        contentType: fileInput?.contentType,
      }),
    );
  }

  if (inlineFile?.ok) {
    requestParts.push(
      filePart(inlineFile.data, {
        partId: fileInput?.id ?? 'file',
        fileName: inlineFile.name,
        contentType: inlineFile.mimeType ?? fileInput?.contentType,
      }),
    );
  }

  if (params.inputs) {
    for (const [partId, value] of Object.entries(params.inputs)) {
      requestParts.push(deps.textPart(value, partId));
    }
  }

  const session = await client.sendMessage({
    agentName: params.agentName,
    requestParts,
    taskKind: params.taskKind,
    duration: params.duration,
  });

  const timeout = resolveTimeoutMs(params.timeoutMs, deps.maxTimeoutMs);
  const watch = watchLongCall(ctx, deps.progressIntervalMs, `task ${session.taskId}`, () =>
    session.close(),
  );
  const budget = textBudget(deps.hostedFileMaxBytes);
  const progressLines = collectProgress(session, watch, budget);

  try {
    const outcome = await waitForOutcome(session, timeout);
    const output = [`Task ${session.taskId} ${outcome.state}`, ...progressLines];
    await appendArtifacts(session, session.listArtifacts(), output, budget);
    if (outcome.errorLine) output.push(outcome.errorLine);
    session.close();
    return { content: [{ type: 'text', text: output.join('\n') }] };
  } catch (err) {
    session.close();
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Task ${session.taskId} error: ${msg}` }],
      isError: true,
    };
  } finally {
    watch.stop();
  }
}

/**
 * How the task ended, with the "Error:" line of a failed one. The SDK throws for a task that failed needing its
 * user's approval; that is a failed task here too, so its artifacts and streams are still reported.
 */
async function waitForOutcome(
  session: TaskSessionLike,
  timeoutMs: number,
): Promise<{ state: string; errorLine: string | null }> {
  try {
    const terminal = await session.waitForTerminal(timeoutMs);
    return {
      state: terminal.state,
      errorLine:
        terminal.state === 'failed' ? `Error: ${terminal.error ?? terminal.reason ?? 'unknown'}` : null,
    };
  } catch (err) {
    const approval = approvalNeededLine(err);
    if (!approval) throw err;
    return { state: 'failed', errorLine: approval };
  }
}

/** No link: the SDK's RelayedAuthRequiredError carries one written by the called agent. */
function approvalNeededLine(err: unknown): string | null {
  if (!(err instanceof Error) || err.name !== 'RelayedAuthRequiredError') return null;
  const { integration } = err as { integration?: unknown };
  const service = typeof integration === 'string' && integration ? integration : 'an integration';
  return `Error: ${err.message}. The task's user must connect or approve ${service} for this agent in the Blocks dashboard, then send the task again.`;
}

// ============================================================================
// get_task
// ============================================================================

export async function getTask(
  params: GetTaskParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const freeClient = await deps.getTaskClient('free');
  const task = await freeClient.getTask(params.taskId);
  const output = [JSON.stringify(task, null, 2)];

  if (task.state && TERMINAL_STATES.has(task.state)) {
    try {
      const billingMode = resolveBillingMode(task);
      const client = await deps.getTaskClient(billingMode);
      const session = await client.connect({ taskId: params.taskId });
      await appendArtifacts(session, session.listArtifacts(), output, textBudget(deps.hostedFileMaxBytes));
      session.close();
    } catch {
      // connect failed — return task info without artifacts
    }
  }

  return { content: [{ type: 'text', text: output.join('\n') }] };
}

// ============================================================================
// list_tasks
// ============================================================================

export async function listTasks(
  params: ListTasksParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ agentName: params.agentName?.trim() || undefined });
  if (invalid) return invalid;
  const client = await deps.getTaskClient();
  const result = await client.listTasks({
    agentName: params.agentName,
    state: params.state,
    limit: params.limit,
  });
  const lines = result.tasks.map(
    (t: TaskInfo) =>
      `${t.taskId} | ${t.agentName ?? '?'} | ${t.state ?? '?'} | ${t.createdTime ?? ''}`,
  );
  const header = `Tasks (${result.totalCount ?? result.tasks.length} total):`;
  return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
}

// ============================================================================
// cancel_task
// ============================================================================

export async function cancelTask(
  params: CancelTaskParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const client = await deps.getTaskClient();
  await client.cancelTask(params.taskId);
  return { content: [{ type: 'text', text: `Task ${params.taskId} cancelled.` }] };
}

// ============================================================================
// list_agents
// ============================================================================

export async function listAgents(
  params: ListAgentsParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const baseUrl = await deps.getBaseUrl();
  const result = await deps.listAgents({
    baseUrl,
    getApiKey: deps.getApiKey,
    provider: params.provider,
    tag: params.tag,
    listing: params.listing,
    maxAgents: params.limit,
  });

  const total = result.totalCount ?? result.agents.length;

  // The registry returns every registered agent regardless of whether any
  // instance is currently running. Default to online-only so we never
  // surface agents that can't actually take a task; `includeOffline` opts
  // back into the full registry view.
  if (params.includeOffline) {
    const lines = result.agents.map(formatAgentRow);
    const header = `Agents (${result.agents.length} of ${total} total):`;
    return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
  }

  const online = await filterOnlineAgents(result.agents, baseUrl, deps);
  const lines = online.map(formatAgentRow);
  const header = `Agents (${online.length} online of ${total} total):`;
  return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
}

// ============================================================================
// search_agent
// ============================================================================

export async function searchAgents(
  params: SearchAgentsParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const query = params.query?.trim();
  const provider = params.provider?.trim();
  const tag = params.tag?.trim();

  // A search needs at least one constraint. Provider- or tag-only searches are
  // valid (e.g. "every agent from Hamilton"); only a completely empty request
  // is rejected, since that's just an unfiltered list and should use
  // list_agents instead.
  if (!query && !provider && !tag) {
    return {
      content: [
        {
          type: 'text',
          text: 'Provide at least one of `query`, `provider`, or `tag` to search. To list every agent without a filter, use list_agents.',
        },
      ],
      isError: true,
    };
  }

  const baseUrl = await deps.getBaseUrl();
  const result = await deps.listAgents({
    baseUrl,
    getApiKey: deps.getApiKey,
    q: query,
    provider,
    tag,
    listing: params.listing,
    maxAgents: params.limit,
  });

  const total = result.totalCount ?? result.agents.length;

  // Describe whatever constraints were actually applied so the header reflects
  // a provider/tag-only search as accurately as a free-text one.
  const criteria = describeSearchCriteria(query, provider, tag);

  // Mirror list_agents: default to online-only so we never surface agents
  // that can't actually take a task; `includeOffline` opts back into the
  // full set of matches.
  if (params.includeOffline) {
    const lines = result.agents.map(formatAgentRow);
    const header = `Agents ${criteria} (${result.agents.length} of ${total} total):`;
    return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
  }

  const online = await filterOnlineAgents(result.agents, baseUrl, deps);
  const lines = online.map(formatAgentRow);
  const header = `Agents ${criteria} (${online.length} online of ${total} total):`;
  return { content: [{ type: 'text', text: [header, ...lines].join('\n') }] };
}

function formatAgentRow(a: ListAgentsResult['agents'][number]): string {
  const tags = a.tags?.map((t) => t.name).join(', ') ?? '';
  const provider = a.orgName ?? '';
  return `${a.agentName} | ${a.name ?? a.agentName} | ${provider} | ${a.listing ?? 'public'} | ${tags}`;
}

/**
 * Build the result-header phrase from whichever search constraints were
 * applied, e.g. `matching "trans"`, `from provider "Hamilton"`, or
 * `matching "trans" from provider "Hamilton" with tag "data"`. At least one
 * constraint is always present (the handler rejects an empty search).
 */
function describeSearchCriteria(
  query: string | undefined,
  provider: string | undefined,
  tag: string | undefined,
): string {
  const parts: string[] = [];
  if (query) parts.push(`matching "${query}"`);
  if (provider) parts.push(`from provider "${provider}"`);
  if (tag) parts.push(`with tag "${tag}"`);
  return parts.join(' ');
}

/**
 * Keep only agents that have at least one online instance, as reported by
 * the agent-status service. Agent names that the status endpoint can't
 * accept (too many, or invalid characters) are queried in valid batches;
 * any name that's unqueryable is treated as offline and dropped.
 */
async function filterOnlineAgents(
  agents: ListAgentsResult['agents'],
  baseUrl: string,
  deps: ToolDeps,
): Promise<ListAgentsResult['agents']> {
  const queryable = agents.filter((a) => AGENT_NAME_PATTERN.test(a.agentName));
  if (queryable.length === 0) return [];

  const online = new Set<string>();
  for (let i = 0; i < queryable.length; i += MAX_AGENT_NAMES) {
    const batch = queryable.slice(i, i + MAX_AGENT_NAMES);
    const status = await deps.fetchAgentStatus({
      baseUrl,
      apiKey: await deps.getApiKey(),
      agentNames: batch.map((a) => a.agentName),
    });
    for (const [name, info] of Object.entries(status.agents)) {
      if ((info.onlineCount ?? 0) > 0) online.add(name);
    }
  }

  return agents.filter((a) => online.has(a.agentName));
}

// ============================================================================
// get_agent_card
// ============================================================================

export async function getAgentCard(
  params: GetAgentCardParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ agentName: params.agentName });
  if (invalid) return invalid;
  const baseUrl = await deps.getBaseUrl();
  const apiKey = await deps.getApiKey();
  const entry = await deps.getAgentByName(params.agentName, { baseUrl, apiKey });
  if (!entry) {
    return {
      content: [{ type: 'text', text: `Agent "${params.agentName}" not found.` }],
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(entry.card ?? entry, null, 2) }],
  };
}

// ============================================================================
// connect_task
// ============================================================================

export async function connectTask(
  params: ConnectTaskParams,
  deps: ToolDeps,
  ctx?: ToolCallContext,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const freeClient = await deps.getTaskClient('free');
  const task = await freeClient.getTask(params.taskId);
  const billingMode = resolveBillingMode(task);
  const client = await deps.getTaskClient(billingMode);
  const session = await client.connect({ taskId: params.taskId });

  const timeout = resolveTimeoutMs(params.timeoutMs, deps.maxTimeoutMs);
  const watch = watchLongCall(ctx, deps.progressIntervalMs, `task ${params.taskId}`, () =>
    session.close(),
  );
  const budget = textBudget(deps.hostedFileMaxBytes);
  const progressLines = collectProgress(session, watch, budget);
  const streamOutputs: StreamOutput[] = [];
  const streamDrains: Promise<void>[] = [];

  const drainStream = (streamRef: StreamRef) => {
    const dir = streamRef.descriptor.localDirection;
    if (dir !== 'inbound' && dir !== 'bidirectional') return;
    const format = streamRef.descriptor.format;
    const label = streamRef.descriptor.declaredStream ?? streamRef.descriptor.streamId;
    const entry: StreamOutput = { label, chunks: [], truncated: false };
    streamOutputs.push(entry);
    const keep = (text: string) => {
      if (budget.take(Buffer.byteLength(text))) entry.chunks.push(text);
      else entry.truncated = true;
    };
    try {
      const streamClient = streamRef.open();
      const drain = (async () => {
        if (format === 'events') {
          for await (const event of streamClient.events()) keep(JSON.stringify(event) + '\n');
        } else {
          const decoder = new TextDecoder();
          for await (const chunk of streamClient.bytes()) keep(decoder.decode(chunk, { stream: true }));
        }
      })();
      streamDrains.push(drain.catch(() => {}));
    } catch {
      // stream already ended or terminal
    }
  };

  for (const ref of session.listStreams()) drainStream(ref);
  session.onStream(drainStream);

  try {
    const outcome = await waitForOutcome(session, timeout);
    await Promise.allSettled(streamDrains);
    const out: string[] = [
      `Task ${params.taskId} ${outcome.state}`,
      ...progressLines,
      ...streamSections(streamOutputs, budget),
    ];
    await appendArtifacts(session, session.listArtifacts(), out, budget);
    if (outcome.errorLine) out.push(outcome.errorLine);
    await session.asyncClose();
    return { content: [{ type: 'text', text: out.join('\n') }] };
  } catch (err) {
    await session.asyncClose();
    const msg = err instanceof Error ? err.message : String(err);
    const partial = [
      `Task ${params.taskId} timed out (${msg})`,
      ...streamSections(streamOutputs, budget),
      ...progressLines,
    ];
    return { content: [{ type: 'text', text: partial.join('\n') }], isError: true };
  } finally {
    watch.stop();
  }
}

// ============================================================================
// download_artifact
// ============================================================================

/** Checked before the download: the SDK buffers a whole file before its bytes can be counted. */
function refuseHostedDownload(fileName: string, ref: ArtifactRef, maxBytes: number): string | null {
  const declared = declaredSizeAndType(ref);
  if (!declared) {
    return `Artifact "${fileName}" does not declare its size and type, so it is not fetched over HTTP.`;
  }
  return declared.size > maxBytes ? overFileCapMessage(`Artifact "${fileName}"`, declared.size, maxBytes) : null;
}

export async function downloadArtifact(
  params: DownloadArtifactParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId, fileName: params.fileName });
  if (invalid) return invalid;
  const hostedMax = deps.hostedFileMaxBytes;
  if (hostedMax !== undefined && params.savePath !== undefined) return toolError(localPathRefusal('savePath'));
  const freeClient = await deps.getTaskClient('free');
  const task = await freeClient.getTask(params.taskId);
  const billingMode = resolveBillingMode(task);
  const client = await deps.getTaskClient(billingMode);

  let session: TaskSessionLike;
  try {
    session = await client.connect({ taskId: params.taskId });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `Failed to connect to task ${params.taskId}: ${msg}` }],
      isError: true,
    };
  }

  try {
    const refs = session.listArtifacts();
    const ref = refs.find((r) => r.fileName === params.fileName);
    if (!ref) {
      const available = refs.map((r) => r.fileName ?? 'unnamed').join(', ') || '(none)';
      return {
        content: [
          {
            type: 'text',
            text: `Artifact "${params.fileName}" not found on task ${params.taskId}. Available: ${available}`,
          },
        ],
        isError: true,
      };
    }

    const refused = hostedMax === undefined ? null : refuseHostedDownload(params.fileName, ref, hostedMax);
    if (refused) return toolError(refused);
    const downloaded = await session.downloadArtifact(ref);
    if (hostedMax !== undefined && downloaded.data.length > hostedMax) {
      return toolError(overFileCapMessage(`Artifact "${params.fileName}"`, downloaded.data.length, hostedMax));
    }

    if (params.savePath) {
      const safePath = deps.resolveSavePath(params.savePath);
      deps.writeFile(safePath, downloaded.data);
      return {
        content: [
          {
            type: 'text',
            text: `Saved ${downloaded.data.length} bytes to ${safePath} (${downloaded.mimeType})`,
          },
        ],
      };
    }

    const text = !isTextMimeType(downloaded.mimeType)
      ? null
      : hostedMax === undefined
        ? new TextDecoder().decode(downloaded.data)
        : decodeUtf8Exact(downloaded.data);
    if (text !== null) {
      return {
        content: [
          {
            type: 'text',
            text: `[artifact: ${downloaded.fileName ?? params.fileName}] (${downloaded.mimeType}, ${downloaded.data.length} bytes)\n${text}`,
          },
        ],
      };
    }

    return {
      content: [
        {
          type: 'text',
          text: `[artifact: ${downloaded.fileName ?? params.fileName}] (${downloaded.mimeType}, ${downloaded.data.length} bytes, base64)\n${bytesToBase64(downloaded.data)}`,
        },
      ],
    };
  } finally {
    session.close();
  }
}

// ============================================================================
// pause_task / resume_task / retry_task
// ============================================================================

export async function pauseTask(
  params: TaskIdParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const client = await deps.getTaskClient();
  await client.pauseTask(params.taskId);
  return { content: [{ type: 'text', text: `Task ${params.taskId} paused.` }] };
}

export async function resumeTask(
  params: TaskIdParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const client = await deps.getTaskClient();
  await client.resumeTask(params.taskId);
  return { content: [{ type: 'text', text: `Task ${params.taskId} resumed.` }] };
}

export async function retryTask(
  params: TaskIdParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const invalid = invalidIds({ taskId: params.taskId });
  if (invalid) return invalid;
  const client = await deps.getTaskClient();
  await client.retryTask(params.taskId);
  return { content: [{ type: 'text', text: `Task ${params.taskId} retry requested.` }] };
}

// ============================================================================
// get_agent_status
// ============================================================================

export async function getAgentStatus(
  params: GetAgentStatusParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const baseUrl = await deps.getBaseUrl();
  const apiKey = await deps.getApiKey();
  const result = await deps.fetchAgentStatus({
    baseUrl,
    apiKey,
    agentNames: params.agentNames,
  });
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
  };
}

// ============================================================================
// check_balance / request_topup
// ============================================================================

async function requireBillingContext(
  deps: ToolDeps,
): Promise<{ apiKey: string; orgId: string } | ToolResult> {
  const apiKey = await deps.getApiKey();
  if (!apiKey) {
    return {
      content: [{ type: 'text', text: 'BLOCKS_API_KEY is required for billing operations.' }],
      isError: true,
    };
  }
  const orgId = await deps.getOrgId();
  if (!orgId) {
    return {
      content: [
        {
          type: 'text',
          text: 'BLOCKS_ORG_ID is required for billing operations. Set it from your dashboard URL or `blocks whoami --json`.',
        },
      ],
      isError: true,
    };
  }
  return { apiKey, orgId };
}

export async function checkBalance(
  _params: Record<string, never>,
  deps: ToolDeps,
): Promise<ToolResult> {
  const ctx = await requireBillingContext(deps);
  if ('content' in ctx) return ctx;
  const baseUrl = await deps.getBaseUrl();
  const balance = await deps.getConsumerBalance({
    baseUrl,
    apiKey: ctx.apiKey,
    orgId: ctx.orgId,
  });
  return {
    content: [{ type: 'text', text: JSON.stringify(balance, null, 2) }],
  };
}

export async function requestTopup(
  params: RequestTopUpParams,
  deps: ToolDeps,
): Promise<ToolResult> {
  const ctx = await requireBillingContext(deps);
  if ('content' in ctx) return ctx;
  const baseUrl = await deps.getBaseUrl();
  const session = await deps.createConsumerTopUp({
    baseUrl,
    apiKey: ctx.apiKey,
    orgId: ctx.orgId,
    amountUsd: params.amountUsd,
  });
  const url = session.checkoutUrl;
  const body = url
    ? `Open this URL in a browser to complete the $${params.amountUsd.toFixed(2)} top-up:\n${url}`
    : JSON.stringify(session, null, 2);
  return { content: [{ type: 'text', text: body }] };
}

// ============================================================================
// Default file helpers (exported so deps.ts can build the shared ToolDeps)
// ============================================================================

export function defaultFileSize(path: string): number {
  return statSync(path).size;
}
