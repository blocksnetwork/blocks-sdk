import { describe, expect, it, vi } from 'vitest';
import { TaskClient } from '../../../src/runtime/task-client.js';
import { getBaseUrl, getTestTimeout } from '../../helpers/live-test-config.js';
import {
  apiKey,
  artifactText,
  echoReply,
  liveGuard,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  taskReply,
  uniqueAgentName,
  withOfferedAgent,
  openSessionWhenOffered,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

const EXCHANGE_INPUT = 'held-exchange';
const TASK_INPUT = 'legacy-task';

describe.skipIf(liveGuard || !sessionsFlagOn)('session and task coexistence (live)', () => {
  it(
    'a request task completes while an exchange on a concurrency-1 instance is in flight',
    async () => {
      const sdk = await loadSessionSdk();
      let taskArrived!: () => void;
      const taskSeen = new Promise<void>((resolve) => {
        taskArrived = resolve;
      });
      let exchangeInFlight = false;
      let taskRanDuringExchange = false;

      await withOfferedAgent(
        sdk,
        {
          agentName: uniqueAgentName('sess_coexist'),
          // One task slot: if the open session counted against concurrency, the task could not run.
          concurrency: 1,
          // The offer probe's closed session may still hold its seat when this test opens its own.
          maxSessions: 2,
          beforeReply: async (text) => {
            if (text !== EXCHANGE_INPUT) return;
            exchangeInFlight = true;
            await Promise.race([taskSeen, new Promise((r) => setTimeout(r, TURN_TIMEOUT_MS / 2))]);
            exchangeInFlight = false;
          },
          onTask: (text) => {
            if (text !== TASK_INPUT) return;
            taskRanDuringExchange = exchangeInFlight;
            taskArrived();
          },
        },
        async ({ provider, client }) => {
          const session = await openSessionWhenOffered(client, provider.agentName);
          const exchange = session.send(EXCHANGE_INPUT);
          await vi.waitFor(() => expect(exchangeInFlight).toBe(true), { timeout: TURN_TIMEOUT_MS });

          const taskClient = await TaskClient.create({
            billingMode: 'free',
            apiKey: apiKey(),
            baseUrl: getBaseUrl(),
          });
          try {
            const task = await taskClient.sendMessage({
              agentName: provider.agentName,
              requestParts: [{ partId: 'request', text: TASK_INPUT }],
            });
            try {
              const terminal = await task.waitForTerminal(TURN_TIMEOUT_MS);
              expect(terminal.state).toBe('completed');
              expect(task.listArtifacts().map(artifactText)).toEqual([taskReply(TASK_INPUT)]);
            } finally {
              task.close();
            }
          } finally {
            taskClient.destroy();
          }

          const outcome = await exchange.waitForOutcome(TURN_TIMEOUT_MS);
          await session.close();

          expect(taskRanDuringExchange).toBe(true);
          expect(outcome.state).toBe('completed');
          expect(outcome.artifacts.map(artifactText)).toEqual([echoReply(EXCHANGE_INPUT)]);
          expect(provider.tasks.map((t) => t.text)).toEqual([TASK_INPUT]);
        },
      );
    },
    getTestTimeout(120_000),
  );
});
