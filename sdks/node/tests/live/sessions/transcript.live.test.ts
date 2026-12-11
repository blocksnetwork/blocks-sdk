import { describe, expect, it } from 'vitest';
import { getTestTimeout } from '../../helpers/live-test-config.js';
import {
  artifactText,
  createConsumer,
  echoReply,
  liveGuard,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';
import type { SessionTranscript } from '../../../src/index.js';

const TERMINAL = new Set(['closed', 'failed', 'canceled']);

describe.skipIf(liveGuard || !sessionsFlagOn)('session transcript follow (live)', () => {
  it(
    'a second client follows a live session through two exchanges and its close, then stops',
    async () => {
      const sdk = await loadSessionSdk();
      await withOfferedAgent(sdk, { agentName: uniqueAgentName('sess_follow') }, async ({ provider, client }) => {
        const session = await client.openSession(provider.agentName);
        const first = await session.send('one').waitForOutcome(TURN_TIMEOUT_MS);
        expect(first.state).toBe('completed');

        const reader = await createConsumer(sdk);
        try {
          const updates: SessionTranscript[] = [];
          let ended!: () => void;
          const done = new Promise<void>((resolve) => (ended = resolve));
          const follow = await reader.followTranscript(session.sessionId, (t) => {
            updates.push(t);
            if (TERMINAL.has(t.state)) ended();
          });

          expect(updates).toHaveLength(1);
          expect(follow.transcript.turns.map((t) => t.outcome?.state)).toEqual(['completed']);

          const second = await session.send('two').waitForOutcome(TURN_TIMEOUT_MS);
          expect(second.state).toBe('completed');
          await expect
            .poll(() => follow.transcript.turns.map((t) => t.outcome?.artifacts.map(artifactText)), {
              timeout: 10_000,
            })
            .toEqual([[echoReply('one')], [echoReply('two')]]);

          await session.close();
          await done;

          expect(follow.transcript).toMatchObject({ state: 'closed', reason: 'consumer_closed' });
          expect(follow.transcript.turns.map((t) => t.exchangeId)).toEqual([
            first.exchangeId,
            second.exchangeId,
          ]);
          const delivered = updates.length;
          await new Promise((r) => setTimeout(r, 2_000));
          expect(updates).toHaveLength(delivered);
        } finally {
          reader.destroy();
        }
      });
    },
    getTestTimeout(120_000),
  );
});
