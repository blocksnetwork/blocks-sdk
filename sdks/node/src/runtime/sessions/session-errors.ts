import {
  AUTH_REQUIRED_CODE,
  type AuthRequiredDetails,
  RelayedAuthRequiredError,
  relayableAuthRequiredDetails,
} from '../auth-required-terminal.js';

/**
 * Base class of every session error; `code` is the backend or channel error code.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/**
 * Sessions are not enabled for this deployment, the caller's org, or the agent's org.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionsDisabledError extends SessionError {
  constructor(message = 'Sessions are not enabled') {
    super('SESSIONS_DISABLED', message);
  }
}

/**
 * Sessions serve free agents only.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionPaidAgentError extends SessionError {
  constructor(message = 'Sessions do not support paid agents') {
    super('SESSION_PAID_AGENT_UNSUPPORTED', message);
  }
}

/**
 * The agent has no live, healthy route with capacity.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionNoRouteError extends SessionError {
  constructor(message = 'The agent has no route available for a session') {
    super('SESSION_NO_ROUTE', message);
  }
}

/**
 * `openSession()` and `call()` retry it a bounded number of times first.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionAgentBusyError extends SessionError {
  constructor(message = 'Every instance of the agent is at its session maximum') {
    super('SESSION_AGENT_BUSY', message);
  }
}

/**
 * Unknown session, or one the caller is not a party to.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionNotFoundError extends SessionError {
  constructor(message = 'Session not found') {
    super('SESSION_NOT_FOUND', message);
  }
}

/**
 * `send()` would exceed the session's pending-exchange bound.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionBackpressureError extends SessionError {
  constructor(limit: number) {
    super('session_backpressure', `A session holds at most ${limit} pending exchanges`);
  }
}

/**
 * The session failed; `code` is the failure reason, such as `route_lost`.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionFailedError extends SessionError {
  constructor(code: string) {
    super(code, `Session failed: ${code}`);
  }
}

/**
 * An exchange's `stream()` cannot deliver: the exchange ended `failed` or `canceled` without a
 * stream (`code` is the outcome's `reason`, else `error`, else the state), the stream's kind is
 * unsupported (`stream_kind_unsupported`) or its credentials never arrived
 * (`stream_credentials_unavailable`).
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionStreamError extends SessionError {
  constructor(
    code: string,
    readonly state: 'failed' | 'canceled',
  ) {
    super(code, `Stream exchange ${state}: ${code}`);
  }
}

/**
 * The open needs the opener to connect or approve an integration: open `connectUrl` for them, then open again.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export class SessionAuthRequiredError extends SessionError {
  constructor(
    message: string | undefined,
    readonly integration: string,
    readonly reason: string,
    readonly connectUrl: string,
  ) {
    super(AUTH_REQUIRED_CODE, message ?? `Integration connection required: ${integration}`);
    // Set, not derived: a provider relays it by name, and the minified build renames classes.
    this.name = 'SessionAuthRequiredError';
  }
}

export const AUTH_REQUIRED_OUTCOME_ERROR = 'auth_required';

export function authRequiredDetailsOfOutcome(message: object): AuthRequiredDetails | undefined {
  const { state, error, details } = message as { state?: unknown; error?: unknown; details?: unknown };
  if (state !== 'failed' || error !== AUTH_REQUIRED_OUTCOME_ERROR) return undefined;
  return relayableAuthRequiredDetails(details) ?? undefined;
}

/**
 * The refusal an `auth_required` outcome carries, else null: relayed, as a task's is, so check `connectUrl` before opening it.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export function authRequiredFromOutcome(outcome: {
  state: string;
  error?: string;
  details?: unknown;
}): RelayedAuthRequiredError | null {
  const details = authRequiredDetailsOfOutcome(outcome);
  return details
    ? new RelayedAuthRequiredError(
        `Integration connection required: ${details.integration}`,
        details.integration,
        details.reason,
        details.connectUrl,
      )
    : null;
}

/** The task path's rule for a backend refusal (`tryMapAuthRequired`, rpc-client.ts): all three fields are strings. */
function authRequiredFrom(message: string | undefined, details: unknown): SessionError | null {
  if (!details || typeof details !== 'object') return null;
  const { integration, reason, connectUrl } = details as Record<string, unknown>;
  if (typeof integration !== 'string' || typeof reason !== 'string' || typeof connectUrl !== 'string') {
    return null;
  }
  return new SessionAuthRequiredError(message, integration, reason, connectUrl);
}

export const MANAGED_ERROR_CODES = {
  notManaged: 'SESSION_NOT_MANAGED',
  busy: 'SESSION_BUSY',
  notReady: 'SESSION_NOT_READY',
  exchangeNotFound: 'EXCHANGE_NOT_FOUND',
  streamNotFound: 'STREAM_NOT_FOUND',
  managedUnsupported: 'SESSION_MANAGED_UNSUPPORTED',
  exposureRevoked: 'EXPOSURE_REVOKED',
  linkedKeysetDisabled: 'LINKED_KEYSET_DISABLED',
} as const;

export const SESSION_ACCESS_REVOKED = 'session_access_revoked';

/** The code of the error a `SESSION_ALREADY_OPEN` refusal becomes, as an idempotent replay's. */
export const SESSION_ALREADY_OPEN = 'session_already_open';

const HTTP_ERRORS = new Map<string, (message?: string) => SessionError>([
  ['SESSIONS_DISABLED', (m) => new SessionsDisabledError(m)],
  ['SESSION_PAID_AGENT_UNSUPPORTED', (m) => new SessionPaidAgentError(m)],
  ['SESSION_NO_ROUTE', (m) => new SessionNoRouteError(m)],
  ['SESSION_AGENT_BUSY', (m) => new SessionAgentBusyError(m)],
  ['SESSION_NOT_FOUND', (m) => new SessionNotFoundError(m)],
  ['SESSION_ALREADY_OPEN', (m) => new SessionError(SESSION_ALREADY_OPEN, m)],
  ['SESSION_E2E_UNSUPPORTED', (m) => new SessionError('SESSION_E2E_UNSUPPORTED', m)],
  ['SESSION_POLICY_UNAVAILABLE', (m) => new SessionError('SESSION_POLICY_UNAVAILABLE', m)],
  ...Object.values(MANAGED_ERROR_CODES).map(
    (code): [string, (message?: string) => SessionError] => [
      code,
      (m) => new SessionError(code, m),
    ],
  ),
]);

/** Maps a session endpoint's `{ code, error, details }` refusal to its typed error, or null when the code is not a session code. */
export function sessionErrorFromResponse(
  code: unknown,
  message: unknown,
  details?: unknown,
): SessionError | null {
  const text = typeof message === 'string' ? message : undefined;
  if (code === AUTH_REQUIRED_CODE) return authRequiredFrom(text, details);
  const build = typeof code === 'string' ? HTTP_ERRORS.get(code) : undefined;
  return build ? build(text) : null;
}
