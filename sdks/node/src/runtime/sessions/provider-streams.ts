import { StreamClient } from '../../stream/stream-client.js';
import type { StreamAffinity } from '../../stream/descriptor.js';
import type { StreamFormat } from '../../stream/types.js';
import { MAX_STREAM_ID_BYTES, validateStreamId } from '../../stream/validate.js';
import { createLogger } from '../logger.js';
import type { JsonValue } from '../pubnub-types.js';
import type { SessionStream, SessionStreamOptions } from './provider-types.js';
import { SessionError, sessionErrorFromResponse } from './session-errors.js';

const logger = createLogger('SessionStreams');

/** As a task's `createStream()`: the consumer subscribes on `stream_started` meanwhile. */
const SUBSCRIBE_GRACE_MS = 1_000;
const PARAMS_HASH_LENGTH = 16;
const PRODUCER_SUFFIX_LENGTH = 8;

export type StreamParams = Record<string, string | number | boolean>;

/** The answer of `POST /api/v1/provider/sessions/{sessionId}/streams`. */
export interface StreamGrant {
  streamId: string;
  channel: string;
  token: string;
  ttlMinutes: number;
  direction: string;
  format: StreamFormat;
  affinity: StreamAffinity;
}

export interface StreamSetupApi {
  setUp(
    sessionId: string,
    body: {
      instanceId: string;
      exchangeId: string;
      streamId: string;
      declaredStream: string;
      metadata?: Record<string, JsonValue>;
    },
    signal?: AbortSignal,
  ): Promise<StreamGrant>;
  end(sessionId: string, streamId: string, instanceId: string): Promise<void>;
}

const REQUEST_TIMEOUT_MS = 10_000;
/**
 * The end call revokes the consumer's token too, so it waits out the consumer's first token fetch
 * and drain; the session's end revokes the tokens anyway if it comes first.
 */
export const END_CALL_DELAY_MS = 30_000;

interface AuthenticatedFetch {
  authenticatedFetch(url: string, init?: RequestInit): Promise<Response>;
}

/** A refusal keeps the backend's code, as documented, inside the `SessionError` hierarchy. */
function refusalOf(status: number, code: unknown, message: unknown): SessionError {
  const typed = sessionErrorFromResponse(code, message);
  if (typed) return typed;
  const name = typeof code === 'string' && code ? code : 'stream_setup_failed';
  return new SessionError(name, `stream setup refused: ${status} ${name}`);
}

async function postJson(
  auth: AuthenticatedFetch,
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
  // The signal reaches fetch only; an auth refresh before it ignores it, so the whole call races it.
  const aborted = new Promise<never>((_, reject) => {
    if (bounded.aborted) reject(bounded.reason);
    bounded.addEventListener('abort', () => reject(bounded.reason), { once: true });
  });
  aborted.catch(() => {});
  const response = await Promise.race([
    auth.authenticatedFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: bounded,
    }),
    aborted,
  ]);
  const parsed = (await response.json().catch(() => ({}))) as { code?: unknown; error?: unknown };
  if (!response.ok) throw refusalOf(response.status, parsed.code, parsed.error);
  return parsed;
}

export function httpStreamSetupApi(auth: AuthenticatedFetch, baseUrl: string): StreamSetupApi {
  const streams = (sessionId: string) =>
    `${baseUrl}/api/v1/provider/sessions/${encodeURIComponent(sessionId)}/streams`;
  return {
    setUp: async (sessionId, body, signal) =>
      (await postJson(auth, streams(sessionId), body, signal)) as StreamGrant,
    end: async (sessionId, streamId, instanceId) => {
      await postJson(auth, `${streams(sessionId)}/${encodeURIComponent(streamId)}/end`, { instanceId });
    },
  };
}

type CardStream = { direction?: string; format?: string; affinity?: string };

export interface ProviderStreamsOptions {
  api: StreamSetupApi;
  instanceId: string;
  agentName: string;
  cardStreams: Record<string, CardStream> | undefined;
  /** The keyset the instance is on now, which an environment switch may change. */
  keys(): { publishKey: string; subscribeKey: string };
  subscribeGraceMs?: number;
  endCallDelayMs?: number;
}

export interface StreamHolderSession {
  readonly sessionId: string;
  /** True once the session has ended; a setup answered after that is undone. */
  readonly ended: boolean;
  send(type: 'stream_ended' | 'stream_failed', fields: Record<string, JsonValue>): Promise<boolean>;
}

function canonicalParams(params: StreamParams): string {
  return JSON.stringify(Object.keys(params).sort().map((key) => [key, params[key]]));
}

/**
 * The base of a shared stream's id: one per instance, session, declared key and params. Exchanges
 * of one session asking for `quotes` with the same symbols share it; other symbols, another
 * session or another instance never do.
 */
export async function sharedStreamBase(
  declaredStream: string,
  params: StreamParams | undefined,
  instanceId: string,
  sessionId: string,
): Promise<string> {
  const base = `${declaredStream}-${await paramsHash([instanceId, sessionId], params ?? {})}`;
  try {
    validateStreamId(`${base}-${producerSuffix()}`);
  } catch {
    throw new Error(
      `declared stream "${declaredStream}" cannot name a shared stream: with its hash the ` +
        `stream id must be at most ${MAX_STREAM_ID_BYTES} letters, digits, "-" or "_"`,
    );
  }
  return base;
}

/**
 * A shared stream reopened in its session after its producer ended gets a new channel: reusing
 * the old one would replay its cached messages under the sequence numbers the new one restarts.
 */
function producerSuffix(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, PRODUCER_SUFFIX_LENGTH);
}

/** SHA-256 over the scope ids and the canonical params, base64url, cut to 16 characters (96 bits). */
async function paramsHash(scope: string[], params: StreamParams): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([...scope, canonicalParams(params)])),
  );
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .slice(0, PARAMS_HASH_LENGTH);
}

function resolveDeclared(
  cardStreams: Record<string, CardStream> | undefined,
  declaredStream: string | undefined,
): { key: string; affinity: StreamAffinity } {
  const keys = Object.keys(cardStreams ?? {});
  const key = declaredStream ?? (keys.length === 1 ? keys[0] : undefined);
  if (key === undefined || !cardStreams || !Object.prototype.hasOwnProperty.call(cardStreams, key)) {
    throw new Error(
      declaredStream === undefined
        ? `createStream needs declaredStream; the card declares: ${keys.join(', ') || 'none'}`
        : `declared stream "${declaredStream}" is not on the card`,
    );
  }
  return { key, affinity: cardStreams[key].affinity === 'shared' ? 'shared' : 'dedicated' };
}

/** A hold's `failuresBefore` once a flush of its writes failed: it lost output whatever the client counted. */
const FLUSH_FAILED = -1;

function removeJoin(entry: StreamEntry, exchangeId: string): void {
  entry.joining.splice(entry.joining.indexOf(exchangeId), 1);
}

interface Hold {
  exchangeId: string;
  /** The client's publish failures when the hold began; only later ones are this hold's. */
  failuresBefore: number;
}

/**
 * One stream client of one session, held by every exchange of that session that opened it. Its
 * token is the first setup's: every setup's token is bound to the same session and instance.
 */
class StreamEntry {
  readonly holds = new Set<Hold>();
  /** The exchange of each join whose setup call is in flight; the client outlives its last hold until they settle. */
  readonly joining: string[] = [];
  /** An exchange's end its in-flight join now announces, as the earliest `failuresBefore` of its ended holds. */
  readonly owedEnds = new Map<string, number>();
  /** Per exchange, its holds whose end is still flushing; the last to settle announces for them all. */
  readonly closing = new Map<string, { count: number; failuresBefore: number }>();
  ended = false;
  lost = false;

  constructor(
    readonly session: StreamHolderSession,
    readonly streamId: string,
    readonly client: StreamClient,
    readonly base: string | undefined,
  ) {}
}

/**
 * The instance's session streams. A shared stream is shared within its session only; shared
 * streams across sessions or instances are not served in this release.
 */
export class ProviderStreams {
  /** The live shared stream of each `{sessionId}/{base}`. */
  private readonly shared = new Map<string, StreamEntry>();
  private readonly entries = new Set<StreamEntry>();

  constructor(private readonly options: ProviderStreamsOptions) {}

  async open(
    session: StreamHolderSession,
    exchangeId: string,
    streamOptions: SessionStreamOptions = {},
    signal?: AbortSignal,
  ): Promise<SessionStream> {
    const { instanceId } = this.options;
    const { sessionId } = session;
    const { key, affinity } = resolveDeclared(this.options.cardStreams, streamOptions.declaredStream);
    const base =
      affinity === 'shared'
        ? await sharedStreamBase(key, streamOptions.params, instanceId, sessionId)
        : undefined;
    const live = base === undefined ? undefined : this.shared.get(`${sessionId}/${base}`);
    const streamId =
      live?.streamId ?? (base === undefined ? crypto.randomUUID() : `${base}-${producerSuffix()}`);
    if (live) live.joining.push(exchangeId);
    let grant: StreamGrant;
    try {
      grant = await this.options.api.setUp(
        sessionId,
        {
          instanceId,
          exchangeId,
          streamId,
          declaredStream: key,
          ...(streamOptions.metadata ? { metadata: streamOptions.metadata } : {}),
        },
        signal,
      );
    } catch (err) {
      if (live) await this.leaveJoin(live, exchangeId);
      // An abort or deadline may land after the backend granted and announced the stream.
      else this.endCall(session, streamId);
      if (err instanceof SessionError) throw err;
      throw new SessionError('stream_setup_failed', `stream setup did not complete: ${String(err)}`);
    }
    if (session.ended) {
      if (live) await this.leaveJoin(live, exchangeId);
      else this.endCall(session, streamId, 0);
      throw new SessionError('session_ended', `session ${sessionId} ended during stream setup`);
    }
    if (live?.ended) {
      // The producer was lost while this exchange joined; the caller may open the stream again.
      removeJoin(live, exchangeId);
      live.owedEnds.delete(exchangeId);
      await session.send('stream_failed', { exchangeId, streamId, reason: 'producer_lost' });
      this.endCall(session, streamId);
      throw new SessionError('stream_failed', `stream ${streamId} lost its producer during setup`);
    }
    const entry = live ?? this.createEntry(session, grant, base);
    if (live) removeJoin(live, exchangeId);
    const owed = entry.owedEnds.get(exchangeId) ?? Number.POSITIVE_INFINITY;
    entry.owedEnds.delete(exchangeId);
    const hold: Hold = { exchangeId, failuresBefore: Math.min(entry.client.publishFailures, owed) };
    entry.holds.add(hold);
    if (!live) {
      const graceMs = this.options.subscribeGraceMs ?? SUBSCRIBE_GRACE_MS;
      if (graceMs > 0) await new Promise((resolve) => setTimeout(resolve, graceMs));
    }
    return {
      streamId,
      channel: grant.channel,
      format: grant.format,
      write: (data) => {
        if (!entry.holds.has(hold)) throw new Error(`stream ${streamId} has ended`);
        entry.client.write(data);
      },
      end: () => this.endHold(entry, hold),
    };
  }

  /** Ends every stream the session holds, without a `stream_ended`: the session's end covers them. */
  async releaseSession(sessionId: string): Promise<void> {
    const ending = [...this.entries].filter((entry) => entry.session.sessionId === sessionId);
    await Promise.all(ending.map((entry) => this.finish(entry)));
  }

  /** The producer lost its stream: each exchange holding it learns it failed. */
  async lose(entry: StreamEntry): Promise<void> {
    const holds = [...entry.holds];
    entry.holds.clear();
    entry.lost = true;
    await this.finish(entry, false);
    for (const hold of holds) {
      await entry.session.send('stream_failed', {
        exchangeId: hold.exchangeId,
        streamId: entry.streamId,
        reason: 'producer_lost',
      });
    }
    this.endCall(entry.session, entry.streamId);
  }

  private createEntry(
    session: StreamHolderSession,
    grant: StreamGrant,
    base: string | undefined,
  ): StreamEntry {
    const client = new StreamClient({
      ...this.options.keys(),
      token: grant.token,
      agentName: this.options.agentName,
      streamId: grant.streamId,
      channel: grant.channel,
      format: grant.format,
      direction: 'outbound',
      affinity: grant.affinity,
      userId: this.options.instanceId,
    });
    const entry = new StreamEntry(session, grant.streamId, client, base);
    client.onError((err) => {
      if (err.fatal) void this.lose(entry);
    });
    this.entries.add(entry);
    if (base !== undefined) this.shared.set(`${session.sessionId}/${base}`, entry);
    return entry;
  }

  private async endHold(entry: StreamEntry, hold: Hold): Promise<void> {
    if (!entry.holds.delete(hold)) return;
    const { exchangeId } = hold;
    const closing = entry.closing.get(exchangeId) ?? { count: 0, failuresBefore: hold.failuresBefore };
    closing.count++;
    closing.failuresBefore = Math.min(closing.failuresBefore, hold.failuresBefore);
    entry.closing.set(exchangeId, closing);
    try {
      await entry.client.flush();
    } catch (err) {
      closing.failuresBefore = FLUSH_FAILED;
      logger('warn', 'stream flush failed; the stream is announced as lost', {
        sessionId: entry.session.sessionId,
        error: String(err),
      });
    }
    if (--closing.count > 0) return;
    entry.closing.delete(exchangeId);
    // Checked after the flush: the exchange may have acquired the stream again meanwhile.
    if (this.handOver(entry, exchangeId, closing.failuresBefore)) return;
    await this.announceEnd(entry, exchangeId, closing.failuresBefore);
  }

  /**
   * The consumer keys a stream by exchange, so the exchange's last hold or join announces its
   * end; the one left carries any loss of the ended hold.
   */
  private handOver(entry: StreamEntry, exchangeId: string, failuresBefore: number): boolean {
    if (this.handToSibling(entry, exchangeId, failuresBefore)) return true;
    if (!entry.joining.includes(exchangeId)) return false;
    entry.owedEnds.set(exchangeId, Math.min(entry.owedEnds.get(exchangeId) ?? failuresBefore, failuresBefore));
    return true;
  }

  private handToSibling(entry: StreamEntry, exchangeId: string, failuresBefore: number): boolean {
    const sibling = [...entry.holds].find((h) => h.exchangeId === exchangeId);
    if (!sibling) return false;
    sibling.failuresBefore = Math.min(sibling.failuresBefore, failuresBefore);
    return true;
  }

  private async announceEnd(entry: StreamEntry, exchangeId: string, failuresBefore: number): Promise<void> {
    const failed = entry.lost || entry.client.publishFailures > failuresBefore;
    // A clean end marker would complete the consumer's read before it learns of the loss.
    if (entry.holds.size === 0 && entry.joining.length === 0) await this.finish(entry, !failed);
    await entry.session.send(failed ? 'stream_failed' : 'stream_ended', {
      exchangeId,
      streamId: entry.streamId,
      ...(failed ? { reason: 'producer_lost' } : {}),
    });
    if (entry.ended) this.endCall(entry.session, entry.streamId);
  }

  /** A join whose setup failed: it announces the end it owes, and the client ends if nothing else holds it. */
  private async leaveJoin(entry: StreamEntry, exchangeId: string): Promise<void> {
    removeJoin(entry, exchangeId);
    const owed = entry.owedEnds.get(exchangeId);
    if (owed !== undefined) {
      entry.owedEnds.delete(exchangeId);
      if (!this.handOver(entry, exchangeId, owed)) await this.announceEnd(entry, exchangeId, owed);
      return;
    }
    if (entry.holds.size === 0 && entry.joining.length === 0 && !entry.ended) {
      await this.finish(entry);
      this.endCall(entry.session, entry.streamId);
    }
  }

  private async finish(entry: StreamEntry, endMarker = true): Promise<void> {
    if (entry.ended) return;
    entry.ended = true;
    this.entries.delete(entry);
    const key = `${entry.session.sessionId}/${entry.base}`;
    if (entry.base !== undefined && this.shared.get(key) === entry) this.shared.delete(key);
    await entry.client._end(endMarker);
  }

  /**
   * Revokes the stream's tokens once its consumer has fetched and drained. A reopen after its
   * producer ended gets a new stream id, so nothing can still need these tokens.
   */
  private endCall(session: StreamHolderSession, streamId: string, delayMs = this.endCallDelay()): void {
    const call = () => {
      this.options.api.end(session.sessionId, streamId, this.options.instanceId).catch((err: unknown) => {
        logger('warn', 'stream end call failed; the session end revokes its tokens', {
          sessionId: session.sessionId,
          error: String(err),
        });
      });
    };
    if (delayMs <= 0) return call();
    setTimeout(call, delayMs).unref?.();
  }

  private endCallDelay(): number {
    return this.options.endCallDelayMs ?? END_CALL_DELAY_MS;
  }
}
