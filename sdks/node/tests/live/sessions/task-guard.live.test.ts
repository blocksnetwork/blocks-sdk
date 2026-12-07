import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { TaskClient } from '../../../src/runtime/task-client.js';
import { getBaseUrl, getTestTimeout } from '../../helpers/live-test-config.js';
import { makeTestCard } from '../../helpers/test-card.js';
import { parseToken, sessionKeys } from './pam-probe.js';
import {
  apiKey,
  artifactText,
  liveGuard,
  publishSessionAgent,
  recordBackendCalls,
  removeAgents,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  taskReply,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

const CONNECT_PATH = '/api/v1/auth/agent/connect';
const LEGACY_CONTROL_TTL_MIN = 30 * 24 * 60;
const SESSION_WIRE_CONTROL_TTL_MIN = 24 * 60;

describe.skipIf(liveGuard || !sessionsFlagOn)('task path on a sessions org (live)', () => {
  const agents: string[] = [];
  afterAll(() => removeAgents(agents));

  it(
    'an instance that names itself, as SDKs before the session wire do, keeps the 30-day control token and serves a task',
    async () => {
      const sdk = await loadSessionSdk();
      const keys = await sessionKeys();
      const agentName = await publishSessionAgent('sess_legacy', agents);
      const ownId = `AG-${agentName}-${randomUUID()}`;
      const calls = recordBackendCalls();
      let instance: Awaited<ReturnType<typeof sdk.startAgentInstance>> | undefined;
      let taskClient: TaskClient | undefined;
      try {
        instance = await sdk.startAgentInstance({
          agentName,
          card: makeTestCard({ agentName }),
          baseUrl: getBaseUrl(),
          instanceId: ownId,
          handler: async (task) => ({
            artifacts: [{ data: taskReply(task.requestParts?.[0]?.text ?? ''), mimeType: 'text/plain' }],
          }),
        });
        const connect = calls.calls.find((c) => c.method === 'POST' && c.path === CONNECT_PATH);
        const body = connect?.body as { pamToken?: string; pamTokenTtlMinutes?: number; instanceId?: string };
        expect(connect?.status).toBe(200);
        expect(body.instanceId).toBe(ownId);
        expect(body.pamTokenTtlMinutes).toBeUndefined();
        expect(parseToken(keys, body.pamToken ?? '').ttl).toBe(LEGACY_CONTROL_TTL_MIN);

        taskClient = await TaskClient.create({ billingMode: 'free', apiKey: apiKey(), baseUrl: getBaseUrl() });
        const task = await taskClient.sendMessage({
          agentName,
          requestParts: [{ partId: 'request', text: 'legacy' }],
        });
        try {
          const terminal = await task.waitForTerminal(TURN_TIMEOUT_MS);
          expect(terminal.state).toBe('completed');
          expect(task.listArtifacts().map(artifactText)).toEqual([taskReply('legacy')]);
        } finally {
          task.close();
        }
      } finally {
        calls.restore();
        taskClient?.destroy();
        await instance?.stopAndWait();
      }
    },
    getTestTimeout(120_000),
  );

  it(
    'a session-wire instance gets its own 24-hour control token, bound to the instance id the backend mints',
    async () => {
      const sdk = await loadSessionSdk();
      const keys = await sessionKeys();
      const agentName = await publishSessionAgent('sess_wire', agents);
      const calls = recordBackendCalls();
      let instance: Awaited<ReturnType<typeof sdk.startAgentInstance>> | undefined;
      try {
        instance = await sdk.startAgentInstance({
          agentName,
          card: makeTestCard({ agentName }),
          baseUrl: getBaseUrl(),
          onExchange: () => ({ artifacts: [] }),
        });
        const connect = calls.calls.find((c) => c.method === 'POST' && c.path === CONNECT_PATH);
        const body = connect?.body as { pamToken?: string; pamTokenTtlMinutes?: number; instanceId?: string };
        expect(body.instanceId).toBe(instance.instanceId);
        expect(body.pamTokenTtlMinutes).toBe(SESSION_WIRE_CONTROL_TTL_MIN);
        const token = parseToken(keys, body.pamToken ?? '');
        expect(token.ttl).toBe(SESSION_WIRE_CONTROL_TTL_MIN);
        expect(token.authorized_uuid).toBe(instance.instanceId);
      } finally {
        calls.restore();
        await instance?.stopAndWait();
      }
    },
    getTestTimeout(60_000),
  );
});
