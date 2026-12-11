import type { SessionState } from './types.js';

/**
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export type SessionListScope = 'owned' | 'provider';

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface ListSessionsOptions {
  /** `owned` (default): sessions the caller opened. `provider`: sessions on agents whose received tasks the caller sees. */
  scope?: SessionListScope;
  /** One state or several; a row matches any of them. */
  state?: SessionState | SessionState[];
  agentName?: string;
  /** The agent's org for `owned`, the billing org for `provider`. */
  counterpartyOrgId?: string;
  /** Sessions created at or after this time. */
  createdAtStart?: Date | string;
  /** Sessions created at or before this time. */
  createdAtEnd?: Date | string;
  /** At most 100; the backend default is 50. */
  limit?: number;
  /** The `next` of the previous page. */
  cursor?: string;
}

/**
 * One row of the session list. Timestamps are ISO 8601 strings.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export interface SessionListRow {
  sessionId: string;
  agentId: string;
  agentName: string;
  orgId: string | null;
  state: SessionState;
  reason: string | null;
  result: string | null;
  createdAt: string;
  endedAt: string | null;
  closeRequestedAt: string | null;
  /** `owned` scope only: pass it to `openSession` to replay the open after a reload. `null` when the open had none. */
  idempotencyKey?: string | null;
}

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface SessionListPage {
  sessions: SessionListRow[];
  /** Pass as `cursor` for the following page; `null` on the last. */
  next: string | null;
}

function timeParam(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

/** The query string of `GET /api/v1/sessions`; unset options are left to the backend's defaults. */
export function listSessionsQuery(options: ListSessionsOptions): string {
  const params = new URLSearchParams();
  const set = (name: string, value: string | number | undefined) => {
    if (value !== undefined) params.set(name, String(value));
  };
  set('scope', options.scope);
  if (options.state !== undefined) {
    set('state', Array.isArray(options.state) ? options.state.join(',') : options.state);
  }
  set('agentName', options.agentName);
  set('counterpartyOrgId', options.counterpartyOrgId);
  if (options.createdAtStart !== undefined) set('createdAtStart', timeParam(options.createdAtStart));
  if (options.createdAtEnd !== undefined) set('createdAtEnd', timeParam(options.createdAtEnd));
  set('limit', options.limit);
  set('cursor', options.cursor);
  const text = params.toString();
  return text ? `?${text}` : '';
}

export function parseSessionListPage(body: unknown): SessionListPage {
  const value = (body ?? {}) as Record<string, unknown>;
  if (!Array.isArray(value.sessions)) {
    throw new Error('GET /api/v1/sessions returned an invalid page: sessions');
  }
  if (value.next !== null && typeof value.next !== 'string') {
    throw new Error('GET /api/v1/sessions returned an invalid page: next');
  }
  value.sessions.forEach((row: unknown, index) => {
    const r = (row ?? {}) as Record<string, unknown>;
    const invalid = ['sessionId', 'agentId', 'agentName', 'state', 'createdAt'].filter(
      (field) => typeof r[field] !== 'string' || r[field] === '',
    );
    if (invalid.length > 0) {
      throw new Error(`GET /api/v1/sessions returned an invalid row ${index}: ${invalid.join(', ')}`);
    }
  });
  return value as unknown as SessionListPage;
}
