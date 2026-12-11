import { isolateCallbacks } from './callbacks.js';
import { classifyInbound } from './counterpart.js';
import { InOrderDelivery } from './in-order-delivery.js';
import { authRequiredDetailsOfOutcome } from './session-errors.js';
import type { NativeStreamStarted } from './native-streams.js';
import type { StreamMode, StreamStarted } from './stream-types.js';
import {
  TERMINAL_SESSION_STATES,
  type ExchangeArtifact,
  type ExchangeOutcome,
  type ExchangeOutcomeState,
  type ExchangeProgress,
  type SessionMessage,
  type SessionParties,
  type SessionState,
  type TerminalSessionState as TerminalState,
  sessionEndOf,
} from './types.js';

const TERMINAL_MESSAGES: ReadonlySet<unknown> = new Set(['session_closed', 'session_failed', 'session_end']);

const FOREIGN_SUBSCRIBE = 'foreign_subscribe';
const NATIVE = 'native';
const STREAM_FORMATS: ReadonlySet<unknown> = new Set(['bytes', 'events']);
const STREAM_AFFINITIES: ReadonlySet<unknown> = new Set(['dedicated', 'shared']);
const MAX_KNOWN_EXCHANGES = 256;
const MAX_KNOWN_STREAMS = 1_024;
const UNKNOWN_STREAM_KIND = 'session_stream';
const PRODUCER_LOST = 'producer_lost';

const STREAM_MODES: ReadonlySet<unknown> = new Set<StreamMode>(['access_manager', 'consent']);

const OUTCOME_STATES: ReadonlySet<string> = new Set<ExchangeOutcomeState>([
  'completed',
  'failed',
  'canceled',
]);

export interface ConsumerReceiverEvents {
  /** `error` accompanies a `failed` terminal state. */
  onStateChange?(state: SessionState, error?: string): void;
  onProgress?(progress: ExchangeProgress): void;
  onArtifact?(artifact: ExchangeArtifact): void;
  onOutcome?(outcome: ExchangeOutcome): void;
  /** A stream began for an exchange this session sent; at most once per stream. */
  onStreamStarted?(started: StreamStarted): void;
  /** The backend announced a stream the agent opened from an exchange this session sent. */
  onNativeStreamStarted?(started: NativeStreamStarted): void;
  onStreamEnded?(exchangeId: string, streamId: string): void;
  onStreamFailed?(exchangeId: string, streamId: string, reason: string): void;
}

export interface ConsumerSessionReceiverOptions {
  parties: SessionParties;
  recover(): Promise<void>;
  events?: ConsumerReceiverEvents;
  /** The state the session is in when receiving starts. */
  state?: SessionState;
}

interface Recovery {
  deferred: SessionMessage[];
  cutoffs: Map<string, number>;
  /** The first local end asked for while the recovery is open or winding down. */
  localEnd?: { state: TerminalState; error?: string };
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A `foreign_subscribe` stream's address, template and mode, or undefined when they are malformed. */
function foreignSubscribeFields(message: SessionMessage): Partial<StreamStarted> | undefined {
  const { channel, wildcard } = message;
  const address =
    typeof channel === 'string' && wildcard === undefined
      ? { channel }
      : typeof wildcard === 'string' && channel === undefined
        ? { wildcard }
        : undefined;
  if (address === undefined || !STREAM_MODES.has(message.mode)) return undefined;
  return {
    ...address,
    templateParam: optionalString(message.templateParam),
    templateValue: optionalString(message.templateValue),
    mode: message.mode as StreamMode,
    presence: false,
  };
}

function isProducerEnding(message: SessionMessage): boolean {
  return message.type === 'stream_ended' || message.reason === PRODUCER_LOST;
}

function withoutUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * The consumer side of one session channel: counterpart filtering, in-order
 * delivery per sender, and exchange settlement. Each exchange settles once,
 * and the terminal state reaches `onStateChange` at most once.
 */
export class ConsumerSessionReceiver {
  private current: SessionState;
  private ending = false;
  /** A local end waits for an open recovery to wind down, but no new work may start meanwhile. */
  private endRequested = false;
  /** Unsettled exchanges, in the order they were tracked, with artifacts received so far. */
  private readonly unsettled = new Map<string, unknown[]>();
  private readonly startedStreams = new Set<string>();
  private readonly knownExchanges = new Set<string>();
  /** `{exchangeId}/{streamId}`: two exchanges may each start the same shared stream. */
  private readonly nativeStreams = new Set<string>();
  /** Stopped streams, bounded: only a replayed `stream_started` consults it. */
  private readonly stoppedNative = new Set<string>();
  /** Endings that arrived before their `stream_started`, as a recovery may replay it later. */
  private readonly earlyEndings = new Map<string, SessionMessage>();
  private readonly delivery: InOrderDelivery<SessionMessage>;
  private readonly events: ConsumerReceiverEvents;
  private recovery?: Recovery;
  /** Set while finishRecovery runs, so a callback it fires cannot re-enter it. */
  private finishing?: Recovery;

  constructor(private readonly options: ConsumerSessionReceiverOptions) {
    this.current = options.state ?? 'open';
    this.events = isolateCallbacks(options.events ?? {});
    this.delivery = new InOrderDelivery({
      deliver: (message) => this.dispatch(message),
      recover: options.recover,
    });
  }

  get state(): SessionState {
    return this.current;
  }

  /** True while a message waits behind a `seq` gap; history must replay from before it. */
  get hasGap(): boolean {
    return this.delivery.holding;
  }

  /** True from the moment the session starts ending, before its state turns terminal. */
  get isEnding(): boolean {
    return this.ending || this.isTerminal || this.endRequested;
  }

  get isTerminal(): boolean {
    return TERMINAL_SESSION_STATES.has(this.current);
  }

  trackExchange(exchangeId: string): void {
    if (this.isTerminal) return;
    this.unsettled.set(exchangeId, []);
    this.knownExchanges.add(exchangeId);
    if (this.knownExchanges.size > MAX_KNOWN_EXCHANGES) {
      const [oldest] = this.knownExchanges;
      this.knownExchanges.delete(oldest);
    }
  }

  /** Stops tracking an exchange settled outside the channel, such as one whose publish failed. */
  forgetExchange(exchangeId: string): void {
    this.unsettled.delete(exchangeId);
  }

  /**
   * Returns true when the message passed counterpart filtering and dedup, even if held.
   * `replayed` marks a message read from history rather than received live.
   */
  receive(publisher: string, message: unknown, replayed = false): boolean {
    const inbound = classifyInbound('consumer', this.options.parties, publisher, message);
    const body = message as SessionMessage;
    switch (inbound.kind) {
      case 'drop':
        return false;
      case 'notice':
        this.dispatch(body);
        return true;
      case 'sequenced':
        return !this.isTerminal && this.delivery.accept(publisher, inbound.seq, body, replayed);
    }
  }

  /** Enters `closing` once the consumer has asked to close; a later `session_ready` no longer applies. */
  beginClosing(): void {
    if (!this.isTerminal && this.current !== 'closing') this.changeState('closing');
  }

  /**
   * Ends the session, settling unsettled exchanges locally. A no-op once terminal. An open
   * recovery ends first, so a terminal message it deferred, or a terminal state it recorded,
   * wins over this local one; among local ends the first wins, including over one a callback
   * starts while the recovery winds down.
   */
  terminate(state: TerminalState, error?: string): void {
    const recovery = this.recovery ?? this.finishing;
    if (!recovery) return this.end(state, error);
    recovery.localEnd ??= { state, error };
    this.endRequested = true;
    this.finishRecovery();
  }

  private end(state: TerminalState, error?: string): void {
    // The first end wins, even over one a callback starts while this one hands artifacts over.
    if (this.ending || this.isTerminal) return;
    this.ending = true;
    // A received artifact stays with its exchange. A held outcome is dropped: the provider's
    // messages before it never arrived, so it cannot be reported as the exchange's result.
    const heldArtifacts = this.delivery.heldMessages().filter((m) => m.type === 'exchange_artifact');
    this.delivery.dispose();
    for (const message of heldArtifacts) this.onArtifact(message);
    this.current = state;
    for (const [exchangeId, artifacts] of [...this.unsettled]) {
      this.settle(
        state === 'failed'
          ? { exchangeId, state: 'failed', error, artifacts }
          : { exchangeId, state: 'canceled', artifacts },
      );
    }
    this.events.onStateChange?.(state, error);
  }

  /**
   * Starts a recovery. Until {@link finishRecovery}, a terminal message (`session_closed` or
   * `session_failed`), live, replayed or delivered from behind a gap, is deferred rather than
   * applied.
   */
  beginRecovery(): void {
    if (this.recovery) throw new Error('a session recovery is already open');
    this.recovery = { deferred: [], cutoffs: this.delivery.heldCutoffs() };
  }

  /**
   * Adds the gaps the replay revealed to those open when recovery began; recovery closes both. A
   * gap a live message opened since, with nothing above it from history, keeps its own timer, as
   * its missing message may still be in flight.
   */
  historyReplayed(): void {
    const cutoffs = this.recovery?.cutoffs;
    if (!cutoffs) return;
    for (const [sender, seq] of this.delivery.replayedCutoffs()) {
      cutoffs.set(sender, Math.max(seq, cutoffs.get(sender) ?? 0));
    }
  }

  /**
   * Ends a recovery in one order, so no step cuts another short: skip the gaps history did not
   * fill, then apply the deferred terminal messages. A session about to end skips every gap, as
   * no live message will fill one in time.
   */
  finishRecovery(): void {
    const recovery = this.recovery;
    if (!recovery || this.finishing) return;
    this.finishing = recovery;
    try {
      this.finish(recovery);
    } finally {
      this.finishing = undefined;
    }
  }

  private finish(recovery: Recovery): void {
    const ending = recovery.deferred.length > 0;
    // A requested local end applies even if a step throws, or the session would refuse sends
    // without ever ending.
    try {
      try {
        this.delivery.skipThrough(ending ? this.delivery.heldCutoffs() : recovery.cutoffs);
      } finally {
        this.recovery = undefined;
      }
      for (const message of recovery.deferred) this.dispatch(message);
    } finally {
      if (recovery.localEnd) this.end(recovery.localEnd.state, recovery.localEnd.error);
    }
  }

  private dispatch(message: SessionMessage): void {
    if (this.isTerminal) return;
    if (this.recovery && TERMINAL_MESSAGES.has(message.type)) {
      this.recovery.deferred.push(message);
      return;
    }
    this.apply(message);
  }

  private apply(message: SessionMessage): void {
    switch (message.type) {
      case 'session_ready':
        if (this.current === 'open') this.changeState('ready');
        return;
      case 'exchange_progress':
        return this.onProgress(message);
      case 'exchange_artifact':
        return this.onArtifact(message);
      case 'exchange_outcome':
        return this.onOutcome(message);
      case 'stream_started':
        return message.kind === NATIVE
          ? this.onNativeStreamStarted(message)
          : this.onStreamStarted(message);
      case 'stream_ended':
      case 'stream_failed':
        return this.onStreamStopped(message);
      case 'session_closed':
        return this.end('closed');
      case 'session_failed':
        return this.end('failed', optionalString(message.error));
      case 'session_end': {
        const ending = sessionEndOf(message);
        if (!ending) return;
        return this.end(ending.state, ending.state === 'failed' ? ending.reason : undefined);
      }
    }
  }

  private changeState(state: SessionState): void {
    this.current = state;
    this.events.onStateChange?.(state);
  }

  private unsettledId(message: SessionMessage): string | undefined {
    const id = optionalString(message.exchangeId);
    return id !== undefined && this.unsettled.has(id) ? id : undefined;
  }

  private onProgress(message: SessionMessage): void {
    const exchangeId = this.unsettledId(message);
    if (exchangeId === undefined) return;
    this.events.onProgress?.(
      withoutUndefined({
        exchangeId,
        message: optionalString(message.message),
        progress: message.progress,
      }),
    );
  }

  private onArtifact(message: SessionMessage): void {
    const exchangeId = this.unsettledId(message);
    if (exchangeId === undefined || message.artifactRef === undefined) return;
    this.unsettled.get(exchangeId)?.push(message.artifactRef);
    this.events.onArtifact?.(
      withoutUndefined({
        exchangeId,
        artifactRef: message.artifactRef,
        outputId: optionalString(message.outputId),
      }),
    );
  }

  private onStreamStarted(message: SessionMessage): void {
    const exchangeId = optionalString(message.exchangeId);
    const streamId = optionalString(message.streamId);
    // A session stream of an ordinary agent describes itself without a `kind`.
    const kind = optionalString(message.kind) ?? UNKNOWN_STREAM_KIND;
    if (
      exchangeId === undefined ||
      streamId === undefined ||
      !this.unsettled.has(exchangeId) ||
      this.startedStreams.has(streamId)
    ) {
      return;
    }
    // Only the kind the SDK consumes has fields to check; any other is the session's to refuse.
    const fields = kind === FOREIGN_SUBSCRIBE ? foreignSubscribeFields(message) : {};
    if (!fields) return;
    this.startedStreams.add(streamId);
    this.events.onStreamStarted?.(withoutUndefined({ exchangeId, streamId, kind, ...fields }));
  }

  private onNativeStreamStarted(message: SessionMessage): void {
    const exchangeId = optionalString(message.exchangeId);
    const streamId = optionalString(message.streamId);
    if (
      exchangeId === undefined ||
      streamId === undefined ||
      !this.knownExchanges.has(exchangeId) ||
      this.nativeStreams.has(`${exchangeId}/${streamId}`) ||
      this.stoppedNative.has(`${exchangeId}/${streamId}`) ||
      !STREAM_FORMATS.has(message.format) ||
      !STREAM_AFFINITIES.has(message.affinity)
    ) {
      return;
    }
    this.nativeStreams.add(`${exchangeId}/${streamId}`);
    const { metadata } = message;
    this.events.onNativeStreamStarted?.(
      withoutUndefined({
        exchangeId,
        streamId,
        format: message.format as NativeStreamStarted['format'],
        affinity: message.affinity as NativeStreamStarted['affinity'],
        declaredStream: optionalString(message.declaredStream),
        metadata:
          typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
            ? (metadata as Record<string, unknown>)
            : undefined,
      }),
    );
    const key = `${exchangeId}/${streamId}`;
    const early = this.earlyEndings.get(key);
    if (early !== undefined) {
      this.earlyEndings.delete(key);
      this.onStreamStopped(early);
    }
  }

  private onStreamStopped(message: SessionMessage): void {
    const exchangeId = optionalString(message.exchangeId);
    const streamId = optionalString(message.streamId);
    if (exchangeId === undefined || streamId === undefined) return;
    const key = `${exchangeId}/${streamId}`;
    if (!this.nativeStreams.delete(key)) {
      // A setup refusal is never kept: a retried setup may reuse the id of a stream still live.
      const awaitsAnnouncement =
        isProducerEnding(message) &&
        this.knownExchanges.has(exchangeId) &&
        !this.stoppedNative.has(key) &&
        !this.earlyEndings.has(key);
      if (awaitsAnnouncement) {
        this.earlyEndings.set(key, message);
        if (this.earlyEndings.size > MAX_KNOWN_STREAMS) {
          const [oldest] = this.earlyEndings.keys();
          this.earlyEndings.delete(oldest);
        }
      }
      return;
    }
    this.stoppedNative.add(key);
    if (this.stoppedNative.size > MAX_KNOWN_STREAMS) {
      const [oldest] = this.stoppedNative;
      this.stoppedNative.delete(oldest);
    }
    if (message.type === 'stream_ended') this.events.onStreamEnded?.(exchangeId, streamId);
    else {
      const reason = optionalString(message.reason) ?? 'stream_failed';
      this.events.onStreamFailed?.(exchangeId, streamId, reason);
    }
  }

  private onOutcome(message: SessionMessage): void {
    const exchangeId = this.unsettledId(message);
    if (exchangeId === undefined || !OUTCOME_STATES.has(message.state as string)) return;
    const received = this.unsettled.get(exchangeId) ?? [];
    this.settle({
      exchangeId,
      state: message.state as ExchangeOutcomeState,
      error: optionalString(message.error),
      reason: optionalString(message.reason),
      details: authRequiredDetailsOfOutcome(message),
      artifacts: received,
    });
  }

  private settle(outcome: ExchangeOutcome): void {
    this.unsettled.delete(outcome.exchangeId);
    this.events.onOutcome?.(withoutUndefined(outcome));
  }
}
