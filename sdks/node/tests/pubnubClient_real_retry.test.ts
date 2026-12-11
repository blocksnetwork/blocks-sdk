/**
 * The silent-park retry policy against the *real* PubNub module (no module-level mock).
 *
 * Boot: makeConfiguration() calls validate() on the policy, and the built-in
 * one throws when maximumRetry > 6, so the default subscribeRetryUnbounded:true
 * must still construct.
 *
 * Scope: the long budget covers subscribe and Presence. Publish and History
 * fail to their caller, which decides whether to retry.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import type PubNub from 'pubnub';
import { createPubNubClient } from '../src/runtime/pubnub-client.js';

const unavailable = () =>
  new Response(JSON.stringify({ status: 503, error: true, message: 'Service Unavailable' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  });

const hangUntilAborted = (init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
  });

const stubTransport = (respond: (path: string, init?: RequestInit) => Promise<Response>) => {
  const paths: string[] = [];
  vi.stubGlobal('fetch', (request: Request, init?: RequestInit) => {
    const { pathname } = new URL(request.url);
    paths.push(pathname);
    return respond(pathname, init);
  });
  return paths;
};

const newClient = () =>
  createPubNubClient({
    publishKey: 'pub-test',
    subscribeKey: 'sub-test',
    userId: 'real-retry-test',
    presenceTimeout: 20,
  });

let client: PubNub | undefined;

afterEach(() => {
  client?.destroy();
  client = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('createPubNubClient with real pubnub module', () => {
  it('boots without throwing when subscribeRetryUnbounded is on (default)', () => {
    expect(() => {
      const pn = createPubNubClient({
        publishKey: 'pub-test',
        subscribeKey: 'sub-test',
        userId: 'real-retry-test',
      });
      // Cleanly tear down so we don't leak the heartbeat loop.
      pn.destroy();
    }).not.toThrow();
  });

  it.each([
    ['History read', (pn: PubNub) => pn.fetchMessages({ channels: ['session.s1'], count: 25 })],
    ['publish', (pn: PubNub) => pn.publish({ channel: 'session.s1', message: { type: 'outcome' } })],
  ])('returns a failed %s to its caller without retrying it', async (_name, call) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const paths = stubTransport(async () => unavailable());
    client = newClient();

    const settled = call(client).then(
      () => 'resolved',
      () => 'rejected',
    );
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(Promise.race([settled, Promise.resolve('still retrying')])).resolves.toBe('rejected');
    expect(paths).toHaveLength(1);
  });

  const subscribe = (pn: PubNub) => pn.subscribe({ channels: ['agent.a1.control'] });
  const writeState = (pn: PubNub) => {
    pn.setState({ channels: ['agent.a1.control'], state: { draining: true } }).catch(() => {});
  };

  it.each([
    ['subscribe', (path: string) => path.startsWith('/v2/subscribe'), subscribe],
    ['presence heartbeat', (path: string) => path.endsWith('/heartbeat'), subscribe],
    ['presence state write', (path: string) => path.endsWith('/data'), writeState],
  ])('keeps retrying a failed %s', async (_name, isUnderTest, act) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const paths = stubTransport(async (path, init) =>
      isUnderTest(path) ? unavailable() : hangUntilAborted(init),
    );
    client = newClient();

    act(client);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(paths.filter(isUnderTest).length).toBeGreaterThan(1);
  });
});
