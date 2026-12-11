import type PubNub from 'pubnub';
import type { ArtifactEntry, RequestPart } from '../agent-instance.js';
import {
  buildArtifactRef,
  downloadArtifact,
  shouldInlineArtifact,
  type ArtifactRef,
} from '../artifacts.js';
import { uploadFile, type FileUploadAuth } from '../file-upload.js';
import type { ConnectionsClient } from '../connections.js';
import { DEFAULTS } from '../../defaults.js';
import { createLogger } from '../logger.js';
import { CURRENT_PROTOCOL_VERSION } from '../protocol-version.js';
import { toPayload, type JsonValue } from '../pubnub-types.js';
import { classifyInbound } from './counterpart.js';
import { InOrderDelivery } from './in-order-delivery.js';
import { ProviderSessionReceiver } from './provider-receiver.js';
import { laterTimetoken } from './session-history.js';
import type {
  ExchangeContext,
  ExchangeSessions,
  PublishArtifactOptions,
  SessionContext,
  SessionDelegation,
  SessionProviderOptions,
} from './provider-types.js';
import type { ProviderStreams } from './provider-streams.js';
import { exchangeAuthRequiredDetails, type AuthRequiredDetails } from '../auth-required-terminal.js';
import { INVALID_INPUT, invalidInputReason, type DeclaredInput } from './exchange-input.js';
import { AUTH_REQUIRED_OUTCOME_ERROR } from './session-errors.js';
import { type PolicyRefusalError, policyRefusalError } from './policy-refusal.js';
import { publishWithRetry, waitUnlessAborted } from './publish-retry.js';
import { SessionTimer, type SessionLimits } from './session-timers.js';
import type {
  ExchangeOutcomeState,
  SessionParties,
  StartedExchange,
  TerminalSessionState,
} from './types.js';

const logger = createLogger('SessionProvider');

/** In flight plus queued, per session. */
export const MAX_PENDING_EXCHANGES = 8;
/** Settled `exchangeId`s remembered per session, so a re-sent exchange is not run twice. */
export const MAX_SETTLED_EXCHANGE_IDS = 256;
/**
 * Creator messages held above a gap past which the session fails `provider_error`. Every held
 * exchange is unsettled and none settles while held, so a conforming creator holds at most
 * MAX_PENDING_EXCHANGES exchanges. It cancels only exchanges it has not seen settle: at most 8 sent
 * before the gap plus the 8 held. With its close that is about 25 messages, far under this.
 */
export const MAX_HELD_CREATOR_MESSAGES = MAX_SETTLED_EXCHANGE_IDS;
export const STATUS_THROTTLE_MS = 1_000;
/** Matches the longest ready wait a consumer may set, so no consumer is still waiting when it expires. */
export const SESSION_OPEN_TIMEOUT_MS = 120_000;
const END_RETRY_MIN_MS = 1_000;
const END_RETRY_MAX_MS = 60_000;

export type SessionHandlers = SessionProviderOptions &
  Required<Pick<SessionProviderOptions, 'onExchange'>>;

export interface SessionOffer {
  sessionId: string;
  /** The session channel, used verbatim. */
  channel: string;
  pamToken: string;
  ttlMinutes: number;
  /** The creator's PubNub user id: the only party whose exchanges and close count. */
  creatorId: string;
  /** The backend's PubNub user id: the only other party whose `session_end` counts. */
  backendId: string;
  agentName: string;
  orgId: string | null;
  ownerId: string;
  callerClaims: Record<string, JsonValue>;
  delegation?: SessionDelegation;
}

export interface ProviderSessionOptions {
  offer: SessionOffer;
  /** The session's own client: its user id is the instance id, its token the offer's. */
  pubnub: PubNub;
  handlers: SessionHandlers;
  limits: SessionLimits;
  /** Absent when the instance cannot reach the backend; `createStream()` then throws. */
  streams?: ProviderStreams;
  /** Unset where the instance has no consumer credential: an open from an exchange then rejects. */
  sessionsFor?: SessionsForExchange;
  upload?: FileUploadAuth;
  connections: ConnectionsClient;
  /** The card's `io.inputs`; an exchange that does not match them is refused without the handler. */
  inputs?: readonly DeclaredInput[];
  /** Reads the channel's History into `receive`; run when a creator `seq` gap outlasts the reorder window. */
  readHistory(): Promise<void>;
  onEnded(): void;
}

interface Inbound {
  publisher: string;
  message: unknown;
  timetoken: unknown;
}

const unavailable = () =>
  Promise.reject(new Error('Opening a session needs an apiKey and a baseUrl'));

export const sessionsUnavailable: ExchangeSessions = { openSession: unavailable, call: unavailable };

export type SessionsForExchange = (parent: { sessionId: string; exchangeId: string }) => ExchangeSessions;

class StatusThrottle {
  private last = 0;
  private pending: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly emit: (message: string) => void) {}

  report(message: string): void {
    const wait = this.last + STATUS_THROTTLE_MS - Date.now();
    if (wait <= 0 && this.timer === undefined) {
      this.publish(message);
      return;
    }
    this.pending = message;
    this.timer ??= setTimeout(() => this.flush(), Math.max(wait, 0));
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending === undefined) return;
    const message = this.pending;
    this.pending = undefined;
    this.publish(message);
  }

  discard(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  private publish(message: string): void {
    this.last = Date.now();
    this.emit(message);
  }
}

interface RunningExchange {
  readonly exchangeId: string;
  readonly controller: AbortController;
  readonly status: StatusThrottle;
  readonly deadline: SessionTimer;
  settled: boolean;
  /** The outcome's publish, once started; every later settle waits on it. */
  settlement?: Promise<boolean>;
  /** Artifacts publish one after another, in call order; the outcome waits for the chain. */
  artifacts: Promise<void>;
}

export class ProviderSession {
  readonly ctx: SessionContext;
  private readonly receiver: ProviderSessionReceiver;
  private readonly queue: StartedExchange[] = [];
  private readonly settledIds = new Set<string>();
  private readonly outcomesInFlight = new Set<Promise<boolean>>();
  private current: RunningExchange | undefined;
  private seq = 0;
  private outbox: Promise<boolean> = Promise.resolve(true);
  private ready = false;
  private openPending = false;
  private openTimer: ReturnType<typeof setTimeout> | undefined;
  private refusalsInFlight = 0;
  private deferredClose: string | undefined;
  private openReturned = false;
  private endingState = false;
  private silenced = false;
  private closeHandled = false;
  private finished = false;
  private endReason = '';
  private lastOutcome: ExchangeOutcomeState | undefined;
  /** Exchanges the policy gate refused a publish for, with the refusal's error; each ends failed with it. */
  private readonly policyRefused = new Map<string, PolicyRefusalError>();
  /** Exchanges whose outcome has gone out, so a late refusal leaves no mark behind. */
  private readonly outcomesSent = new Set<string>();
  private readonly localEnd = new AbortController();
  private readonly idle = new SessionTimer(() => this.idleOut());
  private readonly parties: SessionParties;
  /** The creator's messages, applied in `seq` order; one above a gap waits for History. */
  private readonly intake: InOrderDelivery<Inbound>;
  private readsInFlight = 0;
  private newestApplied: string | undefined;

  constructor(private readonly options: ProviderSessionOptions) {
    const { offer } = options;
    this.parties = {
      sessionId: offer.sessionId,
      counterpartUuid: offer.creatorId,
      backendUuid: offer.backendId,
      newWire: true,
    };
    this.intake = new InOrderDelivery<Inbound>({
      deliver: (inbound) => this.apply(inbound),
      recover: () => options.readHistory(),
      logContext: { sessionId: offer.sessionId },
    });
    this.ctx = {
      sessionId: offer.sessionId,
      agentName: offer.agentName,
      orgId: offer.orgId,
      ownerId: offer.ownerId,
      callerClaims: offer.callerClaims,
      ...(offer.delegation ? { delegation: offer.delegation } : {}),
      connections: options.connections,
      close: () => this.close('provider_closed'),
    };
    this.receiver = new ProviderSessionReceiver({
      parties: this.parties,
      // Opened by the backend's offer, so exchanges are accepted at once and run after session_ready.
      state: 'ready',
      events: {
        onExchange: (exchange) => this.enqueue(exchange),
        onExchangeCancel: (exchangeId) => this.cancelExchange(exchangeId),
        onCloseRequested: () => void this.close('consumer_closed'),
        onBackendNotice: (state, detail) => void this.endLocally(detail ?? state, state),
      },
    });
  }

  get sessionId(): string {
    return this.ctx.sessionId;
  }

  /** Ending sessions still receive (a backend notice during closing must land) but hold no seat. */
  get ending(): boolean {
    return this.endingState;
  }

  /**
   * Backend notices apply at once; the creator's messages go through the in-order intake.
   * `replayed` marks a message read from History. True when the message was applied or held.
   */
  receive(publisher: string, message: unknown, timetoken?: unknown, replayed = false): boolean {
    const inbound = classifyInbound('provider', this.parties, publisher, message);
    if (inbound.kind === 'drop') return false;
    if (inbound.kind === 'notice') return this.receiver.receive(publisher, message);
    // An ending session acts on nothing more from the creator, so holds nothing more.
    if (this.endingState) return false;
    const accepted = this.intake.accept(publisher, inbound.seq, { publisher, message, timetoken }, replayed);
    if (this.holdsMoreThanAConformingCreator()) {
      logger('warn', 'more creator messages held above a seq gap than a conforming creator sends; failing the session', {
        sessionId: this.sessionId,
      });
      this.intake.dispose();
      void this.fail('provider_error');
    }
    this.syncIdle();
    return accepted;
  }

  private holdsMoreThanAConformingCreator(): boolean {
    const held = this.intake.heldMessages();
    const exchanges = held.filter((inbound) => (inbound.message as { type?: unknown }).type === 'exchange');
    return exchanges.length > MAX_PENDING_EXCHANGES || held.length > MAX_HELD_CREATOR_MESSAGES;
  }

  /**
   * History replays back to here: the newest creator message applied. The intake applies them
   * contiguously, so no `seq` below it is still missing.
   */
  get historyCursor(): string | undefined {
    return this.newestApplied;
  }

  /** Returns the gaps open now; pass them to {@link endHistoryRead}. */
  beginHistoryRead(): Map<string, number> {
    this.readsInFlight++;
    this.syncIdle();
    return this.intake.heldCutoffs();
  }

  /**
   * Skips every `seq` still missing below the gaps open when the read began and below any held
   * message the read returned, then applies what they held.
   */
  endHistoryRead(openAtStart: Map<string, number>): void {
    const cutoffs = new Map(openAtStart);
    for (const [sender, seq] of this.intake.replayedCutoffs()) {
      cutoffs.set(sender, Math.max(seq, cutoffs.get(sender) ?? 0));
    }
    this.intake.skipThrough(cutoffs);
    this.readsInFlight--;
    this.syncIdle();
  }

  private apply({ publisher, message, timetoken }: Inbound): void {
    if (this.receiver.receive(publisher, message)) {
      this.newestApplied = laterTimetoken(this.newestApplied, timetoken);
    }
    this.syncIdle();
  }

  /** A History read or a held message may still bring a turn, so the idle clock waits for both. */
  private syncIdle(): void {
    if (this.readsInFlight > 0 || this.intake.holding) this.idle.pause();
    else this.idle.resume();
  }

  /** Call only once the channel is subscribed. */
  start(): void {
    void this.open();
  }

  failOpen(error: 'provider_at_capacity' | 'provider_error'): Promise<void> {
    return this.fail(error);
  }

  async endLocally(reason: string, state: TerminalSessionState = 'failed'): Promise<void> {
    if (this.silenced) return;
    this.endingState = true;
    this.silenced = true;
    this.localEnd.abort();
    this.endReason = reason;
    this.queue.length = 0;
    if (this.current) {
      this.current.settled = true;
      this.current.status.discard();
      this.current.controller.abort();
    }
    this.idle.stop();
    this.receiver.terminate(state);
    await this.runSessionClose(reason);
    this.finish();
  }

  private async open(): Promise<void> {
    // A close replayed from History before the subscription came up already ended it.
    if (this.endingState) return;
    this.openPending = true;
    // A close is deferred while the handler runs, so one that never settles would hold the seat.
    this.openTimer = setTimeout(() => {
      logger('error', 'onSessionOpen did not return in time; failing the session', {
        sessionId: this.sessionId,
        timeoutMs: SESSION_OPEN_TIMEOUT_MS,
      });
      void this.fail('provider_error');
    }, SESSION_OPEN_TIMEOUT_MS);
    try {
      await this.options.handlers.onSessionOpen?.(this.ctx);
    } catch (err) {
      clearTimeout(this.openTimer);
      this.openPending = false;
      logger('error', 'onSessionOpen threw; failing the session', {
        sessionId: this.sessionId,
        error: String(err),
      });
      await this.fail('provider_error');
      return;
    }
    clearTimeout(this.openTimer);
    this.openPending = false;
    this.openReturned = true;
    // Checked before a deferred close: a backend notice or the open timeout may have ended the
    // session meanwhile, and close() does nothing once it has, so the close handler would never run.
    if (this.endingState) {
      await this.runSessionClose(this.endReason);
      return;
    }
    if (this.deferredClose !== undefined) {
      await this.close(this.deferredClose);
      return;
    }
    if (!(await this.send('session_ready', {}))) {
      await this.fail('provider_error');
      return;
    }
    this.ready = true;
    this.pump();
  }

  private async fail(error: string): Promise<void> {
    if (this.endingState) return;
    this.endingState = true;
    this.endReason = error;
    this.idle.stop();
    // Exchanges that never started are the consumer's to settle `failed` with the session's error.
    if (!this.ready) this.queue.length = 0;
    await this.completeFail(error);
  }

  private async completeFail(error: string): Promise<void> {
    await this.cancelAll();
    await this.runSessionClose(error);
    await this.sendEnd('failed', error);
    this.receiver.terminate('failed');
    this.finish();
  }

  private async close(reason: string): Promise<void> {
    if (this.endingState) return;
    // onSessionClose must follow a returned onSessionOpen, so a close requested meanwhile waits for it.
    if (this.openPending) {
      this.deferredClose ??= reason;
      return;
    }
    this.endingState = true;
    this.endReason = reason;
    this.idle.stop();
    if (!(await this.cancelAll())) {
      // An outcome the consumer never got makes this a failure, not a close.
      this.endReason = 'provider_error';
      await this.completeFail('provider_error');
      return;
    }
    await this.runSessionClose(reason);
    await this.sendEnd('closed', reason);
    this.receiver.terminate('closed');
    this.finish();
  }

  private enqueue(exchange: StartedExchange): void {
    if (this.endingState) return;
    if (this.isKnownExchange(exchange.exchangeId)) {
      logger('warn', 'dropping a re-sent exchange', {
        sessionId: this.sessionId,
        exchangeId: exchange.exchangeId,
      });
      return;
    }
    const pending = this.queue.length + (this.current ? 1 : 0);
    if (pending >= MAX_PENDING_EXCHANGES) {
      void this.refuse(exchange.exchangeId);
      return;
    }
    const invalid = invalidInputReason(exchange.requestParts, this.options.inputs);
    if (invalid) {
      // A refused turn is still a turn: the idle clock restarts once its outcome is out.
      this.idle.stop();
      void this.refuse(exchange.exchangeId, INVALID_INPUT, invalid).then(() => this.pump());
      return;
    }
    this.queue.push(exchange);
    this.idle.stop();
    // After the current delivery: a cancel applied in the same History read or gap release then
    // finds the exchange queued and settles it without its handler.
    queueMicrotask(() => this.pump());
  }

  private isKnownExchange(exchangeId: string): boolean {
    return (
      this.current?.exchangeId === exchangeId ||
      this.queue.some((queued) => queued.exchangeId === exchangeId) ||
      this.settledIds.has(exchangeId)
    );
  }

  /** Called before the outcome publishes, so a duplicate arriving meanwhile is already known. */
  private rememberSettled(exchangeId: string): void {
    this.settledIds.add(exchangeId);
    if (this.settledIds.size <= MAX_SETTLED_EXCHANGE_IDS) return;
    const [oldest] = this.settledIds;
    this.settledIds.delete(oldest);
  }

  /**
   * A consumer that outruns the publishes refusing its exchanges is failed rather than left to grow
   * the outbox; a conforming one draws backpressure refusals never and input refusals one at a time. Dropping refusals instead would leave exchanges
   * with no outcome; failing settles them on the consumer through the session's terminal state.
   * The error is `provider_error` because the backend records no other session error for this.
   */
  private refuse(
    exchangeId: string,
    error = 'session_backpressure',
    reason?: string,
  ): Promise<void> {
    if (this.refusalsInFlight >= MAX_PENDING_EXCHANGES) {
      logger('warn', 'refusals outran their publishes; failing the session', {
        sessionId: this.sessionId,
      });
      void this.fail('provider_error');
      return Promise.resolve();
    }
    this.refusalsInFlight++;
    return this.publishOutcome(exchangeId, 'failed', error, reason).then(
      () => {
        this.refusalsInFlight--;
      },
      () => {
        this.refusalsInFlight--;
      },
    );
  }

  private pump(): void {
    if (!this.ready || this.endingState || this.current) return;
    if (this.queue.length === 0) {
      this.idle.start(this.options.limits.idleMs);
      return;
    }
    // An outcome still publishing (a canceled or refused exchange) goes out before the next handler
    // starts, so no work begins on a session that a failed publish is about to fail.
    if (this.outcomesInFlight.size > 0) {
      void Promise.all(this.outcomesInFlight).then(() => this.pump());
      return;
    }
    const next = this.queue.shift() as StartedExchange;
    this.idle.stop();
    void this.run(next).finally(() => {
      this.current = undefined;
      this.pump();
    });
  }

  private cancelExchange(exchangeId: string): void {
    if (this.current?.exchangeId === exchangeId) {
      this.current.controller.abort();
      return;
    }
    const index = this.queue.findIndex((queued) => queued.exchangeId === exchangeId);
    if (index < 0) return;
    this.queue.splice(index, 1);
    void this.publishOutcome(exchangeId, 'canceled', undefined);
  }

  /**
   * Settles the in-flight exchange and every queued one as `canceled`, without waiting for handlers.
   * False when any outcome, including one already publishing, was not delivered.
   */
  private async cancelAll(): Promise<boolean> {
    const settling = [...this.outcomesInFlight];
    if (this.current) {
      this.current.controller.abort();
      settling.push(this.settle(this.current, 'canceled'));
    }
    for (const queued of this.queue.splice(0)) {
      settling.push(this.publishOutcome(queued.exchangeId, 'canceled', undefined));
    }
    return (await Promise.all(settling)).every(Boolean);
  }

  private async run(exchange: StartedExchange): Promise<void> {
    const running: RunningExchange = {
      exchangeId: exchange.exchangeId,
      controller: new AbortController(),
      status: new StatusThrottle((message) => {
        void this.send('exchange_progress', { exchangeId: exchange.exchangeId, message });
      }),
      deadline: new SessionTimer(() => this.timeOut(running)),
      settled: false,
      artifacts: Promise.resolve(),
    };
    this.current = running;
    running.deadline.start(this.options.limits.exchangeMs);
    const context = this.exchangeContext(running, exchange.requestParts as RequestPart[]);
    try {
      const result = await this.options.handlers.onExchange(this.ctx, context);
      // A handler may return while an artifact it did not await is still uploading.
      await running.artifacts;
      if (running.controller.signal.aborted) {
        await this.settle(running, 'canceled');
        return;
      }
      for (const artifact of result?.artifacts ?? []) {
        if (running.controller.signal.aborted) break;
        await this.publishArtifact(running, artifact);
      }
      await this.settle(running, running.controller.signal.aborted ? 'canceled' : 'completed');
    } catch (err) {
      if (running.controller.signal.aborted) {
        await this.settle(running, 'canceled');
        return;
      }
      logger('error', 'onExchange threw', {
        sessionId: this.sessionId,
        exchangeId: running.exchangeId,
        error: String(err),
      });
      // Artifacts the handler started before it threw still precede the outcome.
      await running.artifacts;
      const details = exchangeAuthRequiredDetails(err);
      await this.settle(
        running,
        'failed',
        details ? AUTH_REQUIRED_OUTCOME_ERROR : 'handler_error',
        details ?? undefined,
      );
    } finally {
      running.deadline.stop();
    }
  }

  /** The next exchange still waits for the handler to return; see the "never overlap" test. */
  private timeOut(running: RunningExchange): void {
    if (running.settled) return;
    logger('warn', 'exchange exceeded its time limit; failing it', {
      sessionId: this.sessionId,
      exchangeId: running.exchangeId,
      timeoutMs: this.options.limits.exchangeMs,
    });
    void this.settle(running, 'failed', 'exchange_timeout');
    running.controller.abort();
  }

  private idleOut(): void {
    logger('info', 'session idle past its limit; closing it', {
      sessionId: this.sessionId,
      idleMs: this.options.limits.idleMs,
    });
    void this.close('idle_timeout');
  }

  private async settle(
    running: RunningExchange,
    state: ExchangeOutcomeState,
    error?: string,
    details?: AuthRequiredDetails,
  ): Promise<boolean> {
    if (running.settled) return running.settlement ?? true;
    running.settled = true;
    if (state === 'canceled') running.status.discard();
    else running.status.flush();
    running.settlement = this.publishOutcome(running.exchangeId, state, error, undefined, details);
    return running.settlement;
  }

  private async publishOutcome(
    exchangeId: string,
    state: ExchangeOutcomeState,
    error: string | undefined,
    reason?: string,
    details?: AuthRequiredDetails,
  ): Promise<boolean> {
    this.rememberSettled(exchangeId);
    this.lastOutcome = state;
    const sent = this.send(
      'exchange_outcome',
      {
        exchangeId,
        state,
        ...(error ? { error } : {}),
        ...(reason ? { reason } : {}),
        ...(details ? { details: { ...details } } : {}),
      },
      (message) => this.applyPolicyRefusal(exchangeId, message),
    );
    this.outcomesInFlight.add(sent);
    const delivered = await sent;
    this.outcomesInFlight.delete(sent);
    if (!delivered) {
      // The creator never got this outcome, so the session cannot end as if it had.
      void this.fail('provider_error');
      return false;
    }
    return true;
  }

  private exchangeContext(running: RunningExchange, requestParts: RequestPart[]): ExchangeContext {
    const { signal } = running.controller;
    return {
      exchangeId: running.exchangeId,
      requestParts,
      cancelSignal: signal,
      get isCancelled() {
        return signal.aborted;
      },
      reportStatus: (message) => {
        if (!running.settled) running.status.report(message);
      },
      // Not async: the chain's promise is already handled, so an unawaited call never
      // becomes an unhandled rejection.
      publishArtifact: (data, options?: PublishArtifactOptions) =>
        this.publishArtifact(running, {
          ...options,
          data,
          mimeType: options?.mimeType ?? 'application/octet-stream',
        }),
      createStream: async (options) => {
        const { streams } = this.options;
        if (!streams) throw new Error('session streams need the agent credential and baseUrl');
        if (running.settled) throw new Error(`exchange ${running.exchangeId} has already settled`);
        const session = this;
        return streams.open(
          {
            sessionId: this.sessionId,
            get ended() {
              return session.finished;
            },
            send: (type, fields) => this.send(type, fields),
          },
          running.exchangeId,
          options,
          running.controller.signal,
        );
      },
      downloadInputArtifact: async (part) => {
        if (!part.artifactRef) {
          throw new Error(`Request part has no artifactRef (partId: ${part.partId ?? 'none'})`);
        }
        const { data } = await downloadArtifact(part.artifactRef, this.options.pubnub);
        return Buffer.from(data);
      },
      sessions:
        this.options.sessionsFor?.({
          sessionId: this.options.offer.sessionId,
          exchangeId: running.exchangeId,
        }) ?? sessionsUnavailable,
    };
  }

  private async uploadArtifact(
    running: RunningExchange,
    data: Buffer,
    mimeType: string,
    fileName: string | undefined,
    outputId: string | undefined,
  ): Promise<ArtifactRef> {
    if (!this.options.upload) {
      throw new Error(
        `an artifact over ${DEFAULTS.inlineLimitBytes} bytes needs a backend baseUrl to upload it`,
      );
    }
    const { artifactRef } = await uploadFile(
      { ...this.options.upload, signal: running.controller.signal },
      {
        role: 'session-output',
        sessionId: this.sessionId,
        exchangeId: running.exchangeId,
        fileName: fileName ?? `${running.exchangeId}-artifact`,
        fileSize: data.length,
        mimeType,
        ...(outputId ? { outputId } : {}),
      },
      data,
    );
    return artifactRef;
  }

  private publishArtifact(running: RunningExchange, artifact: ArtifactEntry): Promise<void> {
    const next = running.artifacts.then(() => this.deliverArtifact(running, artifact));
    running.artifacts = next.catch((err: unknown) => {
      logger('warn', 'artifact publish failed', {
        sessionId: this.sessionId,
        exchangeId: running.exchangeId,
        error: String(err),
      });
    });
    return next;
  }

  private async deliverArtifact(running: RunningExchange, artifact: ArtifactEntry): Promise<void> {
    const data =
      typeof artifact.data === 'string' ? Buffer.from(artifact.data, 'utf-8') : artifact.data;
    const { mimeType, fileName, outputId } = artifact;
    const settledError = () => new Error(`exchange ${running.exchangeId} has already settled`);
    if (running.settled) throw settledError();
    const artifactRef = shouldInlineArtifact(data.length)
      ? buildArtifactRef({ data, mimeType, fileName })
      : await this.uploadArtifact(running, data, mimeType, fileName, outputId);
    if (running.settled) throw settledError();
    const delivered = await this.send('exchange_artifact', {
      exchangeId: running.exchangeId,
      artifactRef: artifactRef as unknown as JsonValue,
      ...(outputId ? { outputId } : {}),
    });
    if (!delivered) throw new Error(`artifact publish failed for exchange ${running.exchangeId}`);
  }

  /**
   * Decided in the outbox, as the outcome goes out: every earlier publish of the exchange has
   * resolved by then, so a refusal among them is known whichever path settled it. Whatever the
   * handler returned, a refused exchange ends failed · with the refusal's error.
   */
  private applyPolicyRefusal(exchangeId: string, message: Record<string, JsonValue>): void {
    this.rememberOutcomeSent(exchangeId);
    const refusal = this.policyRefused.get(exchangeId);
    if (refusal) {
      this.policyRefused.delete(exchangeId);
      message.state = 'failed';
      message.error = refusal;
      delete message.details;
    }
    this.lastOutcome = message.state as ExchangeOutcomeState;
  }

  private rememberOutcomeSent(exchangeId: string): void {
    this.outcomesSent.add(exchangeId);
    if (this.outcomesSent.size <= MAX_SETTLED_EXCHANGE_IDS) return;
    const [oldest] = this.outcomesSent;
    this.outcomesSent.delete(oldest);
  }

  /**
   * Publishes in call order; `seq` is assigned when the publish is requested. `finalize` edits the
   * message in the outbox, once every earlier publish has resolved. Resolves true once delivered.
   */
  private send(
    type: string,
    fields: Record<string, JsonValue>,
    finalize?: (message: Record<string, JsonValue>) => void,
  ): Promise<boolean> {
    if (this.silenced) return Promise.resolve(false);
    const { pubnub } = this.options;
    const { channel } = this.options.offer;
    const message: Record<string, JsonValue> = {
      type,
      protocolVersion: CURRENT_PROTOCOL_VERSION,
      sessionId: this.sessionId,
      seq: ++this.seq,
      ts: Date.now(),
      ...fields,
    };
    const meta = { sessionId: this.sessionId, protocolVersion: CURRENT_PROTOCOL_VERSION };
    const publish = () =>
      pubnub.publish({
        channel,
        message: toPayload(message),
        meta: toPayload(meta),
        storeInHistory: true,
        sendByPost: true,
      });
    this.outbox = this.outbox.then(async () => {
      finalize?.(message);
      // A backend notice may have ended the session while this publish waited behind a slow one;
      // one that ends it while this publish is failing cuts the retry wait short.
      if (this.silenced) return false;
      try {
        await publishWithRetry(publish, { signal: this.localEnd.signal });
        return true;
      } catch (err) {
        const refusal = policyRefusalError(err);
        if (refusal) {
          // A refusal is final: a retry is refused again and only costs the gate a check.
          const { exchangeId } = fields;
          // Once its outcome is out, the exchange is over: a late refusal changes nothing.
          if (typeof exchangeId === 'string' && !this.outcomesSent.has(exchangeId)) {
            // The gate refuses an exchange's publishes with one code, so the first stands.
            if (!this.policyRefused.has(exchangeId)) this.policyRefused.set(exchangeId, refusal);
          }
          logger('warn', 'session publish refused by policy', {
            sessionId: this.sessionId,
            type,
            seq: message.seq,
          });
          return false;
        }
        if (this.silenced) return false;
        logger('warn', 'session publish failed', {
          sessionId: this.sessionId,
          type,
          seq: message.seq,
          error: String(err),
        });
        return false;
      }
    });
    return this.outbox;
  }

  /**
   * `result` is the last turn's outcome, the in-flight one included. With no checkpoints this
   * publish is the only way the caller and the backend learn of the ending, so it is retried until
   * it is sent, the backend ends the session, or the instance stops: the waits double from 1 s to
   * at most a minute, with no cap on attempts. The worker and its client stay until then.
   */
  private async sendEnd(state: 'closed' | 'failed', reason: string): Promise<boolean> {
    // Read in the outbox, after the last outcome's refusal check.
    const withResult = (message: Record<string, JsonValue>) => {
      if (this.lastOutcome) message.result = this.lastOutcome;
    };
    for (let waitMs = 0; ; waitMs = Math.min(Math.max(waitMs * 2, END_RETRY_MIN_MS), END_RETRY_MAX_MS)) {
      if (waitMs > 0) await this.waitToRetryEnd(waitMs);
      if (this.silenced) return false;
      if (await this.send('session_end', { state, reason }, withResult)) return true;
      logger('warn', 'session_end publish failed; retrying', { sessionId: this.sessionId, state, reason });
    }
  }

  /** Cut short by any local end (teardown, a backend ending, a refused token), so no wait outlives the session. */
  private waitToRetryEnd(ms: number): Promise<void> {
    return waitUnlessAborted(ms, this.localEnd.signal);
  }

  private async runSessionClose(reason: string): Promise<void> {
    if (!this.openReturned || this.closeHandled) return;
    this.closeHandled = true;
    try {
      await this.options.handlers.onSessionClose?.(this.ctx, reason);
    } catch (err) {
      logger('error', 'onSessionClose threw', { sessionId: this.sessionId, error: String(err) });
    }
  }

  private finish(): void {
    if (this.finished) return;
    this.finished = true;
    this.options.streams?.releaseSession(this.sessionId).catch((err: unknown) => {
      logger('warn', 'ending the session streams failed', {
        sessionId: this.sessionId,
        error: String(err),
      });
    });
    this.silenced = true;
    this.localEnd.abort();
    this.intake.dispose();
    clearTimeout(this.openTimer);
    this.idle.stop();
    this.current?.deadline.stop();
    this.options.onEnded();
  }
}
