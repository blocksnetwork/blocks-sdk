import { afterEach, describe, expect, it } from 'vitest';
import { getTestTimeout } from '../../helpers/live-test-config.js';
import { type Keys, msUntilDenied, sessionKeys, tokenFor } from './pam-probe.js';
import {
  liveGuard,
  openAnswers,
  recordBackendCalls,
  recordPubNubTokens,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  type TestProvider,
  uniqueAgentName,
  untilEnded,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk, type Session } from './session-sdk.js';

// The backend revokes both session tokens in the end write it makes from the Events & Actions
// delivery; PubNub documents up to a minute for a revoke to take effect.
const REVOKED_BOUND_MS = 90_000;

type Ending = {
  name: string;
  end: (env: { provider: TestProvider; session: Session }) => Promise<void>;
  reason: string;
};

const ENDINGS: Ending[] = [
  { name: 'the creator closes', end: ({ session }) => session.close(), reason: 'consumer_closed' },
  {
    name: 'the instance closes the session',
    end: async ({ provider, session }) => {
      const ctx = provider.contexts.get(session.sessionId);
      if (!ctx) throw new Error('the provider never opened the session');
      await ctx.close();
    },
    reason: 'provider_closed',
  },
  { name: 'the instance drains', end: ({ provider }) => provider.drain(), reason: 'provider_closed' },
];

describe.skipIf(liveGuard || !sessionsFlagOn)('session endings through Events & Actions (live)', () => {
  let recorders: Array<{ restore: () => void }> = [];
  afterEach(() => {
    for (const r of recorders) r.restore();
    recorders = [];
  });

  it.each(ENDINGS)(
    '$name: both sides see $reason, and the backend revokes both session tokens',
    async ({ end, reason }) => {
      const sdk = await loadSessionSdk();
      const keys: Keys = await sessionKeys();
      const calls = recordBackendCalls();
      const pubnubTokens = recordPubNubTokens();
      recorders = [calls, pubnubTokens];

      await withOfferedAgent(
        sdk,
        { agentName: uniqueAgentName('sess_end') },
        async ({ provider, client }) => {
          const session = await client.openSession(provider.agentName);
          const ended = untilEnded(session);
          const turn = await session.send('hello').waitForOutcome(TURN_TIMEOUT_MS);
          expect(turn.state).toBe('completed');

          const opened = openAnswers(calls.calls).find((o) => o.sessionId === session.sessionId);
          if (!opened) throw new Error('the open answer was not recorded');
          const creator = {
            pamToken: opened.pamToken,
            uuid: opened.consumerTransportUuid,
            channel: opened.sessionChannel,
          };
          const instance = tokenFor(keys, pubnubTokens.tokens, provider.instanceId, opened.sessionChannel);

          const endedAt = Date.now();
          await end({ provider, session });

          await expect(ended).resolves.toBe('closed');
          await expect
            .poll(() => provider.sessionsClosed.find((c) => c.sessionId === session.sessionId), {
              timeout: 15_000,
            })
            .toEqual({ sessionId: session.sessionId, reason });

          const [creatorMs, instanceMs] = await Promise.all([
            msUntilDenied(keys, creator, endedAt, REVOKED_BOUND_MS),
            msUntilDenied(keys, instance, endedAt, REVOKED_BOUND_MS),
          ]);
          console.log(`[endings] ${reason}: creator token denied +${creatorMs} ms, instance +${instanceMs} ms`);
        },
      );
    },
    getTestTimeout(REVOKED_BOUND_MS + 120_000),
  );
});
