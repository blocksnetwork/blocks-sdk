// A subscribe without `heartbeat` registers the uuid at Presence's 300 s default, so a hung agent
// stays listed for minutes although its heartbeats say 20 s. Real pubnub module; only the wire is fake.
import { afterEach, describe, expect, it } from 'vitest';
import type PubNub from 'pubnub';
import { createPubNubClient } from '../src/runtime/pubnub-client.js';

interface SentRequest {
  path: string;
  queryParameters?: Record<string, string | number | undefined>;
}

const HANDSHAKE_TIMETOKEN = '17000000000000000';

const json = (body: unknown) => new TextEncoder().encode(JSON.stringify(body)).buffer;

const recordRequests = (pn: PubNub): SentRequest[] => {
  const sent: SentRequest[] = [];
  const transport = (pn as unknown as { nodeTransport: { makeSendable: unknown } }).nodeTransport;
  transport.makeSendable = (req: SentRequest) => {
    sent.push(req);
    const isSubscribe = req.path.startsWith('/v2/subscribe/');
    if (isSubscribe && req.queryParameters?.tt !== undefined) {
      let reject: (reason: unknown) => void = () => {};
      const pending = new Promise((_, r) => {
        reject = r;
      });
      pending.catch(() => {});
      return [pending, { abort: () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })) }];
    }
    const body = isSubscribe
      ? { t: { t: HANDSHAKE_TIMETOKEN, r: 1 }, m: [] }
      : { status: 200, message: 'OK', service: 'Presence' };
    return [Promise.resolve({ status: 200, url: req.path, headers: {}, body: json(body) }), undefined];
  };
  return sent;
};

const waitFor = async (predicate: () => boolean) => {
  for (let i = 0; i < 200 && !predicate(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe('control client subscribe requests', () => {
  let pn: PubNub | undefined;

  afterEach(() => {
    pn?.destroy();
    pn = undefined;
  });

  it('carry the presence timeout on the handshake and the long-poll, like its heartbeats', async () => {
    pn = createPubNubClient({
      publishKey: 'pub-test',
      subscribeKey: 'sub-test',
      userId: 'AG-echo-heartbeat',
      presenceTimeout: 20,
    });
    const sent = recordRequests(pn);

    pn.subscribe({ channels: ['agent.a.control'], withPresence: false });
    const subscribes = () => sent.filter((req) => req.path.startsWith('/v2/subscribe/'));
    await waitFor(() => subscribes().length >= 2);

    const [handshake, longPoll] = subscribes();
    expect(handshake?.queryParameters?.tt).toBeUndefined();
    expect(handshake?.queryParameters?.heartbeat).toBe(20);
    expect(longPoll?.queryParameters?.tt).toBe(HANDSHAKE_TIMETOKEN);
    expect(longPoll?.queryParameters?.heartbeat).toBe(20);

    const heartbeat = sent.find((req) => req.path.includes('/heartbeat'));
    expect(heartbeat?.queryParameters?.heartbeat).toBe('20');
  });
});
