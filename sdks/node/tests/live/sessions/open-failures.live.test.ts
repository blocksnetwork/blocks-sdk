import PubNub from 'pubnub';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getBaseUrl,
  getStandardHeaders,
  getTestTimeout,
} from '../../helpers/live-test-config.js';
import {
  createConsumer,
  errorCode,
  liveGuard,
  openAnswers,
  recordBackendCalls,
  sessionsFlagOn,
  sleep,
  startTestProvider,
  type TestProvider,
  uniqueAgentName,
  waitForOffer,
} from './session-harness.js';
import { type BlocksClient, loadSessionSdk } from './session-sdk.js';

const OFFER_RETRY_MS = 500;
const OFFER_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 3_000;
// The session job runs once a minute and acts on a close once it is 10 s old.
const JOB_RECORDS_WITHIN_MS = 100_000;

interface RecordedSession {
  sessionId: string;
  state: string;
  reason: string | null;
  closeRequestedAt: string | null;
}

/** The backend's record of one session, from the creator's own session list. */
async function recordedSession(agentName: string, sessionId: string) {
  const url = new URL('/api/v1/sessions', getBaseUrl());
  url.searchParams.set('agentName', agentName);
  url.searchParams.set('limit', '100');
  const res = await fetch(url, { headers: getStandardHeaders() });
  if (!res.ok) throw new Error(`GET /api/v1/sessions answered ${res.status}`);
  const body = (await res.json()) as { sessions: RecordedSession[] };
  return body.sessions.find((s) => s.sessionId === sessionId);
}

/** Opens until the instance is offered, and returns the error the open fails with. */
async function openFailure(
  client: BlocksClient,
  agentName: string,
  options: { readyTimeoutMs?: number } = {},
): Promise<unknown> {
  const deadline = Date.now() + OFFER_TIMEOUT_MS;
  for (;;) {
    try {
      const session = await client.openSession(agentName, options);
      await session.close();
      throw new Error('the open succeeded');
    } catch (err) {
      if (errorCode(err) !== 'SESSION_NO_ROUTE' || Date.now() > deadline) return err;
    }
    await sleep(OFFER_RETRY_MS);
  }
}

function lastOpenedSessionId(calls: Parameters<typeof openAnswers>[0]): string {
  const opened = openAnswers(calls).at(-1);
  if (!opened) throw new Error('no open was answered');
  return opened.sessionId;
}

/** Holds the instance's `draining` Presence State back, so placement still sees it offered. */
function holdDrainingPresence(): { restore: () => void } {
  const proto = PubNub.prototype as unknown as {
    setState(this: PubNub, params: { state?: { status?: string } }): Promise<unknown>;
  };
  const realSetState = proto.setState;
  proto.setState = function setState(this: PubNub, params) {
    if (params?.state?.status === 'draining') return new Promise(() => {});
    return realSetState.call(this, params);
  };
  return {
    restore: () => {
      proto.setState = realSetState;
    },
  };
}

describe.skipIf(liveGuard || !sessionsFlagOn)('sessions that fail or are canceled before ready (live)', () => {
  let cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    for (const run of cleanup.reverse()) await run();
    cleanup = [];
  });

  async function setUp(provider: TestProvider) {
    cleanup.push(() => provider.stop());
    const client = await createConsumer(await loadSessionSdk());
    cleanup.push(() => client.destroy());
    const calls = recordBackendCalls();
    cleanup.push(() => calls.restore());
    return { client, calls };
  }

  it(
    'an onSessionOpen that throws fails the session provider_error, recorded by the backend',
    async () => {
      const sdk = await loadSessionSdk();
      const provider = await startTestProvider(sdk, {
        agentName: uniqueAgentName('sess_open_err'),
        beforeOpen: () => {
          throw new Error('the test refuses the session');
        },
      });
      const { client, calls } = await setUp(provider);

      const err = await openFailure(client, provider.agentName);
      expect(errorCode(err)).toBe('provider_error');

      const sessionId = lastOpenedSessionId(calls.calls);
      await expect
        .poll(() => recordedSession(provider.agentName, sessionId), { timeout: 30_000 })
        .toMatchObject({ state: 'failed', reason: 'provider_error' });
      expect(provider.sessionsClosed).toEqual([]);
    },
    getTestTimeout(90_000),
  );

  it(
    'an offer that reaches a draining instance fails provider_at_capacity, recorded by the backend',
    async () => {
      const sdk = await loadSessionSdk();
      const provider = await startTestProvider(sdk, { agentName: uniqueAgentName('sess_cap') });
      const { client, calls } = await setUp(provider);
      await waitForOffer(client, provider.agentName);

      // The drain refuses offers at once but stays subscribed for 2 s; placement must not see it yet.
      const held = holdDrainingPresence();
      cleanup.push(() => held.restore());
      const drained = provider.drain();
      cleanup.push(() => drained);

      const err = await client.openSession(provider.agentName).then(
        () => new Error('the open succeeded'),
        (e: unknown) => e,
      );
      expect(errorCode(err)).toBe('provider_at_capacity');

      const sessionId = lastOpenedSessionId(calls.calls);
      await expect
        .poll(() => recordedSession(provider.agentName, sessionId), { timeout: 30_000 })
        .toMatchObject({ state: 'failed', reason: 'provider_at_capacity' });
    },
    getTestTimeout(90_000),
  );

  it(
    'a creator that gives up before ready is canceled consumer_closed_before_ready by the session job',
    async () => {
      const sdk = await loadSessionSdk();
      let release = () => {};
      const opening = new Promise<void>((r) => {
        release = r;
      });
      const provider = await startTestProvider(sdk, {
        agentName: uniqueAgentName('sess_unready'),
        beforeOpen: () => opening,
      });
      cleanup.push(() => release());
      const { client, calls } = await setUp(provider);

      const err = await openFailure(client, provider.agentName, { readyTimeoutMs: READY_TIMEOUT_MS });
      expect(errorCode(err)).toBe('session_canceled');

      const sessionId = lastOpenedSessionId(calls.calls);
      await expect
        .poll(() => recordedSession(provider.agentName, sessionId), { timeout: 30_000 })
        .toMatchObject({ closeRequestedAt: expect.any(String) });
      await expect
        .poll(() => recordedSession(provider.agentName, sessionId), {
          timeout: JOB_RECORDS_WITHIN_MS,
          interval: 5_000,
        })
        .toMatchObject({ state: 'canceled', reason: 'consumer_closed_before_ready' });
    },
    getTestTimeout(JOB_RECORDS_WITHIN_MS + 60_000),
  );
});
