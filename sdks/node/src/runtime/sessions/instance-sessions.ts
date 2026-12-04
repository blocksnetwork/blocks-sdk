import type PubNub from 'pubnub';
import { createLogger } from '../logger.js';
import type { JsonValue } from '../pubnub-types.js';
import { mapTransportCategory, type TransportStatusPayload } from '../transport-categories.js';
import type { OpenSessions } from './open-sessions.js';
import { ProviderSession, type SessionHandlers, type SessionOffer } from './provider-session.js';

const logger = createLogger('SessionProvider');

const SESSION_NEW = 'session_new';
const INSTANCE_ENDED = 'instance_ended';

const HISTORY_CATCH_UP = 25;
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
  };
}

export interface InstanceSessionsOptions {
  maxSessions: number;
  handlers: SessionHandlers;
  /** A new PubNub client whose user id is this instance's id, for one session. */
  createClient(): PubNub;
  onInstanceEnded?(): void;
}

interface ChannelMessageEvent {
  channel?: unknown;
  publisher?: unknown;
  message?: unknown;
}

class SessionWorker {
  readonly session: ProviderSession;
  readonly ended: Promise<void>;
  private readonly client: PubNub;
  private connectTimer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private released = false;
  private markEnded!: () => void;
  private readonly listener = {
    message: (event: ChannelMessageEvent) => {
      const { channel, publisher, message } = event;
      if (channel !== this.offer.channel || typeof publisher !== 'string') return;
      this.session.receive(publisher, message);
    },
    status: (event: TransportStatusPayload) => this.onStatus(event),
  };

  constructor(
    private readonly offer: SessionOffer,
    handlers: SessionHandlers,
    createClient: () => PubNub,
    onEnded: () => void,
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
    if (this.started || category !== 'connected') return;
    this.started = true;
    clearTimeout(this.connectTimer);
    void this.catchUpThenStart();
  }

  /** A creator's close published before this subscription is in History; it ends the session unopened. */
  private async catchUpThenStart(): Promise<void> {
    try {
      const page = await this.client.fetchMessages({ channels: [this.offer.channel], count: HISTORY_CATCH_UP });
      const messages = page.channels[this.offer.channel] ?? [];
      for (const m of [...messages].sort((a, b) => (BigInt(a.timetoken) < BigInt(b.timetoken) ? -1 : 1))) {
        if (typeof m.uuid === 'string') this.session.receive(m.uuid, m.message);
      }
    } catch (err) {
      logger('warn', 'session history read at open failed', {
        sessionId: this.offer.sessionId,
        error: String(err),
      });
    }
    this.session.start();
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
    const worker = new SessionWorker(offer, this.options.handlers, this.options.createClient, () =>
      this.markEnded(offer.sessionId),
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
