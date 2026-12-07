import { afterEach, describe, expect, it } from 'vitest';
import { getTestTimeout, publishAgent } from '../../helpers/live-test-config.js';
import { makeTestCard } from '../../helpers/test-card.js';
import { type Keys, msUntilDenied, sessionKeys, tokenFor } from './pam-probe.js';
import {
  liveGuard,
  openAnswers,
  recordBackendCalls,
  recordPubNubTokens,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
  untilEnded,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

// PubNub documents up to a minute for a revoke to take effect.
const REVOKED_BOUND_MS = 90_000;
const ENDED_BOUND_MS = 30_000;

describe.skipIf(liveGuard || !sessionsFlagOn)('session endings on an agent change (live)', () => {
  let recorders: Array<{ restore: () => void }> = [];
  afterEach(() => {
    for (const r of recorders) r.restore();
    recorders = [];
  });

  it(
    'a keyset switch fails the open session agent_changed on both sides, and the backend revokes both session tokens',
    async () => {
      const sdk = await loadSessionSdk();
      const keys: Keys = await sessionKeys();
      const calls = recordBackendCalls();
      const pubnubTokens = recordPubNubTokens();
      recorders = [calls, pubnubTokens];

      await withOfferedAgent(sdk, { agentName: uniqueAgentName('sess_chg') }, async ({ provider, client }) => {
        const session = await client.openSession(provider.agentName);
        const ended = untilEnded(session);
        expect((await session.send('hello').waitForOutcome(TURN_TIMEOUT_MS)).state).toBe('completed');

        const opened = openAnswers(calls.calls).find((o) => o.sessionId === session.sessionId);
        if (!opened) throw new Error('the open answer was not recorded');
        const creator = {
          pamToken: opened.pamToken,
          uuid: opened.consumerTransportUuid,
          channel: opened.sessionChannel,
        };
        const instance = tokenFor(keys, pubnubTokens.tokens, provider.instanceId, opened.sessionChannel);

        // A paid agent lives on the other keyset, so the instance on this one ends.
        await publishAgent(provider.agentName, makeTestCard({ agentName: provider.agentName }), {
          billingMode: 'paid',
          listing: 'private',
          pricePerTask: '0.01',
          tcAcceptedAt: new Date().toISOString(),
        });
        const changedAt = Date.now();

        await expect(
          Promise.race([
            ended,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error('the session did not end')), ENDED_BOUND_MS),
            ),
          ]),
        ).resolves.toBe('failed');
        await expect
          .poll(() => provider.sessionsClosed.find((c) => c.sessionId === session.sessionId), { timeout: 15_000 })
          .toEqual({ sessionId: session.sessionId, reason: 'agent_changed' });

        const [creatorMs, instanceMs] = await Promise.all([
          msUntilDenied(keys, creator, changedAt, REVOKED_BOUND_MS),
          msUntilDenied(keys, instance, changedAt, REVOKED_BOUND_MS),
        ]);
        console.log(`[agent-changes] creator token denied +${creatorMs} ms, instance +${instanceMs} ms`);
      });
    },
    getTestTimeout(REVOKED_BOUND_MS + 120_000),
  );
});
