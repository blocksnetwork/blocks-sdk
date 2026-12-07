import { isCounterpartSeq } from './seq-window.js';
import {
  BACKEND_NOTICE_SEQ,
  type SessionMessage,
  type SessionMessageType,
  type SessionParties,
  type SessionRole,
} from './types.js';

type Accepted = '*' | ReadonlySet<SessionMessageType>;

interface AcceptRule {
  counterpart: Accepted;
  backend: Accepted;
}

// The managed (Connector) wire's rules, which the shared fixtures also hold.
const ACCEPTS: Record<SessionRole, AcceptRule> = {
  consumer: {
    counterpart: '*',
    backend: new Set(['session_closed', 'session_failed', 'session_end']),
  },
  provider: {
    counterpart: new Set(['session_open', 'exchange', 'exchange_cancel', 'session_close']),
    backend: new Set(['session_closed', 'session_failed', 'session_end']),
  },
};

const NEW_WIRE_ACCEPTS: Record<SessionRole, AcceptRule> = {
  consumer: {
    counterpart: new Set([
      'session_ready',
      'exchange_progress',
      'exchange_artifact',
      'exchange_outcome',
      'stream_ended',
      'stream_failed',
      'session_end',
    ]),
    // The backend announces a stream when it issues its credential.
    backend: new Set(['session_end', 'stream_started', 'stream_failed']),
  },
  provider: {
    counterpart: new Set(['exchange', 'exchange_cancel', 'session_close']),
    backend: new Set(['session_end']),
  },
};

export type ReaderParty = 'creator' | 'instance' | 'backend';

/**
 * What a reader of a session's History keeps from each party (`BlocksClient.readTranscript`): the
 * provider's accept set from the creator, the consumer's from the instance. The canonical copy:
 * the dashboard's session page mirrors it, and a parity test there holds the two equal.
 */
export const READER_ACCEPTS: Record<ReaderParty, ReadonlySet<SessionMessageType>> = {
  creator: new Set(['exchange', 'exchange_cancel', 'session_close']),
  instance: new Set([
    'session_ready',
    'exchange_progress',
    'exchange_artifact',
    'exchange_outcome',
    'stream_started',
    'session_end',
  ]),
  backend: new Set(['session_end']),
};

function allows(accepted: Accepted, type: string): boolean {
  return accepted === '*' || accepted.has(type as SessionMessageType);
}

/**
 * Whether `role` may act on a message of `type` published by `publisher`.
 * Runs before any dedup, callback or state transition; anything else is ignored.
 */
export function acceptsFromCounterpart(
  role: SessionRole,
  parties: SessionParties,
  publisher: string,
  type: string,
): boolean {
  const rule = (parties.newWire ? NEW_WIRE_ACCEPTS : ACCEPTS)[role];
  if (publisher === parties.counterpartUuid) return allows(rule.counterpart, type);
  if (publisher === parties.backendUuid) return allows(rule.backend, type);
  return false;
}

/**
 * How a receiver handles one inbound message: drop it, act on it now (backend
 * notices, which carry no sender sequence), or sequence it by `seq`.
 */
export type Inbound = { kind: 'drop' } | { kind: 'notice' } | { kind: 'sequenced'; seq: number };

export function classifyInbound(
  role: SessionRole,
  parties: SessionParties,
  publisher: string,
  message: unknown,
): Inbound {
  if (!isSessionMessage(message)) return { kind: 'drop' };
  if (!acceptsFromCounterpart(role, parties, publisher, message.type)) return { kind: 'drop' };
  if (message.sessionId !== parties.sessionId) return { kind: 'drop' };
  if (publisher === parties.backendUuid) {
    // The backend's `session_end` carries no `seq`.
    const unsequenced = message.type === 'session_end' && message.seq === undefined;
    return message.seq === BACKEND_NOTICE_SEQ || unsequenced ? { kind: 'notice' } : { kind: 'drop' };
  }
  return isCounterpartSeq(message.seq) ? { kind: 'sequenced', seq: message.seq } : { kind: 'drop' };
}

function isSessionMessage(message: unknown): message is SessionMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    typeof (message as { type?: unknown }).type === 'string'
  );
}
