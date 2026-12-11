import { CURRENT_PROTOCOL_VERSION } from '../protocol-version.js';
import type { AuthProvider } from '../auth-provider.js';
import { ConsumerAuth, type TokenEndpointConfig, type TokenResult } from '../consumer-auth.js';
import { resolveConsumerEndpoints, type BillingMode } from '../consumer-endpoints.js';
import { createLogger } from '../logger.js';
import { createPubNubClient } from '../pubnub-client.js';
import { publishWithRetry } from './publish-retry.js';
import {
  ClientSession,
  readyDeadline,
  sessionIdleMs,
  readyTimeoutError,
  SESSION_CLOSE_TIMEOUT_MS,
  toRequestParts,
  type ReadyDeadline,
  type ExchangeOutcome,
  type Session,
  type SessionInput,
} from './session.js';
import { SESSION_ALREADY_OPEN, SessionAgentBusyError, SessionError } from './session-errors.js';
import { succeedsWithin, withinDeadline } from './deadlines.js';
import { sendManagedClosedBeacon } from './managed-retry.js';
import { type OpenedSession, SessionHttp, type SessionParent } from './session-http.js';
import type { ExchangeSessions } from './provider-types.js';
import { fetchSessionHistory } from './session-history.js';
import type { ListSessionsOptions, SessionListPage } from './session-list.js';
import { buildTranscript, type SessionTranscript } from './transcript.js';
import { type FollowTranscriptOptions, type TranscriptFollow, TranscriptFollower } from './transcript-follow.js';

const logger = createLogger('BlocksClient');
const CREATE = 'BlocksClient.create()';

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface BlocksClientOptions {
  billingMode: BillingMode;
  cdmUrl?: string;
  subscribeKey?: string;
  publishKey?: string;
  baseUrl?: string;
  /** Exactly one credential: `apiKey`, `tokenEndpoint`, `tokenProvider` or `authProvider`. */
  apiKey?: string;
  tokenEndpoint?: TokenEndpointConfig;
  tokenProvider?: () => Promise<TokenResult>;
  authProvider?: AuthProvider;
  onAuthError?: (error: Error) => void;
  /** Extra headers sent on every backend call, merged under the SDK's own. */
  rpcHeaders?: Record<string, string>;
}

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface OpenSessionOptions {
  /**
   * Makes the open safe to retry: the backend answers a repeat under the same key with the session
   * it already opened. A key names one open. Retry under it from the same client, which holds the
   * key until the earlier attempt has torn down. From another client, reuse it only once the
   * earlier attempt's process is gone: a rejected call may still be tearing down, and a repeat
   * that joins its session can lose it to that teardown. A repeat that names a session already
   * past opening, or one this client still opens or holds, is refused with `session_already_open`.
   * At most 256 characters.
   */
  idempotencyKey?: string;
  /** How long to wait for the agent to report the session ready. Default 30 s, at most 2 minutes. */
  readyTimeoutMs?: number;
  /**
   * Closes the session once it has sat this long with no exchange unsettled. The agent's own idle
   * limit still applies, so a longer value ends at the agent's. Unset by default; at most 30 days.
   */
  idleTimeoutMs?: number;
}

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface CallOptions extends OpenSessionOptions {
  /** How long to wait for the exchange outcome once the session is ready. */
  timeoutMs?: number;
}

interface BlocksClientConfig {
  subscribeKey: string;
  publishKey: string;
  http: SessionHttp;
  ownedAuth?: ConsumerAuth;
}

const isReplay = (opened: OpenedSession) => opened.idempotent === true;

const destroyedError = () => new SessionError('session_canceled', 'The BlocksClient was destroyed');

/** How an open under an idempotency key reports the session it holds the key for. */
interface KeyHold {
  onCreated(): void;
  onReleased(): void;
  /** The open request was abandoned; `settled` resolves once its late answer has been handled. */
  onAbandoned(settled: Promise<unknown>): void;
}

const LIST_TIMEOUT_MS = 30_000;
const OPEN_BUSY_DELAYS_MS: readonly number[] = [1_000, 2_000, 4_000];

/**
 * The consumer client for sessions: open a session with an agent, or make one call.
 *
 * @experimental Sessions are a preview: refused with `SESSIONS_DISABLED` until enabled for
 * your org, and may change before general availability.
 */
export class BlocksClient {
  private readonly sessions = new Set<ClientSession>();
  private destroyed = false;
  /** Open requests and transcript reads still in flight, aborted by destroy(). */
  private readonly pendingOpens = new Set<AbortController>();
  /**
   * Keys whose session this client opened and has not released. A key names one open, and until
   * the provider's checkpoint lands the backend may still report its session `open`, so a second
   * open under it would join the same session as another holder.
   */
  private readonly keysHeld = new Set<string>();
  private readonly follows = new Set<TranscriptFollower>();

  private constructor(private readonly config: BlocksClientConfig) {}

  static async create(options: BlocksClientOptions): Promise<BlocksClient> {
    const credentials = [
      options.apiKey,
      options.tokenEndpoint,
      options.tokenProvider,
      options.authProvider,
    ].filter(Boolean).length;
    if (credentials !== 1) {
      throw new Error(
        `${CREATE} requires exactly one of apiKey, tokenEndpoint, tokenProvider or authProvider`,
      );
    }
    const { subscribeKey, publishKey, baseUrl } = await resolveConsumerEndpoints(options, CREATE);
    if (!publishKey) {
      throw new Error(`${CREATE} could not resolve publishKey from options, env, or CDM`);
    }

    let ownedAuth: ConsumerAuth | undefined;
    if (!options.authProvider) {
      ownedAuth = new ConsumerAuth({
        apiKey: options.apiKey,
        tokenEndpoint: options.tokenEndpoint,
        tokenProvider: options.tokenProvider,
        baseUrl,
        onAuthError: options.onAuthError,
      });
      await ownedAuth.init();
    }
    const http = new SessionHttp({
      baseUrl,
      authProvider: options.authProvider ?? ownedAuth,
      headers: options.rpcHeaders,
    });
    return new BlocksClient({ subscribeKey, publishKey, http, ownedAuth });
  }

  /**
   * The agent's own client for sessions its exchanges open, on the agent's consumer credential.
   *
   * @internal
   */
  static forAgent(options: {
    subscribeKey: string;
    publishKey: string;
    baseUrl: string;
    authProvider: AuthProvider;
  }): BlocksClient {
    const { subscribeKey, publishKey, baseUrl, authProvider } = options;
    return new BlocksClient({
      subscribeKey,
      publishKey,
      http: new SessionHttp({ baseUrl, authProvider }),
    });
  }

  /**
   * The session's exchanges as its channel's History holds them, live or ended, for its creator,
   * the agent's provider side or an admin. Messages from any other publisher,
   * or of a type their sender may not send, are dropped. It subscribes to nothing: a live session
   * is read up to now.
   *
   * @experimental Part of the sessions preview; see {@link Session}.
   */
  async readTranscript(sessionId: string): Promise<SessionTranscript> {
    if (this.destroyed) throw destroyedError();
    const reading = new AbortController();
    this.pendingOpens.add(reading);
    try {
      const grant = await this.config.http.readToken(sessionId, reading.signal);
      if (reading.signal.aborted) throw destroyedError();
      const pubnub = createPubNubClient({
        subscribeKey: this.config.subscribeKey,
        publishKey: this.config.publishKey,
        userId: grant.readerTransportUuid,
      });
      try {
        pubnub.setToken(grant.pamToken);
        const history = await fetchSessionHistory(
          pubnub,
          grant.sessionChannel,
          undefined,
          () => reading.signal.aborted,
        );
        if (reading.signal.aborted) throw destroyedError();
        return buildTranscript(grant, history);
      } finally {
        pubnub.destroy();
      }
    } catch (err) {
      throw reading.signal.aborted ? destroyedError() : err;
    } finally {
      this.pendingOpens.delete(reading);
    }
  }

  /**
   * Follows a session as its reader: reads the transcript as {@link readTranscript} does, then
   * subscribes from the newest message read and calls `onUpdate` with the whole transcript again
   * on every message the read keeps. `onUpdate` receives the first transcript before the promise
   * resolves. Once the session ends, its History is read once more, the transcript in its terminal
   * `state` is delivered once, and the follow stops by itself; `endedAt` is present only when the
   * service has recorded the end by then. An ended session is delivered once and nothing is subscribed. The read token is renewed before it
   * expires. The promise rejects as `readTranscript` does; after it resolves, a refused renewal
   * stops the follow and calls `onError` once. `close()` or `destroy()` stops it.
   *
   * @experimental Part of the sessions preview; see {@link Session}.
   */
  async followTranscript(
    sessionId: string,
    onUpdate: (transcript: SessionTranscript) => void,
    options: FollowTranscriptOptions = {},
  ): Promise<TranscriptFollow> {
    if (this.destroyed) throw destroyedError();
    const follower: TranscriptFollower = new TranscriptFollower(
      {
        mint: (signal) => this.config.http.readToken(sessionId, signal),
        reader: (grant) => {
          const pubnub = createPubNubClient({
            subscribeKey: this.config.subscribeKey,
            publishKey: this.config.publishKey,
            userId: grant.readerTransportUuid,
          });
          pubnub.setToken(grant.pamToken);
          return pubnub;
        },
      },
      onUpdate,
      options,
      () => {
        this.follows.delete(follower);
        options.signal?.removeEventListener('abort', abort);
      },
    );
    const { signal } = options;
    if (signal?.aborted) throw signal.reason;
    const abort = () => follower.close();
    signal?.addEventListener('abort', abort, { once: true });
    this.follows.add(follower);
    try {
      await follower.start();
    } catch (err) {
      follower.close();
      if (signal?.aborted) throw signal.reason;
      throw this.destroyed ? destroyedError() : err;
    }
    return follower;
  }

  /**
   * The caller's sessions, newest first, one page at a time: pass the returned `next` as `cursor`
   * for the following page. In `owned` scope each row carries the open's `idempotencyKey`, so a
   * page that reloads can reopen a session it started. Refused with `SessionsDisabledError` when
   * sessions are off for the deployment or the caller's org.
   *
   * @experimental Part of the sessions preview; see {@link Session}.
   */
  async listSessions(options: ListSessionsOptions = {}): Promise<SessionListPage> {
    if (this.destroyed) throw destroyedError();
    const listing = new AbortController();
    this.pendingOpens.add(listing);
    // The signal reaches fetch only; auth preparation or a refresh after a 401 can still hang.
    const cancelled = new Promise<never>((_, reject) =>
      listing.signal.addEventListener('abort', () => reject(listing.signal.reason)),
    );
    try {
      return await withinDeadline(
        Promise.race([this.config.http.listSessions(options, listing.signal), cancelled]),
        LIST_TIMEOUT_MS,
        'session list',
        (err) => listing.abort(err),
      );
    } catch (err) {
      throw this.destroyed && listing.signal.aborted ? destroyedError() : err;
    } finally {
      this.pendingOpens.delete(listing);
    }
  }

  /** Resolves once the session is ready, or rejects with the refusal or terminal error. */
  async openSession(agentName: string, options: OpenSessionOptions = {}): Promise<Session> {
    const { session } = await this.open(agentName, options);
    return session;
  }

  /** Opens a session, sends `input` with the open, waits for its outcome, and closes the session. */
  async call(
    agentName: string,
    input: SessionInput,
    options: CallOptions = {},
  ): Promise<ExchangeOutcome> {
    const { session, exchange } = await this.open(agentName, options, input);
    try {
      // Present whenever a first input is given.
      return await exchange!.waitForOutcome(options.timeoutMs);
    } finally {
      await session.close();
    }
  }

  /** Closes every session, including any still opening, without waiting; stops credential refresh. */
  destroy(): void {
    this.destroyed = true;
    for (const request of this.pendingOpens) request.abort();
    for (const follow of [...this.follows]) follow.close();
    for (const session of this.sessions) {
      session.close().catch((err: unknown) => {
        logger('warn', 'session close on destroy failed', { error: String(err) });
      });
    }
    this.config.ownedAuth?.destroy();
  }

  /**
   * The sessions one provider exchange opens: each open names the exchange's session as its
   * parent, so the backend admits it as the same user's.
   *
   * @internal
   */
  sessionsFor(parent: SessionParent): ExchangeSessions {
    return {
      openSession: async (agentName, options = {}) =>
        (await this.open(agentName, options, undefined, parent)).session,
      call: async (agentName, input, options = {}) => {
        const { session, exchange } = await this.open(agentName, options, input, parent);
        try {
          return await exchange!.waitForOutcome(options.timeoutMs);
        } finally {
          await session.close();
        }
      },
    };
  }

  private async open(
    agentName: string,
    options: OpenSessionOptions,
    firstInput?: SessionInput,
    parent?: SessionParent,
  ) {
    if (this.destroyed) throw destroyedError();
    const key = options.idempotencyKey;
    if (key === undefined) return this.openOnce(agentName, options, firstInput, undefined, parent);
    if (this.keysHeld.has(key)) {
      throw new SessionError(
        SESSION_ALREADY_OPEN,
        `idempotencyKey ${key} already names a session on this client; open again under a new key`,
      );
    }
    this.keysHeld.add(key);
    let created = false;
    let abandoned: Promise<unknown> | undefined;
    const free = () => this.keysHeld.delete(key);
    try {
      return await this.openOnce(agentName, options, firstInput, {
        onCreated: () => {
          created = true;
        },
        onReleased: free,
        onAbandoned: (settled) => {
          abandoned = settled;
        },
      }, parent);
    } catch (err) {
      // A session created before the failure is still tearing down, and its release frees the
      // key; an abandoned request may yet open one, so the key waits for it to settle.
      if (!created) void (abandoned ?? Promise.resolve()).then(free);
      throw err;
    }
  }

  private async openOnce(
    agentName: string,
    options: OpenSessionOptions,
    firstInput?: SessionInput,
    held?: KeyHold,
    parent?: SessionParent,
  ) {
    const firstParts = firstInput === undefined ? undefined : toRequestParts(firstInput);
    if (this.destroyed) throw destroyedError();
    const { http, subscribeKey, publishKey } = this.config;
    const ready = readyDeadline(options.readyTimeoutMs);
    const idleMs = sessionIdleMs(options.idleTimeoutMs);
    const opened = await this.requestOpenWhileBusy(agentName, options.idempotencyKey, ready, held, parent);
    if (isReplay(opened) && opened.state !== 'open') {
      if (this.destroyed) throw destroyedError();
      // Another client holds this session past its open, under the same transport identity and
      // its own seq, so joining it would collide; and closing it would end it for that holder.
      throw new SessionError(
        SESSION_ALREADY_OPEN,
        `idempotencyKey ${options.idempotencyKey} names a session that is already ${opened.state}; open again under a new key`,
      );
    }
    if (this.destroyed) {
      // destroy() ran during the open request: the backend holds a session nobody will use.
      this.sendClosedBeacon(opened).catch((err: unknown) => {
        logger('debug', 'session beacon failed', { beacon: 'closed', error: String(err) });
      });
      throw destroyedError();
    }
    const pubnub = createPubNubClient({
      subscribeKey,
      publishKey,
      userId: opened.consumerTransportUuid,
    });
    return ClientSession.open(
      opened,
      { pubnub, http, keys: { subscribeKey, publishKey } },
      {
        firstParts,
        ready,
        idleMs,
        ...(parent ? { parent: { sessionId: parent.sessionId, exchangeId: parent.exchangeId } } : {}),
      },
      {
        onCreated: (session) => {
          this.sessions.add(session);
          held?.onCreated();
        },
        onReleased: (session) => {
          this.sessions.delete(session);
          held?.onReleased();
        },
      },
    );
  }

  private sendClosedBeacon(opened: OpenedSession): Promise<unknown> {
    const { http } = this.config;
    if (!opened.managed) return this.closeUnheld(opened);
    // Bounded like a close: a stalled attempt must not hold the idempotency key.
    const attempt = new AbortController();
    return succeedsWithin(
      sendManagedClosedBeacon(http, opened.sessionId, SESSION_CLOSE_TIMEOUT_MS, attempt.signal),
      SESSION_CLOSE_TIMEOUT_MS,
      'abandoned managed closed beacon',
    ).finally(() => attempt.abort());
  }

  /** An open nobody will use: its creator's close goes on the channel, from a client made for it. */
  private async closeUnheld(opened: OpenedSession): Promise<void> {
    const { subscribeKey, publishKey } = this.config;
    const pubnub = createPubNubClient({ subscribeKey, publishKey, userId: opened.consumerTransportUuid });
    pubnub.setToken(opened.pamToken);
    const { sessionId, sessionChannel } = opened;
    try {
      const message = {
        type: 'session_close',
        protocolVersion: CURRENT_PROTOCOL_VERSION,
        sessionId,
        seq: 1,
        ts: Date.now(),
      };
      await publishWithRetry(() =>
        pubnub.publish({
          channel: sessionChannel,
          message,
          storeInHistory: true,
          meta: { sessionId, protocolVersion: CURRENT_PROTOCOL_VERSION },
        }),
      );
    } finally {
      pubnub.destroy();
    }
  }

  /** Each wait ±20%, never past the ready deadline. */
  private async requestOpenWhileBusy(
    agentName: string,
    idempotencyKey: string | undefined,
    ready: ReadyDeadline,
    held?: KeyHold,
    parent?: SessionParent,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.requestOpen(agentName, idempotencyKey, ready, held, parent);
      } catch (err) {
        const delayMs = OPEN_BUSY_DELAYS_MS[attempt];
        if (!(err instanceof SessionAgentBusyError) || delayMs === undefined) throw err;
        const waitMs = delayMs * (0.8 + Math.random() * 0.4);
        if (this.destroyed || Date.now() + waitMs >= ready.at) throw err;
        logger('info', 'every instance is at its session maximum; retrying the open', {
          agentName,
          retryInMs: Math.round(waitMs),
        });
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        if (this.destroyed) throw destroyedError();
      }
    }
  }

  /** `POST /api/v1/sessions`, abandoned when the ready deadline passes or the client is destroyed. */
  private async requestOpen(
    agentName: string,
    idempotencyKey: string | undefined,
    ready: ReadyDeadline,
    held?: KeyHold,
    parent?: SessionParent,
  ) {
    const request = new AbortController();
    const timer = setTimeout(() => request.abort(), Math.max(0, ready.at - Date.now()));
    this.pendingOpens.add(request);
    const { http } = this.config;
    const opening = http.openSession(agentName, idempotencyKey, request.signal, parent);
    // The signal reaches fetch only; auth preflight or a token refresh before it can still hang.
    const abandoned = new Promise<never>((_, reject) =>
      request.signal.addEventListener('abort', () => reject(request.signal.reason)),
    );
    try {
      return await Promise.race([opening, abandoned]);
    } catch (err) {
      if (request.signal.aborted) {
        // An open that completes after being abandoned still leaves a session on the backend. A
        // replay names a session someone else may hold, even one still `open` while its holder
        // waits for the agent, so it is left alone.
        const late = opening
          .then((opened) => (isReplay(opened) ? undefined : this.sendClosedBeacon(opened)))
          .catch(() => undefined);
        held?.onAbandoned(late);
      }
      if (!request.signal.aborted) throw err;
      throw this.destroyed ? destroyedError() : readyTimeoutError(ready);
    } finally {
      clearTimeout(timer);
      this.pendingOpens.delete(request);
    }
  }
}
