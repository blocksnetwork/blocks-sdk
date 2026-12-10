import { StreamClient } from '../../stream/stream-client.js';
import type { StreamAffinity } from '../../stream/descriptor.js';
import type { StreamFormat } from '../../stream/types.js';
import { createLogger } from '../logger.js';
import { hasCode, isTransientError, retry, withDeadline } from './managed-retry.js';
import { MANAGED_ERROR_CODES, SessionStreamError } from './session-errors.js';
import { TOKEN_REFRESH_AT } from './token-schedule.js';

const logger = createLogger('Session');

const STREAM_TOKEN_BUDGET_MS = 10_000;
/** A shared stream has no `stream_end` marker: `stream_ended` ends it after the reorder wait. */
const DRAIN_MS = 750;
/** A dedicated stream ends on its `stream_end` marker; `stream_ended` stops it if the marker never comes. */
const END_MARKER_WAIT_MS = 5_000;
const MAX_TRACKED_EXCHANGES = 256;

export interface NativeStreamStarted {
  exchangeId: string;
  streamId: string;
  format: StreamFormat;
  affinity: StreamAffinity;
  declaredStream?: string;
  metadata?: Record<string, unknown>;
}

export interface NativeStreamCredentials {
  streamId: string;
  channel: string;
  token: string;
  ttlMinutes: number;
}

/**
 * @experimental Part of the sessions preview; see {@link Exchange.onStream}.
 */
export interface SessionStreamReader {
  readonly streamId: string;
  readonly format: StreamFormat;
  readonly declaredStream?: string;
  readonly metadata?: Record<string, unknown>;
  /** Decoded bytes, for a `bytes` stream. Iterate one of `bytes()` or `events()`, once. */
  bytes(): AsyncIterable<Uint8Array>;
  /** Events, for an `events` stream. */
  events<T = unknown>(): AsyncIterable<T>;
  /** Stops reading; the session stays open. Idempotent. */
  stop(): Promise<void>;
}

export interface NativeStreamsHost {
  sessionId: string;
  consumerTransportUuid: string;
  keys?: { subscribeKey: string; publishKey: string };
  fetchToken(streamId: string, signal: AbortSignal): Promise<NativeStreamCredentials>;
  signal: AbortSignal;
}

class Reader implements SessionStreamReader {
  readonly streamId: string;
  readonly format: StreamFormat;
  readonly declaredStream?: string;
  readonly metadata?: Record<string, unknown>;
  private readonly affinity: StreamAffinity;
  private client?: StreamClient;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  private iterated = false;

  get done(): boolean {
    return this.stopped;
  }

  /** Its output has been handed to an iterator, which drains it. */
  get read(): boolean {
    return this.iterated;
  }
  private failure?: Error;
  private readonly ready: Promise<void>;

  constructor(
    private readonly host: NativeStreamsHost,
    started: NativeStreamStarted,
    private readonly onDone: () => void,
    private readonly onRead: () => void,
  ) {
    this.streamId = started.streamId;
    this.format = started.format;
    this.declaredStream = started.declaredStream;
    this.metadata = started.metadata;
    this.affinity = started.affinity;
    this.ready = this.start(started).catch((err: unknown) => {
      this.failure = err instanceof Error ? err : new Error(String(err));
      this.stopped = true;
      this.onDone();
    });
  }

  bytes(): AsyncIterable<Uint8Array> {
    return this.iterate((client) => client.bytes());
  }

  events<T = unknown>(): AsyncIterable<T> {
    return this.iterate((client) => client.events<T>());
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.refreshTimer);
    await this.ready;
    await this.client?.end();
    this.onDone();
  }

  /** Waits from the later of `stream_ended` and the client's start: a slow first token still delivers. */
  ended(): void {
    const wait = this.affinity === 'shared' ? DRAIN_MS : END_MARKER_WAIT_MS;
    void this.ready.then(() => {
      setTimeout(() => void this.stop(), wait).unref?.();
    });
  }

  failed(reason: string): void {
    this.failure ??= new SessionStreamError(reason, 'failed');
    void this.stop();
  }

  private async *iterate<T>(read: (client: StreamClient) => AsyncIterable<T>): AsyncIterable<T> {
    this.iterated = true;
    this.onRead();
    await this.ready;
    if (this.client) yield* read(this.client);
    if (this.failure) throw this.failure;
  }

  private async start(started: NativeStreamStarted): Promise<void> {
    const { keys } = this.host;
    if (!keys) throw new SessionStreamError('stream_keys_unavailable', 'failed');
    const credentials = await this.fetch();
    if (this.stopped) return;
    this.client = new StreamClient({
      ...keys,
      token: credentials.token,
      agentName: 'session',
      streamId: credentials.streamId,
      channel: credentials.channel,
      format: started.format,
      direction: 'inbound',
      affinity: started.affinity,
      userId: this.host.consumerTransportUuid,
    });
    // The client ends itself on a fatal error; iteration then throws instead of ending clean.
    this.client.onError((err) => {
      if (err.fatal) this.failed('stream_access_lost');
    });
    this.scheduleRefresh(credentials.ttlMinutes);
  }

  private async fetch(): Promise<NativeStreamCredentials> {
    const { signal } = this.host;
    const until = Date.now() + STREAM_TOKEN_BUDGET_MS;
    try {
      return await retry(
        () => withDeadline(until, signal, (attempt) => this.host.fetchToken(this.streamId, attempt)),
        {
          retryable: (err) =>
            isTransientError(err) || hasCode(err, MANAGED_ERROR_CODES.streamNotFound),
          signal,
          until,
        },
      );
    } catch {
      throw new SessionStreamError('stream_credentials_unavailable', 'failed');
    }
  }

  private scheduleRefresh(ttlMinutes: number): void {
    this.refreshTimer = setTimeout(async () => {
      if (this.stopped) return;
      try {
        const next = await this.fetch();
        if (this.stopped) return;
        this.client?.setToken(next.token);
        this.scheduleRefresh(next.ttlMinutes);
      } catch (err) {
        if (this.stopped) return;
        logger('warn', 'stream token refresh failed; ending the stream', {
          sessionId: this.host.sessionId,
          streamId: this.streamId,
          error: String(err),
        });
        this.failed('stream_credentials_unavailable');
      }
    }, ttlMinutes * 60_000 * TOKEN_REFRESH_AT);
    this.refreshTimer.unref?.();
  }
}

const streamKey = (exchangeId: string, streamId: string) => `${exchangeId}/${streamId}`;

export class NativeStreams {
  private readonly byExchange = new Map<string, Reader[]>();
  private readonly byStream = new Map<string, Reader>();
  private readonly listeners = new Map<string, Set<(reader: SessionStreamReader) => void>>();
  private over = false;

  constructor(private readonly host: NativeStreamsHost) {}

  onStream(exchangeId: string, cb: (reader: SessionStreamReader) => void): () => void {
    const set = this.listeners.get(exchangeId) ?? new Set();
    set.add(cb);
    this.listeners.set(exchangeId, set);
    this.evictOldest();
    for (const reader of this.byExchange.get(exchangeId) ?? []) cb(reader);
    return () => set.delete(cb);
  }

  started(started: NativeStreamStarted): void {
    const key = streamKey(started.exchangeId, started.streamId);
    if (this.over || this.byStream.has(key)) return;
    // A reader stays for a late onStream() until it has finished and been read: unread output is kept.
    const reader = new Reader(this.host, started, () => {
      this.byStream.delete(key);
      this.retireIfSpent(started.exchangeId, reader);
    }, () => this.retireIfSpent(started.exchangeId, reader));
    this.byStream.set(key, reader);
    const readers = this.byExchange.get(started.exchangeId) ?? [];
    readers.push(reader);
    this.byExchange.set(started.exchangeId, readers);
    this.evictOldest();
    for (const cb of this.listeners.get(started.exchangeId) ?? []) {
      try {
        cb(reader);
      } catch (err) {
        logger('error', 'onStream callback threw', { error: String(err) });
      }
    }
  }

  private retireIfSpent(exchangeId: string, reader: Reader): void {
    if (!reader.done || !reader.read) return;
    const left = this.byExchange.get(exchangeId)?.filter((r) => r !== reader);
    if (left?.length) this.byExchange.set(exchangeId, left);
    else this.byExchange.delete(exchangeId);
  }

  ended(exchangeId: string, streamId: string): void {
    this.byStream.get(streamKey(exchangeId, streamId))?.ended();
  }

  failed(exchangeId: string, streamId: string, reason: string): void {
    this.byStream.get(streamKey(exchangeId, streamId))?.failed(reason);
  }

  sessionEnded(): void {
    this.over = true;
    for (const reader of this.byStream.values()) void reader.stop();
  }

  private evictOldest(): void {
    for (const map of [this.byExchange, this.listeners]) {
      while (map.size > MAX_TRACKED_EXCHANGES) {
        const [oldest] = map.keys();
        map.delete(oldest);
      }
    }
  }
}
