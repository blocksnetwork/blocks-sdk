import type { FileUploadAuth } from '../file-upload.js';
import type PubNub from 'pubnub';
import type { ConnectionsClient } from '../connections.js';
import { createLogger } from '../logger.js';
import type { JsonValue } from '../pubnub-types.js';
import { mapTransportCategory, type TransportStatusPayload } from '../transport-categories.js';
import type { DeclaredInput } from './exchange-input.js';
import type { OpenSessions } from './open-sessions.js';
import {
  ProviderSession,
  type SessionHandlers,
  type SessionOffer,
  type SessionsForExchange,
} from './provider-session.js';
import type { SessionDelegation } from './provider-types.js';
import type { ProviderStreams } from './provider-streams.js';
import { fetchSessionHistory } from './session-history.js';
import type { SessionLimits } from './session-timers.js';

const logger = createLogger('SessionProvider');

const SESSION_NEW = 'session_new';
const INSTANCE_ENDED = 'instance_ended';

/** The waits before each retry of a failed History read; after the last one fails, the read gives up. */
export const HISTORY_RETRY_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000];
// A session whose channel cannot be subscribed in this long fails rather than holding its seat.
export const SESSION_CONNECT_TIMEOUT_MS = 10_000;
const ENDED_SESSION_LIMIT = 1_024;

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;

const OFFER_STRINGS = [
  'sessionId',
  'channel',
  'pamToken',
  'creatorId',
  'backendId',
  'agentName',
  'ownerId',
] as const;

function parseSessionOffer(value: unknown): SessionOffer | undefined {
  if (!isObject(value) || value.type !== SESSION_NEW) return undefined;
  if (!OFFER_STRINGS.every((key) => isNonEmptyString(value[key]))) return undefined;
  if (value.orgId !== null && !isNonEmptyString(value.orgId)) return undefined;
  const { ttlMinutes } = value;
  if (typeof ttlMinutes !== 'number' || !(ttlMinutes > 0)) return undefined;
  return {
    sessionId: value.sessionId as string,
    channel: value.channel as string,
    pamToken: value.pamToken as string,
    ttlMinutes,
    creatorId: value.creatorId as string,
    backendId: value.backendId as string,
    agentName: value.agentName as string,
    orgId: value.orgId as string | null,
    ownerId: value.ownerId as string,
    callerClaims: isObject(value.callerClaims) ? (value.callerClaims as Record<string, JsonValue>) : {},
    ...parseDelegation(value.delegation),
  };
}

/** An offer whose `delegation` is malformed is served as a session with none. */
function parseDelegation(value: unknown): { delegation?: SessionDelegation } {
  if (!isObject(value)) return {};
  const { parentSessionId, parentExchangeId, rootSessionId, subjectUserId, depth } = value;
  if (
    ![parentSessionId, parentExchangeId, rootSessionId, subjectUserId].every(isNonEmptyString) ||
    !Number.isInteger(depth) ||
    (depth as number) < 1
  ) {
    return {};
  }
  return {
    delegation: {
      parentSessionId: parentSessionId as string,
      parentExchangeId: parentExchangeId as string,
      rootSessionId: rootSessionId as string,
      subjectUserId: subjectUserId as string,
      depth: depth as number,
    },
  };
}

export interface InstanceSessionsOptions {
  maxSessions: number;
  handlers: SessionHandlers;
  limits: SessionLimits;
  /** Backend auth for an artifact over the inline threshold; without it such an artifact fails its exchange. */
  upload?: FileUploadAuth;
  inputs?: readonly DeclaredInput[];
  /** A new PubNub client whose user id is this instance's id, for one session. */
  createClient(): PubNub;
  streams?: ProviderStreams;
  sessionsFor?: SessionsForExchange;
  connectionsFor(sessionId: string): ConnectionsClient;
  onInstanceEnded?(): void;
}

interface ChannelMessageEvent {
  channel?: unknown;
  publisher?: unknown;
  message?: unknown;
  timetoken?: unknown;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

class SessionWorker {
  readonly session: ProviderSession;
  readonly ended: Promise<void>;
  private readonly client: PubNub;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private released = false;
  private reads: Promise<void> = Promise.resolve();
  private markEnded!: () => void;
  private readonly listener = {
    message: (event: ChannelMessageEvent) => {
      const { channel, publisher, message, timetoken } = event;
      if (channel !== this.offer.channel || typeof publisher !== 'string') return;
      this.session.receive(publisher, message, timetoken);
    },
    status: (event: TransportStatusPayload) => this.onStatus(event),
  };

  constructor(
    private readonly offer: SessionOffer,
    handlers: SessionHandlers,
    limits: SessionLimits,
    upload: FileUploadAuth | undefined,
    inputs: readonly DeclaredInput[] | undefined,
    createClient: () => PubNub,
    sessionsFor: SessionsForExchange | undefined,
    connections: ConnectionsClient,
    onEnded: () => void,
    streams: ProviderStreams | undefined,
  ) {
    this.ended = new Promise((resolve) => {
      this.markEnded = resolve;
    });
    this.client = createClient();
    this.client.setToken(offer.pamToken);
    this.session = new ProviderSession({
      offer,
      pubnub: this.client,
      handlers,
      limits,
      streams,
      sessionsFor,
      upload,
      connections,
      inputs,
      readHistory: () => this.readHistory(),
      onEnded: () => {
        this.release();
        onEnded();
        this.markEnded();
      },
    });
  }

  start(): void {
    this.client.addListener(this.listener);
    this.client.subscribe({ channels: [this.offer.channel] });
    this.connectTimer = setTimeout(() => {
      logger('warn', 'session channel did not subscribe in time; failing the session', {
        sessionId: this.offer.sessionId,
        timeoutMs: SESSION_CONNECT_TIMEOUT_MS,
      });
      void this.session.failOpen('provider_error');
    }, SESSION_CONNECT_TIMEOUT_MS);
    this.connectTimer.unref?.();
  }

  /** A full instance answers on the channel without subscribing to it. */
  refuseAtCapacity(): void {
    void this.session.failOpen('provider_at_capacity');
  }

  private onStatus(event: TransportStatusPayload): void {
    const category = mapTransportCategory(event);
    // The token for this session was revoked: nothing more can be published or heard on it.
    if (category === 'access_denied') {
      void this.session.endLocally('session_access_revoked', 'failed');
      return;
    }
    if (this.started && category === 'reconnected') {
      void this.readHistory();
      return;
    }
    if (this.started || category !== 'connected') return;
    this.started = true;
    clearTimeout(this.connectTimer);
    void this.catchUpThenStart();
  }

  /**
   * A creator's close published before this subscription is in History; it ends the session
   * unopened. The open waits for the first attempt only; a failed one retries meanwhile.
   */
  private async catchUpThenStart(): Promise<void> {
    await new Promise<void>((resolve) => void this.readHistory(resolve));
    this.session.start();
  }

  /** Reads run one at a time, each back to the session's cursor as it stood when the read was asked for. */
  private readHistory(onFirstAttempt?: () => void): Promise<void> {
    // Fixed now: a live message applied while the read waits behind another, or between its
    // retries, must not move it past what it missed.
    const end = this.session.historyCursor;
    const read = this.reads.then(() => this.readWithRetries(end, onFirstAttempt));
    this.reads = read;
    return read;
  }

  /**
   * A failed attempt changes nothing: held messages stay held for the next. Once the last retry
   * fails the read gives up, and the session skips its gaps as a successful read would.
   */
  private async readWithRetries(
    end: string | undefined,
    onFirstAttempt: () => void = () => {},
  ): Promise<void> {
    if (this.released) return onFirstAttempt();
    const openAtStart = this.session.beginHistoryRead();
    try {
      for (let attempt = 0; !this.released; attempt++) {
        try {
          const entries = await fetchSessionHistory(
            this.client,
            this.offer.channel,
            end,
            () => this.released,
          );
          for (const entry of entries) {
            if (this.released) return;
            if (entry.uuid !== undefined) {
              this.session.receive(entry.uuid, entry.message, entry.timetoken, true);
            }
          }
          return;
        } catch (err) {
          const wait = HISTORY_RETRY_MS[attempt];
          logger('warn', `session history read failed; ${wait === undefined ? 'giving up' : 'retrying'}`, {
            sessionId: this.offer.sessionId,
            attempt: attempt + 1,
            error: String(err),
          });
          if (wait === undefined) return;
          if (attempt === 0) onFirstAttempt();
          await sleep(wait);
        }
      }
    } finally {
      onFirstAttempt();
      this.session.endHistoryRead(openAtStart);
    }
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    clearTimeout(this.connectTimer);
    try {
      this.client.removeListener(this.listener);
      this.client.unsubscribeAll();
      this.client.destroy();
    } catch {
      /* the client may already be torn down */
    }
  }
}

export class InstanceSessions implements OpenSessions {
  private readonly workers = new Map<string, SessionWorker>();
  private readonly ended = new Set<string>();
  private readonly countListeners = new Set<() => void>();
  private lastCount = 0;
  private draining = false;
  private stopped = false;

  constructor(private readonly options: InstanceSessionsOptions) {}

  /** Sessions held open; one that has started ending no longer counts. */
  get openSessionCount(): number {
    let count = 0;
    for (const worker of this.workers.values()) if (!worker.session.ending) count++;
    return count;
  }

  onSessionCountChange(listener: () => void): void {
    this.countListeners.add(listener);
  }

  /** A message from the instance channel, which only the backend can publish on. */
  receive(message: unknown): void {
    if (this.stopped) return;
    if (isObject(message) && message.type === INSTANCE_ENDED) {
      this.options.onInstanceEnded?.();
      return;
    }
    const offer = parseSessionOffer(message);
    if (!offer) return;
    // Deduped first: a repeated offer for a session held or ended must never publish another ending.
    if (this.workers.has(offer.sessionId) || this.ended.has(offer.sessionId)) return;
    const worker = new SessionWorker(
      offer,
      this.options.handlers,
      this.options.limits,
      this.options.upload,
      this.options.inputs,
      this.options.createClient,
      this.options.sessionsFor,
      this.options.connectionsFor(offer.sessionId),
      () => this.markEnded(offer.sessionId),
      this.options.streams,
    );
    this.workers.set(offer.sessionId, worker);
    // Counted before this session joins, so a full instance refuses it; a draining one refuses all.
    if (this.draining || this.openSessionCount > this.maxSessions) {
      worker.refuseAtCapacity();
      return;
    }
    worker.start();
    this.countChanged();
  }

  async closeSessions(): Promise<void> {
    this.draining = true;
    const workers = [...this.workers.values()];
    await Promise.all(workers.map((worker) => worker.session.ctx.close()));
    await Promise.all(workers.map((worker) => worker.ended));
  }

  /** Ends every session locally and publishes nothing; the backend fails them `route_lost`. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const worker of [...this.workers.values()]) {
      void worker.session.endLocally('route_lost', 'failed');
    }
  }

  private get maxSessions(): number {
    const requested = Math.floor(this.options.maxSessions);
    return Number.isFinite(requested) && requested >= 1 ? requested : 1;
  }

  private markEnded(sessionId: string): void {
    this.workers.delete(sessionId);
    this.ended.add(sessionId);
    if (this.ended.size > ENDED_SESSION_LIMIT) {
      this.ended.delete(this.ended.values().next().value as string);
    }
    this.countChanged();
  }

  private countChanged(): void {
    const count = this.openSessionCount;
    if (count === this.lastCount) return;
    this.lastCount = count;
    for (const listener of this.countListeners) {
      try {
        listener();
      } catch (err) {
        logger('error', 'onSessionCountChange threw', { error: String(err) });
      }
    }
  }
}
