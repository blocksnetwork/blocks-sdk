import type { ArtifactRef } from '../artifacts.js';
import { READER_ACCEPTS, type ReaderParty } from './counterpart.js';
import { isCounterpartSeq } from './seq-window.js';
import { authRequiredDetailsOfOutcome } from './session-errors.js';
import type { HistoryEntry } from './session-history.js';
import type { ExchangeOutcome, SessionState } from './session.js';
import { BACKEND_NOTICE_SEQ, type SessionMessageType, TERMINAL_SESSION_STATES } from './types.js';

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface TranscriptTurn {
  exchangeId: string;
  /** The creator's input, as sent. */
  requestParts: unknown[];
  /** Every `exchange_progress` message, in order. */
  progress: string[];
  artifacts: ArtifactRef[];
  /** Absent while the exchange is unsettled. One the end left unsettled reads failed when the session failed, else canceled. */
  outcome?: ExchangeOutcome;
  cancelRequested: boolean;
}

/** @experimental Part of the sessions preview; see {@link Session}. */
export interface SessionTranscript {
  sessionId: string;
  agentName: string;
  state: SessionState;
  reason?: string;
  createdAt: string;
  endedAt?: string;
  turns: TranscriptTurn[];
}

/** What `POST /api/v1/sessions/{sessionId}/read-token` answers */
export interface SessionReadGrant {
  sessionId: string;
  agentName: string;
  sessionChannel: string;
  pamToken: string;
  ttlMinutes: number;
  readerTransportUuid: string;
  consumerTransportUuid: string;
  providerTransportUuid: string;
  backendTransportUuid: string;
  state: SessionState;
  reason: string | null;
  createdAt: string;
  endedAt: string | null;
}

const OUTCOME_STATES: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled']);

type Body = Record<string, unknown> & { type: string };

function partyOf(grant: SessionReadGrant, publisher: string | undefined): ReaderParty | undefined {
  if (publisher === grant.consumerTransportUuid) return 'creator';
  if (publisher === grant.providerTransportUuid) return 'instance';
  if (publisher === grant.backendTransportUuid) return 'backend';
  return undefined;
}

/** The trust check and dedup: the message if its publisher may send its type on this session, once. */
function trusted(
  grant: SessionReadGrant,
  entry: HistoryEntry,
  seen: Set<string>,
): Body | undefined {
  const { message } = entry;
  if (typeof message !== 'object' || message === null) return undefined;
  const body = message as Record<string, unknown>;
  if (typeof body.type !== 'string' || body.sessionId !== grant.sessionId) return undefined;
  const party = partyOf(grant, entry.uuid);
  if (!party || !READER_ACCEPTS[party].has(body.type as SessionMessageType)) return undefined;
  // As the receiver classifies it: the backend's `session_end` carries no `seq`, or the notice `seq` 0.
  if (party === 'backend') {
    if (body.seq !== undefined && body.seq !== BACKEND_NOTICE_SEQ) return undefined;
  } else {
    if (!isCounterpartSeq(body.seq)) return undefined;
    const key = `${party}:${body.seq}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
  }
  return body as Body;
}

function detailsOf(body: Body): { details?: ExchangeOutcome['details'] } {
  const details = authRequiredDetailsOfOutcome(body);
  return details ? { details } : {};
}

function outcomeOf(exchangeId: string, body: Body, artifacts: ArtifactRef[]): ExchangeOutcome | undefined {
  if (typeof body.state !== 'string' || !OUTCOME_STATES.has(body.state)) return undefined;
  return {
    exchangeId,
    state: body.state as ExchangeOutcome['state'],
    ...(typeof body.error === 'string' ? { error: body.error } : {}),
    ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
    ...detailsOf(body),
    artifacts,
  };
}

interface Fold {
  turns: Map<string, TranscriptTurn>;
  state: SessionState;
  reason?: string;
}

/** The turn an exchange message names, while it is still unsettled. */
function pendingTurn(fold: Fold, id: unknown): TranscriptTurn | undefined {
  const turn = typeof id === 'string' ? fold.turns.get(id) : undefined;
  return turn && !turn.outcome ? turn : undefined;
}

const FOLDS: Partial<Record<SessionMessageType, (fold: Fold, body: Body) => void>> = {
  exchange: (fold, body) => {
    if (typeof body.exchangeId !== 'string' || fold.turns.has(body.exchangeId)) return;
    fold.turns.set(body.exchangeId, {
      exchangeId: body.exchangeId,
      requestParts: Array.isArray(body.requestParts) ? body.requestParts : [],
      progress: [],
      artifacts: [],
      cancelRequested: false,
    });
  },
  exchange_cancel: (fold, body) => {
    const turn = pendingTurn(fold, body.exchangeId);
    if (turn) turn.cancelRequested = true;
  },
  exchange_progress: (fold, body) => {
    const turn = pendingTurn(fold, body.exchangeId);
    if (turn && typeof body.message === 'string') turn.progress.push(body.message);
  },
  exchange_artifact: (fold, body) => {
    const turn = pendingTurn(fold, body.exchangeId);
    if (turn && body.artifactRef) turn.artifacts.push(body.artifactRef as ArtifactRef);
  },
  exchange_outcome: (fold, body) => {
    const turn = pendingTurn(fold, body.exchangeId);
    if (turn) turn.outcome = outcomeOf(turn.exchangeId, body, turn.artifacts);
  },
  session_ready: (fold) => {
    if (fold.state === 'open') fold.state = 'ready';
  },
  // The creator asked to close; the instance's `session_end` still decides how it ended.
  session_close: (fold) => {
    if (fold.state === 'open' || fold.state === 'ready') fold.state = 'closing';
  },
  session_end: (fold, body) => {
    const state = body.state as SessionState;
    if (TERMINAL_SESSION_STATES.has(fold.state) || !TERMINAL_SESSION_STATES.has(state)) return;
    fold.state = state;
    fold.reason = typeof body.reason === 'string' ? body.reason : undefined;
  },
};

/** As the consumer's receiver settles them: failed with the session's reason, otherwise canceled. */
function settledByEnd(turn: TranscriptTurn, state: SessionState, reason?: string): ExchangeOutcome {
  return state === 'failed'
    ? { exchangeId: turn.exchangeId, state: 'failed', ...(reason ? { error: reason } : {}), artifacts: turn.artifacts }
    : { exchangeId: turn.exchangeId, state: 'canceled', artifacts: turn.artifacts };
}

/** History, oldest first, folded into turns; the row's end, once recorded, wins over History's. */
export function buildTranscript(
  grant: SessionReadGrant,
  history: readonly HistoryEntry[],
): SessionTranscript {
  const seen = new Set<string>();
  const fold: Fold = { turns: new Map(), state: 'open' };
  for (const entry of history) {
    const body = trusted(grant, entry, seen);
    if (!body) continue;
    // After the first end only the creator's late input is kept, and the end settles it as it settles
    // every unsettled turn: nothing else changes a turn the receiver would already have settled.
    if (TERMINAL_SESSION_STATES.has(fold.state) && body.type !== 'exchange') continue;
    FOLDS[body.type as SessionMessageType]?.(fold, body);
  }
  const state = grant.endedAt ? grant.state : fold.state;
  const reason = grant.endedAt ? (grant.reason ?? undefined) : fold.reason;
  const ended = TERMINAL_SESSION_STATES.has(state);
  return {
    sessionId: grant.sessionId,
    agentName: grant.agentName,
    state,
    ...(reason ? { reason } : {}),
    createdAt: grant.createdAt,
    ...(grant.endedAt ? { endedAt: grant.endedAt } : {}),
    turns: [...fold.turns.values()].map((turn) =>
      ended && !turn.outcome ? { ...turn, outcome: settledByEnd(turn, state, reason) } : turn,
    ),
  };
}
