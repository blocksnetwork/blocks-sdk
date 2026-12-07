import { describe, expect, it } from 'vitest';
import {
  artifactText,
  echoReply,
  liveGuard,
  sessionsFlagOn,
  sleep,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

// Past the instance's default 600 s idle limit, which must not run during a turn.
const LONG_TURN_MS = 11 * 60_000;

describe.skipIf(liveGuard || !sessionsFlagOn)('long turn (live)', () => {
  it(
    'an 11-minute turn completes on a session with the default idle limit, which stays ready',
    async () => {
      const sdk = await loadSessionSdk();
      await withOfferedAgent(
        sdk,
        {
          agentName: uniqueAgentName('sess_long'),
          beforeReply: (text) => (text === 'long' ? sleep(LONG_TURN_MS) : Promise.resolve()),
        },
        async ({ provider, client }) => {
          const session = await client.openSession(provider.agentName);
          const long = await session.send('long').waitForOutcome(LONG_TURN_MS + TURN_TIMEOUT_MS);
          expect(long.state).toBe('completed');
          expect(long.artifacts.map(artifactText)).toEqual([echoReply('long')]);
          expect(session.state).toBe('ready');

          const next = await session.send('next').waitForOutcome(TURN_TIMEOUT_MS);
          expect(next.state).toBe('completed');
          await session.close();
          await expect
            .poll(() => provider.sessionsClosed, { timeout: 15_000 })
            .toContainEqual({ sessionId: session.sessionId, reason: 'consumer_closed' });
        },
      );
    },
    LONG_TURN_MS + 3 * 60_000,
  );
});
