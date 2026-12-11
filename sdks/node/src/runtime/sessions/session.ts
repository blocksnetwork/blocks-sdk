import type PubNub from 'pubnub';
import { downloadArtifact, type ArtifactRef } from '../artifacts.js';
import { createLogger } from '../logger.js';
import { textPart } from '../part-helpers.js';
import { CURRENT_PROTOCOL_VERSION } from '../protocol-version.js';
import type { SendMessageRequestPart } from '../task-client.js';
import { mapTransportCategory } from '../transport-categories.js';
import { ConsumerSessionReceiver } from './consumer-receiver.js';
import { ConsumerTokenRotation } from './consumer-token.js';
import {
  SESSION_ACCESS_REVOKED as ACCESS_REVOKED,
  SessionBackpressureError,
  SessionError,
  SessionFailedError,
} from './session-errors.js';
import { succeedsWithin } from './deadlines.js';
import { ManagedExchanges } from './managed-exchanges.js';
import {
  isAlreadyOpen,
  isTransientError,
  refusesAccess,
  retry,
  sendManagedClosedBeacon,
} from './managed-retry.js';
import {
  answersFinal,
  type OpenedSession,
  type SessionHttp,
} from './session-http.js';
import { hasFileParts, toWireParts } from './session-files.js';
import { fetchSessionHistory, laterTimetoken } from './session-history.js';
import { SESSION_LIFETIME_SEC, SessionTimer } from './session-timers.js';
import { NativeStreams, type SessionStreamReader } from './native-streams.js';
import { SessionStreams, type ExchangeStream } from './session-streams.js';
import { policyRefusalError } from './policy-refusal.js';
import { publishWithRetry } from './publish-retry.js';
import type { Message } from './stream-types.js';
import type {
  ExchangeOutcome as ReceivedOutcome,
  ExchangeOutcomeState,
  ExchangeProgress,
  SessionState,
} from './types.js';

const logger = createLogger('Session');

/** In flight plus queued, per session. */
export const MAX_PENDING_EXCHANGES = 8;
/** How long a managed (Connector) session's `close()` waits for its `closed` beacon. */
export const SESSION_CLOSE_TIMEOUT_MS = 5_000;
/** How long `close()` waits for the instance's `session_end` before settling locally. */
export const SESSION_CLOSE_SETTLE_MS = 10_000;
export const SESSION_READY_TIMEOUT_MS = 30_000;
/** The backend cancels a session still unready after 5 minutes, so a wait must end well before. */
export const MAX_SESSION_READY_TIMEOUT_MS = 120_000;
const NOT_READY = 'session_not_ready';
const isReplay = (opened: OpenedSession) => opened.idempotent === true;

/**
 * A string is sent as one text part.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export type SessionInput = string | SendMessageRequestPart[];

export type { ExchangeProgress, SessionState };

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface ExchangeOutcome {
  exchangeId: string;
  state: ExchangeOutcomeState;
  error?: string;
  reason?: string;
  /** Set only for `error: "auth_required"`; read it with `authRequiredFromOutcome()`. */
  details?: { integration: string; reason: string; connectUrl: string };
  artifacts: ArtifactRef[];
}

export type Unsubscribe = () => void;

/**
 * One correlated input inside a session; it ends in exactly one outcome.
 *
 * @experimental Part of the sessions preview; see {@link Session}.
 */
export interface Exchange {
  readonly exchangeId: string;
  onProgress(cb: (progress: ExchangeProgress) => void): Unsubscribe;
  /** Also replays the artifacts already received. */
  onArtifact(cb: (artifactRef: ArtifactRef) => void): Unsubscribe;
  /** Resolves with the one outcome; rejects only when `timeoutMs` passes first. */
  waitForOutcome(timeoutMs?: number): Promise<ExchangeOutcome>;
  /** Asks the provider to cancel; the outcome is still delivered. */
  cancel(): Promise<void>;
  /**
   * The messages of the session stream this exchange started, delivered at most once. May be
   * called once, any time after `send()`; the SDK starts the stream as soon as the exchange
   * settles, buffers up to 1000 messages (the oldest are dropped) and hands them over as you
   * iterate. Iteration ends when you leave the loop, the stream stops or the session closes. An
   * exchange that settles `completed` without a stream ends empty. It throws:
   * - `SessionFailedError` when the session fails, or with `session_access_revoked` when the
   *   stream's access could not be renewed (the session is then closed);
   * - `SessionStreamError` when the exchange settles `failed` or `canceled` without a stream (for
   *   example, canceled before its stream started), or the stream is of a kind this SDK does not
   *   consume (`stream_kind_unsupported`).
   *
   * Leaving the loop stops the stream for good, not the session: the session cannot stream again
   * (a further Subscribe in it is refused), and as nothing then renews its lease, it closes idle
   * within about 15 minutes. `cancel()` does not stop a running stream.
   *
   * A stream that starts without its `stream_started` having been seen (the exchange was settled
   * by recovery) carries no `templateValue`.
   *
   * A second call to `stream()` throws a `TypeError`.
   *
   * @experimental Part of the sessions preview; see {@link Session}.
   */
  stream(): AsyncIterable<Message>;
  /**
   * Each stream the agent opens from this exchange (`createStream()`), as the backend announces
   * it; also replays the ones already started. A stream may outlive its exchange and ends with
   * the session.
   *
   * @experimental Part of the sessions preview; see {@link Session}.
   */
  onStream(cb: (stream: SessionStreamReader) => void): Unsubscribe;
}

/**
 * One durable interaction with one agent, from `BlocksClient.openSession()`: many exchanges over
 * one channel.
 *
 * @experimental Sessions are a preview: refused with `SESSIONS_DISABLED` until enabled for
 * your org, and may change before general availability.
 */
export interface Session {
  readonly sessionId: string;
  readonly state: SessionState;
  /** Throws `SessionBackpressureError` rather than queue beyond the pending bound. */
  send(input: SessionInput): Exchange;
  /**
   * The bytes an `ArtifactRef` names, inline or a file on the session channel, read with
   * this session's token. Ending the session revokes that token, so a file is read through
   * this method only while the session is open.
   *
   * @experimental
   */
  downloadArtifact(ref: ArtifactRef): Promise<Uint8Array>;
  onStateChange(cb: (state: SessionState) => void): Unsubscribe;
  /**
   * Catches up after a gap or a reconnect: replays the session channel's history through the
   * usual filtering and dedup, then applies the backend's record of the session. Runs on its own
   * when a `seq` gap persists and after the subscription reconnects.
   */
  recover(): Promise<void>;
  /** Idempotent. Resolves once the session is terminal and its connection released. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface SessionTransport {
  pubnub: PubNub;
  http: SessionHttp;
  keys?: { subscribeKey: string; publishKey: string };
}

/** Lets the owning client track a session from creation until its connection is released. */
export interface SessionLifecycle {
  onCreated(session: ClientSession): void;
  onReleased(session: ClientSession): void;
}

function invoke<A extends unknown[]>(name: string, cb: (...args: A) => void, ...args: A): void {
  try {
    cb(...args);
  } catch (err) {
    logger('error', 'session callback threw', { callback: name, error: String(err) });
  }
}

export function toRequestParts(input: SessionInput): SendMessageRequestPart[] {
  const parts = typeof input === 'string' ? [textPart(input)] : input;
  if (!Array.isArray(parts))
    throw new TypeError('session input must be a string or an array of parts');
  return parts;
}

function refuseManagedFiles(parts: readonly SendMessageRequestPart[]): void {
  if (hasFileParts(parts)) throw new TypeError('managed sessions take no file parts');
}

class SessionExchange implements Exchange {
  private outcome?: ExchangeOutcome;
  private readonly artifacts: ArtifactRef[] = [];
  private readonly progressCbs = new Set<(progress: ExchangeProgress) => void>();
  private readonly artifactCbs = new Set<(artifactRef: ArtifactRef) => void>();
  private readonly waiters = new Set<(outcome: ExchangeOutcome) => void>();

  constructor(
    readonly exchangeId: string,
    private readonly requestCancel: (exchangeId: string) => Promise<void>,
    private readonly exchangeStream: ExchangeStream,
    private readonly nativeStreams: NativeStreams,
  ) {}

  get settled(): boolean {
    return this.outcome !== undefined;
  }

  onProgress(cb: (progress: ExchangeProgress) => void): Unsubscribe {
    this.progressCbs.add(cb);
    return () => this.progressCbs.delete(cb);
  }

  onArtifact(cb: (artifactRef: ArtifactRef) => void): Unsubscribe {
    for (const ref of this.artifacts) invoke('onArtifact', cb, ref);
    this.artifactCbs.add(cb);
    return () => this.artifactCbs.delete(cb);
  }

  waitForOutcome(timeoutMs?: number): Promise<ExchangeOutcome> {
    const { outcome } = this;
    if (outcome) return Promise.resolve(outcome);
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              this.waiters.delete(settle);
              reject(
                new Error(`exchange ${this.exchangeId} did not settle within ${timeoutMs} ms`),
              );
            }, timeoutMs);
      const settle = (settled: ExchangeOutcome) => {
        clearTimeout(timer);
        resolve(settled);
      };
      this.waiters.add(settle);
    });
  }

  async cancel(): Promise<void> {
    if (!this.settled) await this.requestCancel(this.exchangeId);
  }

  stream(): AsyncIterable<Message> {
    return this.exchangeStream.stream();
  }

  onStream(cb: (stream: SessionStreamReader) => void): Unsubscribe {
    return this.nativeStreams.onStream(this.exchangeId, (reader) => invoke('onStream', cb, reader));
  }

  progress(progress: ExchangeProgress): void {
    for (const cb of this.progressCbs) invoke('onProgress', cb, progress);
  }

  artifact(ref: ArtifactRef): void {
    this.artifacts.push(ref);
    for (const cb of this.artifactCbs) invoke('onArtifact', cb, ref);
  }

  settle(outcome: ExchangeOutcome): void {
    if (this.outcome) return;
    this.outcome = outcome;
    for (const waiter of this.waiters) waiter(outcome);
    this.waiters.clear();
    this.progressCbs.clear();
    this.artifactCbs.clear();
  }
}

/** How long an open waits, from its request to `session_ready`, and when that wait ends. */
export interface ReadyDeadline {
  timeoutMs: number;
  at: number;
}

export function readyDeadline(timeoutMs = SESSION_READY_TIMEOUT_MS): ReadyDeadline {
  if (
    typeof timeoutMs !== 'number' ||
    !(timeoutMs > 0 && timeoutMs <= MAX_SESSION_READY_TIMEOUT_MS)
  ) {
    throw new RangeError(
      `readyTimeoutMs must be a number greater than 0 and at most ${MAX_SESSION_READY_TIMEOUT_MS}`,
    );
  }
  return { timeoutMs, at: Date.now() + timeoutMs };
}

export function sessionIdleMs(idleTimeoutMs: number | undefined): number | undefined {
  if (idleTimeoutMs === undefined) return undefined;
  const max = SESSION_LIFETIME_SEC * 1_000;
  if (typeof idleTimeoutMs !== 'number' || !(idleTimeoutMs > 0 && idleTimeoutMs <= max)) {
    throw new RangeError(`idleTimeoutMs must be a number greater than 0 and at most ${max}`);
  }
  return idleTimeoutMs;
}

/** The session ends `canceled` when its ready deadline passes, so the open rejects with that code. */
export const readyTimeoutError = ({ timeoutMs }: ReadyDeadline) =>
  new SessionError('session_canceled', `session was not ready within ${timeoutMs} ms`);

/** The error an open rejects with when the session ends before it is ready. */
function terminalError(state: SessionState, error: string | undefined): SessionError {
  return state === 'failed'
    ? new SessionFailedError(error ?? 'session_failed')
    : new SessionError(`session_${state}`, `Session ${state} before it was ready`);
}

/** The provider exchange this session was opened from; each `exchange` names it, so History holds the link. */
export interface ExchangeParent {
  sessionId: string;
  exchangeId: string;
}

interface TrackedExchange {
  handle: SessionExchange;
  exchangeId: string;
  requestParts: SendMessageRequestPart[];
}

export class ClientSession implements Session {
  private seq = 0;
  private failure?: string;
  private readonly pending = new Map<string, SessionExchange>();
  private readonly stateCbs = new Set<(state: SessionState) => void>();
  private readonly terminalWaiters = new Set<() => void>();
  private readonly receiver: ConsumerSessionReceiver;
  private readonly listener: PubNub.Listener;
  private readonly token: ConsumerTokenRotation;
  private publishQueue: Promise<unknown> = Promise.resolve();
  private closing?: Promise<void>;
  private channelOpen = false;
  /** Set by close() alone; `closing` is also set when the counterpart ends the session. */
  private closeRequested = false;
  private released = false;
  private recovering?: Promise<void>;
  private readonly lifetime = new AbortController();
  private readonly managed?: ManagedExchanges;
  private readonly streams: SessionStreams;
  private readonly nativeStreams: NativeStreams;
  /**
   * The `opened` beacon answered a final state, was refused as already claimed, or the one-shot's
   * outcome arrived: the backend ends the session itself, and a `closed` beacon sent ahead of its
   * record of the exchange would drop that record.
   */
  private skipClosedBeacon = false;
  /** The exchange the `opened` beacon carries; a request-kind one makes the session a one-shot. */
  private oneShotExchangeId?: string;
  /** Aborted when a managed close starts, which ends an `opened` beacon still being retried. */
  private readonly closeStarted = new AbortController();
  /** The newest timetoken received with no gap open; history replays from here. */
  private lastTimetoken?: string;
  private readonly idle = new SessionTimer(() => this.idleOut());
  /** Exchanges whose parts are still being prepared, and the tail they chain on. */
  private preparing = 0;
  /** Exchanges not yet published; aborting one stops its upload. */
  private readonly unsent = new Map<string, AbortController>();
  private prepared: Promise<void> = Promise.resolve();

  private constructor(
    private readonly opened: OpenedSession,
    private readonly transport: SessionTransport,
    private readonly lifecycle: SessionLifecycle,
    private readonly idleMs: number | undefined,
    private readonly parent?: ExchangeParent,
  ) {
    this.streams = new SessionStreams({
      sessionId: opened.sessionId,
      http: transport.http,
      signal: this.lifetime.signal,
      answeredOverHttps: opened.managed === true,
      closeSession: () => this.close(),
    });
    this.nativeStreams = new NativeStreams({
      sessionId: opened.sessionId,
      consumerTransportUuid: opened.consumerTransportUuid,
      keys: transport.keys,
      fetchToken: (streamId, signal) =>
        transport.http.fetchNativeStreamToken(opened.sessionId, streamId, signal),
      signal: this.lifetime.signal,
    });
    this.receiver = new ConsumerSessionReceiver({
      parties: {
        sessionId: opened.sessionId,
        counterpartUuid: opened.providerTransportUuid,
        backendUuid: opened.backendTransportUuid,
        newWire: opened.managed !== true,
      },
      recover: () => this.recover(),
      events: {
        onStateChange: (state, error) => {
          if (state === 'failed') this.failure = error;
          this.stateChanged(state);
        },
        onProgress: (progress) => this.pending.get(progress.exchangeId)?.progress(progress),
        onArtifact: (artifact) =>
          this.pending.get(artifact.exchangeId)?.artifact(artifact.artifactRef as ArtifactRef),
        onOutcome: (outcome) => {
          if (outcome.exchangeId === this.oneShotExchangeId) this.skipClosedBeacon = true;
          this.settle(outcome);
        },
        onStreamStarted: (started) => this.streams.streamStarted(started),
        onNativeStreamStarted: (started) => this.nativeStreams.started(started),
        onStreamEnded: (exchangeId, streamId) => this.nativeStreams.ended(exchangeId, streamId),
        onStreamFailed: (exchangeId, streamId, reason) =>
          this.nativeStreams.failed(exchangeId, streamId, reason),
      },
    });
    if (opened.managed === true) {
      const { http } = transport;
      this.managed = new ManagedExchanges({
        sessionId: opened.sessionId,
        http,
        signal: this.lifetime.signal,
        isPending: (exchangeId) => this.pending.has(exchangeId),
        rejectExchange: (exchangeId) => this.settleUnsent(exchangeId, 'failed', 'publish_failed'),
        cancelLocally: (exchangeId) => this.settleUnsent(exchangeId, 'canceled'),
        revokeAccess: () => this.receiver.terminate('failed', ACCESS_REVOKED),
        recover: () =>
          this.recover().catch((err: unknown) =>
            logger('warn', 'session recovery after an exchange answer failed', {
              error: String(err),
            }),
          ),
      });
    }
    this.token = new ConsumerTokenRotation({
      sessionId: opened.sessionId,
      refresh: () => transport.http.refreshToken(opened.sessionId),
      setToken: (pamToken) => transport.pubnub.setToken(pamToken),
      resume: () => transport.pubnub.reconnect(),
      onRevoked: () => this.receiver.terminate('failed', ACCESS_REVOKED),
    });
    this.listener = {
      message: (event) => {
        if (event.channel === opened.sessionChannel && event.publisher !== undefined) {
          this.receive(event.publisher, event.message, event.timetoken);
        }
      },
    };
  }

  /** One History read catches a `session_ready` that beat the subscription. */
  static async open(
    opened: OpenedSession,
    transport: SessionTransport,
    options: {
      firstParts?: SendMessageRequestPart[];
      ready: ReadyDeadline;
      idleMs?: number;
      parent?: ExchangeParent;
    },
    lifecycle: SessionLifecycle,
  ): Promise<{ session: ClientSession; exchange?: Exchange }> {
    const session = new ClientSession(opened, transport, lifecycle, options.idleMs, options.parent);
    lifecycle.onCreated(session);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(readyTimeoutError(options.ready)),
        Math.max(0, options.ready.at - Date.now()),
      );
    });
    try {
      const ready = session.untilReady();
      // Awaited below; a terminal state can reject it while subscribe is still pending.
      ready.catch(() => undefined);
      await Promise.race([session.subscribeChannel(), ready, deadline]);
      if (!session.managed) {
        // The backend offered the session at open, so from here a close must reach the instance.
        session.channelOpen = true;
        // The read must finish first: it carries the seqs an earlier holder of this id sent.
        await Promise.race([Promise.all([session.catchUpOnReady(), ready]), deadline]);
      }
      const exchange =
        options.firstParts === undefined
          ? undefined
          : session.managed
            ? (refuseManagedFiles(options.firstParts), session.track(options.firstParts))
            : session.sendTracked(options.firstParts);
      if (session.managed) {
        session.oneShotExchangeId = exchange?.exchangeId;
        const sent = session.sendOpenedBeacon(exchange, options.ready.at);
        sent.catch(() => undefined);
        const result = await Promise.race([sent, ready, deadline]);
        // The input was turned down, so the session never becomes ready; its exchange has failed.
        if (result === 'rejected') return { session, exchange: exchange?.handle };
      }
      await Promise.race([ready, deadline]);
      // session_ready can land while a close (from destroy(), say) is publishing session_close.
      if (session.closeRequested) {
        throw new SessionError('session_canceled', 'The session was closed while opening');
      }
      // Or the session can end in the same tick it became ready. A one-shot call ends that way
      // by design, its result already delivered.
      if (session.receiver.isTerminal && !(session.managed && exchange?.handle.settled)) {
        throw terminalError(session.state, session.failure);
      }
      return { session, exchange: exchange?.handle };
    } catch (err) {
      // Not awaited: the deadline bounds the open, and close() is bounded on its own.
      session.close().catch((closeErr: unknown) => {
        logger('warn', 'session close after a failed open failed', { error: String(closeErr) });
      });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  get sessionId(): string {
    return this.opened.sessionId;
  }

  get state(): SessionState {
    return this.receiver.state;
  }

  send(input: SessionInput): Exchange {
    this.admitExchange();
    const requestParts = toRequestParts(input);
    if (this.managed) {
      refuseManagedFiles(requestParts);
      return this.sendManaged(this.track(requestParts));
    }
    return this.sendTracked(requestParts).handle;
  }

  async downloadArtifact(ref: ArtifactRef): Promise<Uint8Array> {
    return (await downloadArtifact(ref, this.transport.pubnub)).data;
  }

  /**
   * Exchanges publish in send order. One with a file part waits for its upload, and every
   * send behind it waits too, so a later text never overtakes an earlier file.
   */
  private sendTracked(requestParts: SendMessageRequestPart[]): TrackedExchange {
    const tracked = this.track(requestParts);
    const { exchangeId } = tracked;
    const parent = this.parent ? { parent: this.parent } : {};
    const failed = (err: unknown) => {
      logger('warn', 'exchange publish failed', { exchangeId, error: String(err) });
      this.receiver.forgetExchange(exchangeId);
      const error = policyRefusalError(err) ?? 'publish_failed';
      this.settle({ exchangeId, state: 'failed', error, artifacts: [] });
    };
    if (this.preparing === 0 && !hasFileParts(requestParts)) {
      this.publish({ type: 'exchange', exchangeId, requestParts, ...parent }).catch(failed);
      return tracked;
    }
    this.preparing += 1;
    const abort = new AbortController();
    this.unsent.set(exchangeId, abort);
    const ready = this.prepared.then(() =>
      abort.signal.aborted
        ? []
        : toWireParts(requestParts, {
            auth: { ...this.transport.http.uploadAuth, signal: abort.signal },
            sessionId: this.opened.sessionId,
            exchangeId,
          }),
    );
    // Canceled while waiting: it was settled locally, and never reaches the instance.
    ready.then(
      (parts) => {
        if (!this.unsent.delete(exchangeId)) return;
        this.publish({ type: 'exchange', exchangeId, requestParts: parts, ...parent }).catch(failed);
      },
      (err: unknown) => {
        if (this.unsent.delete(exchangeId)) failed(err);
      },
    );
    const done = () => {
      this.preparing -= 1;
    };
    this.prepared = ready.then(done, done);
    return tracked;
  }

  private async catchUpOnReady(): Promise<void> {
    await this.recover().catch((err: unknown) => {
      const message = isReplay(this.opened)
        ? 'reopen without History; new sends may reuse seq and be dropped'
        : 'session history read at open failed';
      logger('warn', message, { sessionId: this.sessionId, error: String(err) });
    });
  }

  private admitExchange(): void {
    if (this.state !== 'ready' || this.closeRequested || this.receiver.isEnding) {
      const ending = this.closeRequested || this.receiver.isEnding;
      const state = ending && !this.receiver.isTerminal ? 'closing' : this.state;
      throw new SessionError(NOT_READY, `Cannot send on a session that is ${state}`);
    }
    if (this.pending.size >= MAX_PENDING_EXCHANGES) {
      throw new SessionBackpressureError(MAX_PENDING_EXCHANGES);
    }
  }

  private sendManaged({ handle, exchangeId, requestParts }: TrackedExchange): Exchange {
    this.managed?.enqueue({
      exchangeId,
      requestParts,
      onAnswer: (answer) => this.streams.answered(exchangeId, answer),
    });
    return handle;
  }

  private settleUnsent(exchangeId: string, state: 'failed' | 'canceled', error?: string): void {
    this.receiver.forgetExchange(exchangeId);
    this.settle({ exchangeId, state, ...(error ? { error } : {}), artifacts: [] });
  }

  /** Serialized: overlapping triggers (a gap and a reconnect) run one recovery after another. */
  recover(): Promise<void> {
    const previous = this.recovering?.catch(() => {}) ?? Promise.resolve();
    const run = previous.then(() => this.recoverOnce());
    this.recovering = run;
    return run;
  }

  /** One recovery, in the order the receiver owns: terminal messages are deferred, then history replays. */
  private async recoverOnce(): Promise<void> {
    if (this.released || this.receiver.isTerminal) return;
    // Taken now: a live message accepted during recovery must not move the replay point past
    // what was missed before recovery began.
    const replayFrom = this.lastTimetoken;
    this.receiver.beginRecovery();
    let historyError: unknown;
    try {
      await this.replayHistory(replayFrom).catch((err: unknown) => {
        historyError = err;
      });
      this.receiver.historyReplayed();
    } finally {
      if (!this.released) this.receiver.finishRecovery();
    }
    if (historyError !== undefined) throw historyError;
  }

  /** A message held behind a gap must not move the replay point past the message it waits for. */
  private receive(publisher: string, message: unknown, timetoken: unknown, replayed = false): void {
    // A reopened session continues after the seqs an earlier holder of this creator id published.
    if (publisher === this.opened.consumerTransportUuid) this.continueSeqAfter(message);
    // A dropped message (the consumer's own echo, a stranger, a duplicate) is no evidence that
    // everything before it arrived, so only an accepted one moves the replay point.
    const accepted = this.receiver.receive(publisher, message, replayed);
    if (accepted && !this.receiver.hasGap) this.noteTimetoken(timetoken);
  }

  private continueSeqAfter(message: unknown): void {
    const seq = (message as { seq?: unknown } | null)?.seq;
    if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > this.seq) this.seq = seq;
  }

  private async replayHistory(replayFrom: string | undefined): Promise<void> {
    const fetched = await fetchSessionHistory(
      this.transport.pubnub,
      this.opened.sessionChannel,
      replayFrom,
      () => this.released || this.receiver.isTerminal,
    );
    for (const entry of fetched) {
      if (this.released || this.receiver.isTerminal) return;
      if (entry.uuid === undefined) continue;
      this.receive(entry.uuid, entry.message, entry.timetoken, true);
    }
  }

  private noteTimetoken(timetoken: unknown): void {
    this.lastTimetoken = laterTimetoken(this.lastTimetoken, timetoken);
  }

  onStateChange(cb: (state: SessionState) => void): Unsubscribe {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  close(): Promise<void> {
    this.closeRequested = true;
    // Deferred a tick so `closing` is set before runClose() emits a state change a callback could re-enter.
    this.closing ??= Promise.resolve().then(() => this.runClose());
    return this.closing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  private async runClose(): Promise<void> {
    if (this.managed) return this.runManagedClose();
    if (!this.receiver.isTerminal && !this.channelOpen) {
      // The instance already holds its offer, so it needs the close even before this client listens.
      this.transport.pubnub.setToken(this.opened.pamToken);
      await succeedsWithin(this.publish({ type: 'session_close' }), SESSION_CLOSE_SETTLE_MS, 'session publish');
      this.receiver.terminate('canceled');
    } else if (!this.receiver.isTerminal) {
      if (this.state !== 'open') this.receiver.beginClosing();
      // Bounded: it queues behind any publish still in flight, which may never finish.
      const published = await succeedsWithin(
        this.publish({ type: 'session_close' }),
        SESSION_CLOSE_SETTLE_MS,
        'session publish',
      );
      // Re-read: session_ready may have arrived while session_close was in flight.
      if (this.state === 'open') {
        this.receiver.terminate('canceled');
      } else {
        this.receiver.beginClosing();
        if (published) await this.untilTerminal(SESSION_CLOSE_SETTLE_MS);
        this.receiver.terminate('closed');
      }
    }
    this.release();
  }

  /** A managed session ends through its `closed` beacon, not `session_close`. */
  private async runManagedClose(): Promise<void> {
    this.closeStarted.abort();
    if (!this.receiver.isTerminal) {
      if (this.state !== 'open') this.receiver.beginClosing();
      this.managed?.stop();
      if (!this.skipClosedBeacon) {
        await succeedsWithin(
          sendManagedClosedBeacon(
            this.transport.http,
            this.sessionId,
            SESSION_CLOSE_TIMEOUT_MS,
            this.lifetime.signal,
          ),
          SESSION_CLOSE_TIMEOUT_MS,
          'managed closed beacon',
        );
      }
      // Re-read: session_ready may have arrived while the beacon was in flight.
      this.receiver.terminate(this.state === 'open' ? 'canceled' : 'closed');
    }
    this.release();
  }

  /** `rejected` when the backend turned the first exchange down; an access refusal fails the session. */
  private async sendOpenedBeacon(
    exchange: TrackedExchange | undefined,
    until: number,
  ): Promise<'answered' | 'rejected'> {
    const { http } = this.transport;
    const signal = AbortSignal.any([this.lifetime.signal, this.closeStarted.signal]);
    const exchangeId = exchange?.exchangeId;
    if (exchangeId) this.managed?.beginBeacon(exchangeId);
    try {
      const answer = await retry(
        () =>
          http.sendBeacon(
            this.sessionId,
            'opened',
            exchange && { exchangeId: exchange.exchangeId, requestParts: exchange.requestParts },
            signal,
          ),
        { retryable: isTransientError, signal, until },
      );
      if (exchangeId) {
        this.managed?.noteAnswer(exchangeId, answer);
        this.streams.answered(exchangeId, answer);
        if (answersFinal(answer)) this.skipClosedBeacon = true;
      }
    } catch (err) {
      // A transport error that outlasts the deadline is the open's ready timeout.
      if (signal.aborted || isTransientError(err)) return 'answered';
      if (isAlreadyOpen(err)) {
        // Another holder claimed the session; closing it would end it for them.
        this.skipClosedBeacon = true;
        throw err;
      }
      if (refusesAccess(err)) {
        this.receiver.terminate('failed', ACCESS_REVOKED);
      } else if (exchangeId) {
        this.settleUnsent(exchangeId, 'failed', 'publish_failed');
        return 'rejected';
      } else {
        throw err;
      }
    } finally {
      if (exchangeId) this.managed?.endBeacon(exchangeId);
    }
    return 'answered';
  }

  private track(requestParts: SendMessageRequestPart[]): TrackedExchange {
    const exchangeId = crypto.randomUUID();
    const handle = new SessionExchange(
      exchangeId,
      (id) => {
        if (this.managed) return this.managed.cancel(id);
        const unsent = this.unsent.get(id);
        if (unsent) {
          this.unsent.delete(id);
          unsent.abort();
          this.settleUnsent(id, 'canceled');
          return Promise.resolve();
        }
        return this.publish({ type: 'exchange_cancel', exchangeId: id });
      },
      this.streams.track(exchangeId),
      this.nativeStreams,
    );
    this.pending.set(exchangeId, handle);
    this.idle.stop();
    this.receiver.trackExchange(exchangeId);
    return { handle, exchangeId, requestParts };
  }

  private settle(outcome: ReceivedOutcome): void {
    const exchange = this.pending.get(outcome.exchangeId);
    if (!exchange) return;
    this.pending.delete(outcome.exchangeId);
    this.managed?.settled(outcome.exchangeId);
    this.streams.settled(outcome.exchangeId, outcome);
    exchange.settle({ ...outcome, artifacts: outcome.artifacts as ArtifactRef[] });
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idleMs === undefined || this.state !== 'ready' || this.pending.size > 0) return;
    this.idle.start(this.idleMs);
  }

  private idleOut(): void {
    if (this.state !== 'ready' || this.pending.size > 0) return;
    logger('info', 'session idle past the caller limit; closing it', {
      sessionId: this.sessionId,
      idleMs: this.idleMs,
    });
    this.close().catch((err: unknown) =>
      logger('warn', 'idle close failed', { sessionId: this.sessionId, error: String(err) }),
    );
  }

  private subscribeChannel(): Promise<void> {
    return new Promise((resolve) => {
      const { pubnub } = this.transport;
      this.listener.status = (status) => {
        const category = mapTransportCategory(status);
        if (category === 'connected' || category === 'reconnected') {
          this.token.onConnected();
          resolve();
        }
        // A blip resumes the same subscription; what was published meanwhile comes from history.
        if (category === 'reconnected') {
          this.recover().catch((err) =>
            logger('warn', 'session recovery after reconnect failed', { error: String(err) }),
          );
        }
        // A denial the one refresh cannot cure fails the session, which rejects the open.
        if (category === 'access_denied') this.token.onDenied();
      };
      pubnub.setToken(this.opened.pamToken);
      this.token.start(this.opened.ttlMinutes);
      pubnub.addListener(this.listener);
      pubnub.subscribe({ channels: [this.opened.sessionChannel] });
    });
  }

  private publish(fields: { type: string } & Record<string, unknown>): Promise<void> {
    const { sessionId, sessionChannel } = this.opened;
    const message = {
      ...fields,
      protocolVersion: CURRENT_PROTOCOL_VERSION,
      sessionId,
      seq: ++this.seq,
      ts: Date.now(),
    };
    // Serialized so the provider receives this sender's seqs in order.
    // Checked when the publish runs: one queued behind a stalled publish may outlive the session.
    const sent = this.publishQueue.then(() => {
      if (this.released) throw new SessionError(NOT_READY, 'The session is no longer open');
      return publishWithRetry(
        () =>
          this.transport.pubnub.publish({
            channel: sessionChannel,
            message,
            storeInHistory: true,
            meta: { sessionId, protocolVersion: CURRENT_PROTOCOL_VERSION },
          }),
        // An ending session publishes nothing more, though its release can wait on a close.
        { signal: this.lifetime.signal, proceed: () => !this.released && !this.receiver.isEnding },
      );
    });
    this.publishQueue = sent.catch(() => undefined);
    return sent.then(() => undefined);
  }

  private untilReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      const unsubscribe = this.onStateChange((state) => {
        if (state === 'ready') resolve();
        else if (this.receiver.isTerminal) reject(terminalError(state, this.failure));
        else return;
        unsubscribe();
      });
    });
  }

  private untilTerminal(timeoutMs: number): Promise<void> {
    if (this.receiver.isTerminal) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.terminalWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.terminalWaiters.add(done);
    });
  }

  private stateChanged(state: SessionState): void {
    if (state === 'ready') this.armIdle();
    else this.idle.stop();
    for (const cb of this.stateCbs) invoke('onStateChange', cb, state);
    if (!this.receiver.isTerminal) return;
    this.streams.sessionEnded(state, this.failure);
    this.nativeStreams.sessionEnded();
    for (const done of [...this.terminalWaiters]) done();
    // A terminal session publishes nothing more; close() releases it once it has run.
    if (!this.closing) this.closing = Promise.resolve().then(() => this.release());
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    this.idle.stop();
    this.token.stop();
    this.managed?.stop();
    this.streams.stop();
    this.lifetime.abort();
    const { pubnub } = this.transport;
    pubnub.removeListener(this.listener);
    pubnub.unsubscribeAll();
    pubnub.destroy();
    this.lifecycle.onReleased(this);
  }
}
