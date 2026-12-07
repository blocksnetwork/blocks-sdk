import type { HandlerResult, RequestPart } from '../agent-instance.js';
import type { ConnectionsClient } from '../connections.js';
import type { JsonValue } from '../pubnub-types.js';
import type { CallOptions, OpenSessionOptions } from './client.js';
import type { ExchangeOutcome, Session, SessionInput } from './session.js';

/**
 * Where a session sits in a delegation chain, when another agent opened it from inside one of
 * its exchanges on a user's behalf.
 *
 * @experimental Part of the sessions preview; see {@link SessionProviderOptions}.
 */
export interface SessionDelegation {
  readonly parentSessionId: string;
  readonly parentExchangeId: string;
  /** The user's own session at the top of the chain. */
  readonly rootSessionId: string;
  /** The user the chain acts for. */
  readonly subjectUserId: string;
  /** 1 for a session opened from the user's own session. */
  readonly depth: number;
}

/**
 * The session an `onSessionOpen` / `onExchange` / `onSessionClose` call belongs to.
 *
 * @experimental Part of the sessions preview; see {@link SessionProviderOptions}.
 */
export interface SessionContext {
  readonly sessionId: string;
  readonly agentName: string;
  /** `null` when the caller has no org. */
  readonly orgId: string | null;
  readonly ownerId: string;
  readonly callerClaims: Record<string, JsonValue>;
  /** Set when another agent opened this session from inside one of its exchanges. */
  readonly delegation?: SessionDelegation;
  /** The opener's OAuth tokens. Call it when you need the token; each call is a backend request. Refused once the session ends. */
  readonly connections: ConnectionsClient;
  /** Closes the session from the provider side (`reason: "provider_closed"`). */
  close(): Promise<void>;
}

/** @experimental Part of the sessions preview; see {@link SessionProviderOptions}. */
export interface PublishArtifactOptions {
  mimeType?: string;
  fileName?: string;
  outputId?: string;
}

/** @experimental Part of the sessions preview; see {@link ExchangeContext.createStream}. */
export interface SessionStreamOptions {
  /** A key of the card's `streams`; optional when the card declares one. */
  declaredStream?: string;
  /** Names one shared stream of a declared key: other params, another stream. Ignored when dedicated. */
  params?: Record<string, string | number | boolean>;
  /** Carried to the consumer in `stream_started`. */
  metadata?: Record<string, JsonValue>;
}

/**
 * An outbound stream opened from an exchange; it outlives the exchange and ends with its session.
 *
 * @experimental Part of the sessions preview; see {@link ExchangeContext.createStream}.
 */
export interface SessionStream {
  readonly streamId: string;
  readonly channel: string;
  readonly format: 'bytes' | 'events';
  /** As a task stream's `write()`: bytes or strings on a bytes stream, any JSON on an events one. */
  write(data: string | Uint8Array | unknown): void;
  /** Flushes, ends the stream and tells the consumer (`stream_ended`). Idempotent. */
  end(): Promise<void>;
}

/**
 * One exchange inside a session.
 *
 * @experimental Part of the sessions preview; see {@link SessionProviderOptions}.
 */
export interface ExchangeContext {
  readonly exchangeId: string;
  readonly requestParts: RequestPart[];
  /** Publishes `exchange_progress`, at most once a second; a pending status goes out before the outcome. */
  reportStatus(message: string): void;
  publishArtifact(data: Buffer | string, options?: PublishArtifactOptions): Promise<void>;
  downloadInputArtifact(part: RequestPart): Promise<Buffer>;
  readonly cancelSignal: AbortSignal;
  readonly isCancelled: boolean;
  /**
   * Opens an outbound stream of a stream the card declares. Direction, format and affinity come
   * from the card; the backend refuses a consumer-writing stream (`STREAM_DIRECTION_UNSUPPORTED`).
   */
  createStream(options?: SessionStreamOptions): Promise<SessionStream>;
  /** Opens sessions with other agents on behalf of this exchange's user. */
  readonly sessions: ExchangeSessions;
}

/**
 * Sessions opened from inside an exchange: the backend records this exchange's session as their
 * parent, and they act for the same user. They end when the user's own session ends.
 *
 * @experimental Part of the sessions preview; see {@link SessionProviderOptions}.
 */
export interface ExchangeSessions {
  openSession(agentName: string, options?: OpenSessionOptions): Promise<Session>;
  call(agentName: string, input: SessionInput, options?: CallOptions): Promise<ExchangeOutcome>;
}

/**
 * @experimental Sessions are a preview: refused with `SESSIONS_DISABLED` until enabled for
 * your org, and may change before general availability.
 */
export interface SessionProviderOptions {
  /** Runs once before `session_ready` is published. A throw fails the session. */
  onSessionOpen?: (ctx: SessionContext) => Promise<void> | void;
  /** Runs once per exchange, one at a time per session. Setting it opens a session route. */
  onExchange?: (
    ctx: SessionContext,
    exchange: ExchangeContext,
  ) => Promise<HandlerResult> | HandlerResult;
  /** Runs once when a session whose `onSessionOpen` returned ends. Errors are logged. */
  onSessionClose?: (ctx: SessionContext, reason: string) => Promise<void> | void;
  /** Sessions this instance serves at once. Defaults to the card's `runtime.maxSessions`, then `concurrency`. */
  maxSessions?: number;
  /**
   * Seconds a session may sit with no exchange running or queued before the instance closes it
   * (`idle_timeout`). Default 600; at most the card's `runtime.maxSessionIdleSec` and 30 days.
   */
  maxSessionIdleSec?: number;
  /**
   * Seconds one exchange may run before it fails `exchange_timeout` and its `cancelSignal` fires.
   * Default 3600; at most the card's `runtime.maxExchangeSec` and 30 days.
   */
  maxExchangeSec?: number;
}
