import type PubNub from 'pubnub';
import { createLogger } from '../logger.js';
import { isRateLimited, rateLimitBackoffMs, retryAfterOf } from '../rate-limit.js';
import { mapTransportCategory } from '../transport-categories.js';
import { isRefusal } from './session-http.js';
import { fetchSessionHistory, type HistoryEntry, laterTimetoken } from './session-history.js';
import { TOKEN_REFRESH_AT, TOKEN_RETRY_MAX_MS, TOKEN_RETRY_MIN_MS } from './token-schedule.js';
import { buildTranscript, type SessionReadGrant, type SessionTranscript } from './transcript.js';
import { TERMINAL_SESSION_STATES } from './types.js';

const logger = createLogger('TranscriptFollow');

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface FollowTranscriptOptions {
  /** Called once when the follow stops on an error it cannot recover from, such as a refused renewal. */
  onError?: (error: Error) => void;
  /** Aborting stops the follow, as `close()` does; aborted before the first read completes, the promise rejects with its reason. */
  signal?: AbortSignal;
}

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface TranscriptFollow {
  /** The transcript last passed to `onUpdate`. */
  readonly transcript: SessionTranscript;
  /** Stops following and releases the reader's connection. Idempotent. */
  close(): void;
}

export interface FollowDeps {
  mint(signal: AbortSignal): Promise<SessionReadGrant>;
  /** A PubNub client acting as the grant's reader, its token set. */
  reader(grant: SessionReadGrant): PubNub;
}

type Listener = Parameters<PubNub['addListener']>[0];

const entryKey = (entry: HistoryEntry) => `${entry.timetoken}:${entry.uuid ?? ''}`;

/** Each live message refolds all entries through {@link buildTranscript}, so a follow reads what `readTranscript` would. */
export class TranscriptFollower implements TranscriptFollow {
  private grant!: SessionReadGrant;
  private client: PubNub | undefined;
  private listener: Listener | undefined;
  private readonly entries: HistoryEntry[] = [];
  private readonly keys = new Set<string>();
  private cursor: string | undefined;
  private current!: SessionTranscript;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private catchUpTimer: ReturnType<typeof setTimeout> | undefined;
  /** Where History still has to be read from: set at each connect, cleared once a catch-up lands. */
  private gapFrom: string | undefined;
  private catchUpRetryMs = TOKEN_RETRY_MIN_MS;
  /** Only the newest catch-up may clear the gap or re-arm its retry. */
  private catchUpSeq = 0;
  /** A rate-limited mint holds every renewal, a denial's included, until this time (ms). */
  private notBefore = 0;
  private retryMs = TOKEN_RETRY_MIN_MS;
  /** The first denial mints at once; a reader denied again before any message backs off. */
  private deniedMs = 0;
  private renewing = false;
  private readonly aborter = new AbortController();
  private stopped = false;
  private ending = false;

  constructor(
    private readonly deps: FollowDeps,
    private readonly onUpdate: (transcript: SessionTranscript) => void,
    private readonly options: FollowTranscriptOptions,
    private readonly onStop: () => void,
  ) {}

  get transcript(): SessionTranscript {
    return this.current;
  }

  get signal(): AbortSignal {
    return this.aborter.signal;
  }

  async start(): Promise<void> {
    const grant = await this.deps.mint(this.aborter.signal);
    this.throwIfStopped();
    const client = this.deps.reader(grant);
    try {
      // Before History, so an empty channel still subscribes from a point that misses nothing.
      this.cursor = String((await client.time()).timetoken);
      const history = await fetchSessionHistory(client, grant.sessionChannel, undefined, () => this.stopped);
      this.throwIfStopped();
      this.grant = grant;
      this.add(history);
    } catch (err) {
      client.destroy();
      throw err;
    }
    this.deliver(buildTranscript(grant, this.entries));
    if (this.stopped || this.isEnded()) {
      client.destroy();
      // onUpdate may have called destroy(), which rejects the follow as any destroy() does.
      this.throwIfStopped();
      this.stop();
      return;
    }
    this.subscribe(grant, client);
  }

  close(): void {
    this.stop();
  }

  private throwIfStopped(): void {
    if (this.stopped) throw this.aborter.signal.reason ?? new Error('The follow was closed');
  }

  private stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.catchUpTimer);
    this.aborter.abort();
    this.release();
    this.onStop();
  }

  private release(): void {
    if (!this.client) return;
    if (this.listener) this.client.removeListener(this.listener);
    this.client.unsubscribeAll();
    this.client.destroy();
    this.client = undefined;
    this.listener = undefined;
  }

  private add(entries: readonly HistoryEntry[]): boolean {
    let added = false;
    for (const entry of entries) {
      const key = entryKey(entry);
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const last = this.entries[this.entries.length - 1];
      this.entries.push(entry);
      if (last && BigInt(entry.timetoken) < BigInt(last.timetoken)) {
        this.entries.sort((a, b) => (BigInt(a.timetoken) < BigInt(b.timetoken) ? -1 : 1));
      }
      this.cursor = laterTimetoken(this.cursor, entry.timetoken);
      added = true;
    }
    return added;
  }

  private deliver(transcript: SessionTranscript): void {
    this.current = transcript;
    try {
      this.onUpdate(this.current);
    } catch (err) {
      logger('warn', 'onUpdate threw', { sessionId: this.grant.sessionId, error: String(err) });
    }
  }

  private isEnded(): boolean {
    return TERMINAL_SESSION_STATES.has(this.current.state);
  }

  private subscribe(grant: SessionReadGrant, client: PubNub): void {
    this.grant = grant;
    this.client = client;
    this.listener = {
      message: (event) => {
        if (this.stopped || this.client !== client || event.channel !== grant.sessionChannel) return;
        this.deniedMs = 0;
        this.receive([{ timetoken: String(event.timetoken), uuid: event.publisher, message: event.message }]);
      },
      status: (status) => {
        if (this.stopped || this.client !== client) return;
        const category = mapTransportCategory(status);
        // Subscribe catch-up holds only PubNub's last 100 messages, so every connect also reads History.
        if (category === 'connected' || category === 'reconnected') this.catchUp(client);
        // A reader's token is not revoked at the end, so a denial is its TTL: mint a fresh one.
        if (category === 'access_denied') {
          this.renewAt(this.deniedMs);
          this.deniedMs = Math.min(Math.max(this.deniedMs * 2, TOKEN_RETRY_MIN_MS), TOKEN_RETRY_MAX_MS);
        }
      },
    };
    client.addListener(this.listener);
    client.subscribe({ channels: [grant.sessionChannel], ...(this.cursor ? { timetoken: this.cursor } : {}) });
    this.renewAt(grant.ttlMinutes * 60_000 * TOKEN_REFRESH_AT);
  }

  private receive(entries: readonly HistoryEntry[]): void {
    if (!this.add(entries)) return;
    const transcript = buildTranscript(this.grant, this.entries);
    // The end is delivered once, by finish().
    if (TERMINAL_SESSION_STATES.has(transcript.state)) void this.finish();
    else this.deliver(transcript);
  }

  private catchUp(client: PubNub): void {
    this.gapFrom ??= this.cursor;
    const from = this.gapFrom;
    const seq = ++this.catchUpSeq;
    clearTimeout(this.catchUpTimer);
    fetchSessionHistory(client, this.grant.sessionChannel, from, () => this.stopped)
      .then((entries) => {
        if (this.stopped || this.client !== client) return;
        if (seq === this.catchUpSeq) {
          this.gapFrom = undefined;
          this.catchUpRetryMs = TOKEN_RETRY_MIN_MS;
        }
        this.receive(entries);
      })
      .catch((err: unknown) => {
        if (this.stopped || this.client !== client || seq !== this.catchUpSeq) return;
        logger('warn', 'transcript catch-up failed; retrying', { error: String(err) });
        this.catchUpTimer = setTimeout(() => {
          if (!this.stopped && this.client === client) this.catchUp(client);
        }, this.catchUpRetryMs);
        this.catchUpRetryMs = Math.min(this.catchUpRetryMs * 2, TOKEN_RETRY_MAX_MS);
      });
  }

  private renewAt(delayMs: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.renew(), Math.max(delayMs, this.notBefore - Date.now(), 0));
  }

  /** A fresh grant binds a fresh reader id, so a renewal moves to a new client from the cursor. */
  private async renew(): Promise<void> {
    if (this.stopped || this.ending || this.renewing) return;
    this.renewing = true;
    try {
      const grant = await this.deps.mint(this.aborter.signal);
      if (this.stopped || this.ending) return;
      this.notBefore = 0;
      if (grant.endedAt) return await this.finish(grant);
      this.retryMs = TOKEN_RETRY_MIN_MS;
      this.release();
      this.subscribe(grant, this.deps.reader(grant));
    } catch (err) {
      if (this.stopped) return;
      if (isRefusal(err)) return this.fail(err);
      logger('warn', 'session read token renewal failed; retrying', { error: String(err) });
      const limited = isRateLimited(err) ? rateLimitBackoffMs(0, retryAfterOf(err)) : 0;
      this.notBefore = Date.now() + limited;
      this.renewAt(Math.max(this.retryMs, limited));
      this.retryMs = Math.min(this.retryMs * 2, TOKEN_RETRY_MAX_MS);
    } finally {
      this.renewing = false;
    }
  }

  /** A live cursor can pass messages its subscriber missed, so the end rereads all History before its one delivery. */
  private async finish(minted?: SessionReadGrant): Promise<void> {
    if (this.ending || this.stopped) return;
    this.ending = true;
    clearTimeout(this.timer);
    this.release();
    let grant = minted ?? this.grant;
    let reader: PubNub | undefined;
    try {
      // Under a rate-limit hold the current grant rereads; if its token has lapsed, the failed read delivers what is held.
      if (!minted && Date.now() >= this.notBefore) grant = await this.deps.mint(this.aborter.signal);
      if (this.stopped) return;
      reader = this.deps.reader(grant);
      this.add(await fetchSessionHistory(reader, grant.sessionChannel, undefined, () => this.stopped));
    } catch (err) {
      if (this.stopped) return;
      logger('warn', 'final transcript read failed; delivering what was read', { error: String(err) });
    } finally {
      reader?.destroy();
    }
    if (this.stopped) return;
    this.grant = grant;
    this.deliver(buildTranscript(grant, this.entries));
    this.stop();
  }

  private fail(err: unknown): void {
    const error = err instanceof Error ? err : new Error(String(err));
    this.stop();
    try {
      this.options.onError?.(error);
    } catch (thrown) {
      logger('warn', 'onError threw', { error: String(thrown) });
    }
  }
}
