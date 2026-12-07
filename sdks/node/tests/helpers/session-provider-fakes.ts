import { vi } from 'vitest';
import { CURRENT_PROTOCOL_VERSION } from '../../src/runtime/protocol-version.js';

export const INSTANCE_ID = 'AG-echo_agent-7f6c1f5e-6b1d-4c63-9f1e-3f8a2b1c0d9e';
export const CONSUMER_UUID = 'uuid-consumer';
export const BACKEND_UUID = 'uuid-backend';

export const sessionChannel = (sessionId: string) => `sess.${sessionId}`;

/** The backend's `session_new` on the instance channel. */
export function sessionNew(sessionId: string) {
  return {
    type: 'session_new',
    sessionId,
    channel: sessionChannel(sessionId),
    pamToken: `token-${sessionId}`,
    ttlMinutes: 43_200,
    creatorId: CONSUMER_UUID,
    backendId: BACKEND_UUID,
    agentName: 'echo_agent',
    orgId: 'org-1',
    ownerId: 'user-1',
    callerClaims: { sub: 'user-1' },
  };
}

export interface Published {
  channel: string;
  message: Record<string, unknown>;
  meta: Record<string, unknown>;
  storeInHistory: boolean;
}

/** `autoConnect: false` leaves the route subscribed but unconnected until `connect()`. */
export function fakeRouteClient(userId: string, { autoConnect = true } = {}) {
  const listeners: Array<{
    message?: (event: unknown) => void;
    status?: (event: unknown) => void;
  }> = [];
  const status = (category: string) => {
    for (const l of listeners) l.status?.({ category });
  };
  const connect = () => status('PNConnectedCategory');
  const published: Published[] = [];
  /** What PubNub History holds, per channel; `fetchMessages` serves it. */
  const history: Record<string, Array<{ uuid: string; message: unknown; timetoken: string }>> = {};
  const client = {
    userId,
    published,
    history,
    /** As PubNub pages it: newest first within `[end, start)`, at most `count`. */
    fetchMessages: vi.fn(
      async ({ channels, end, start, count = 100 }: { channels: string[]; end?: string; start?: string; count?: number }) => {
        const entries = (history[channels[0]] ?? []).filter(
          (m) =>
            (end === undefined || BigInt(m.timetoken) >= BigInt(end)) &&
            (start === undefined || BigInt(m.timetoken) < BigInt(start)),
        );
        return { channels: { [channels[0]]: entries.slice(-count) } };
      },
    ),
    addListener: vi.fn(
      (l: { message?: (event: unknown) => void; status?: (event: unknown) => void }) =>
        listeners.push(l),
    ),
    removeListener: vi.fn((l: unknown) => {
      const at = listeners.indexOf(l as (typeof listeners)[number]);
      if (at >= 0) listeners.splice(at, 1);
    }),
    subscribe: vi.fn(() => {
      if (autoConnect) queueMicrotask(connect);
    }),
    connect,
    status,
    reconnect: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    setToken: vi.fn(),
    destroy: vi.fn(),
    publish: vi.fn(async (params: Published) => {
      published.push(params);
      return { timetoken: '1' };
    }),
    deliver(channel: string, publisher: string, message: unknown, userMetadata?: unknown, timetoken?: string) {
      for (const l of listeners) l.message?.({ channel, publisher, message, userMetadata, timetoken });
    },
    ofType(type: string) {
      return published.map((p) => p.message).filter((m) => m.type === type);
    },
  };
  return client;
}

export type FakeRouteClient = ReturnType<typeof fakeRouteClient>;

export function fromConsumer(
  sessionId: string,
  seq: number,
  type: string,
  fields: Record<string, unknown> = {},
) {
  return { type, protocolVersion: CURRENT_PROTOCOL_VERSION, sessionId, seq, ts: 0, ...fields };
}

export const textParts = (text: string) => [{ text }];
