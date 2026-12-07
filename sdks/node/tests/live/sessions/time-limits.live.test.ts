import { describe, expect, it } from 'vitest';
import { getTestTimeout } from '../../helpers/live-test-config.js';
import {
  liveGuard,
  sessionsFlagOn,
  sleep,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
  untilEnded,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

const ENDED_WITHIN_MS = 15_000;

describe.skipIf(liveGuard || !sessionsFlagOn)('session time limits (live)', () => {
  it(
    'the instance closes an idle session idle_timeout, never during a turn longer than the limit',
    async () => {
      const sdk = await loadSessionSdk();
      await withOfferedAgent(
        sdk,
        {
          agentName: uniqueAgentName('sess_idle'),
          maxSessionIdleSec: 3,
          beforeReply: (text) => (text === 'slow' ? sleep(5_000) : Promise.resolve()),
        },
        async ({ provider, client }) => {
          const session = await client.openSession(provider.agentName);
          const ended = untilEnded(session);

          const outcome = await session.send('slow').waitForOutcome(TURN_TIMEOUT_MS);
          expect(outcome.state).toBe('completed');
          const settledAt = Date.now();

          await expect(ended).resolves.toBe('closed');
          expect(Date.now() - settledAt).toBeGreaterThanOrEqual(2_500);
          expect(provider.sessionsClosed).toContainEqual({
            sessionId: session.sessionId,
            reason: 'idle_timeout',
          });
        },
      );
    },
    getTestTimeout(90_000),
  );

  it(
    'a turn past the exchange limit fails exchange_timeout and the session serves the next one',
    async () => {
      const sdk = await loadSessionSdk();
      await withOfferedAgent(
        sdk,
        {
          agentName: uniqueAgentName('sess_turn_max'),
          maxExchangeSec: 2,
          beforeReply: (text) => (text === 'slow' ? sleep(6_000) : Promise.resolve()),
        },
        async ({ provider, client }) => {
          const session = await client.openSession(provider.agentName);
          const slow = await session.send('slow').waitForOutcome(TURN_TIMEOUT_MS);
          const next = await session.send('fast').waitForOutcome(TURN_TIMEOUT_MS);

          expect(slow).toMatchObject({ state: 'failed', error: 'exchange_timeout' });
          expect(next.state).toBe('completed');
          expect(session.state).toBe('ready');
          await session.close();
          expect(provider.sessionsClosed).toContainEqual({
            sessionId: session.sessionId,
            reason: 'consumer_closed',
          });
        },
      );
    },
    getTestTimeout(90_000),
  );

  it(
    'a caller closes its own idle session after idleTimeoutMs',
    async () => {
      const sdk = await loadSessionSdk();
      await withOfferedAgent(
        sdk,
        { agentName: uniqueAgentName('sess_caller_idle') },
        async ({ provider, client }) => {
          const session = await client.openSession(provider.agentName, { idleTimeoutMs: 2_000 });
          const ended = untilEnded(session);
          await session.send('hi').waitForOutcome(TURN_TIMEOUT_MS);

          const state = await Promise.race([ended, sleep(ENDED_WITHIN_MS).then(() => 'open')]);
          expect(state).toBe('closed');
          expect(provider.sessionsClosed).toContainEqual({
            sessionId: session.sessionId,
            reason: 'consumer_closed',
          });
        },
      );
    },
    getTestTimeout(90_000),
  );
});
