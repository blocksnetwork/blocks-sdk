import { describe, expect, it } from 'vitest';
import { getTestTimeout } from '../../helpers/live-test-config.js';
import {
  type Credential,
  type Keys,
  parseToken,
  publishVerdict,
  readVerdict,
  sessionKeys,
  tokenFor,
} from './pam-probe.js';
import {
  liveGuard,
  type OpenAnswer,
  openAnswers,
  recordBackendCalls,
  recordPubNubTokens,
  sessionsFlagOn,
  uniqueAgentName,
  withOfferedAgent,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const READ_WRITE = {
  read: true,
  write: true,
  manage: false,
  delete: false,
  get: false,
  update: false,
  join: false,
};

function expectExactGrant(keys: Keys, credential: Credential): void {
  const token = parseToken(keys, credential.pamToken);
  expect(token.authorized_uuid).toBe(credential.uuid);
  expect(token.patterns).toBeUndefined();
  expect(token.resources).toEqual({ channels: { [credential.channel]: READ_WRITE } });
}

describe.skipIf(liveGuard || !sessionsFlagOn)('per-session channels and tokens (live)', () => {
  it(
    'each session has its own sess.{sessionId} channel, and each token reaches that channel alone',
    async () => {
      const sdk = await loadSessionSdk();
      const keys = await sessionKeys();
      const calls = recordBackendCalls();
      const pubnubTokens = recordPubNubTokens();
      try {
        await withOfferedAgent(
          sdk,
          { agentName: uniqueAgentName('sess_tok'), maxSessions: 4 },
          async ({ provider, client }) => {
            const a = await client.openSession(provider.agentName);
            const b = await client.openSession(provider.agentName);
            const answer = (id: string): OpenAnswer => {
              const found = openAnswers(calls.calls).find((o) => o.sessionId === id);
              if (!found) throw new Error(`no open answer for ${id}`);
              return found;
            };
            const [openA, openB] = [answer(a.sessionId), answer(b.sessionId)];

            const instanceId = new RegExp(
              `^AG-${escapeRegex(provider.agentName)}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
            );
            for (const opened of [openA, openB]) {
              expect(opened.sessionId).not.toContain('.');
              expect(opened.sessionChannel).toBe(`sess.${opened.sessionId}`);
              expect(opened.consumerTransportUuid).toMatch(/^con-/);
              expect(opened.providerTransportUuid).toBe(provider.instanceId);
            }
            expect(provider.instanceId).toMatch(instanceId);
            expect(openB.sessionChannel).not.toBe(openA.sessionChannel);

            const creatorOf = (opened: OpenAnswer): Credential => ({
              pamToken: opened.pamToken,
              uuid: opened.consumerTransportUuid,
              channel: opened.sessionChannel,
            });
            const instanceOf = (opened: OpenAnswer) =>
              tokenFor(keys, pubnubTokens.tokens, provider.instanceId, opened.sessionChannel);
            const sessions = [
              { name: 'A', creator: creatorOf(openA), instance: instanceOf(openA), sibling: openB },
              { name: 'B', creator: creatorOf(openB), instance: instanceOf(openB), sibling: openA },
            ];

            const asOther = (c: Credential): Credential => ({ ...c, uuid: `${c.uuid}-other` });
            const seen: Record<string, string> = {};
            const expected: Record<string, string> = {};
            for (const { name, creator, instance, sibling } of sessions) {
              for (const [role, credential] of [
                ['creator', creator],
                ['instance', instance],
              ] as const) {
                expectExactGrant(keys, credential);
                const label = `${role} ${name}`;
                const verdicts: Array<[string, Promise<string>, string]> = [
                  [`${label} reads its own`, readVerdict(keys, credential), 'granted'],
                  [`${label} reads the sibling`, readVerdict(keys, credential, sibling.sessionChannel), 'denied'],
                  [
                    `${label} publishes to the sibling`,
                    publishVerdict(keys, credential, sibling.sessionChannel),
                    'denied',
                  ],
                  [`${label} reads its own under another uuid`, readVerdict(keys, asOther(credential)), 'denied'],
                ];
                for (const [what, verdict, want] of verdicts) {
                  seen[what] = await verdict;
                  expected[what] = want;
                }
              }
            }
            expect(sessions[1].instance.pamToken).not.toBe(sessions[0].instance.pamToken);
            expect(seen).toEqual(expected);

            await Promise.all([a.close(), b.close()]);
          },
        );
      } finally {
        calls.restore();
        pubnubTokens.restore();
      }
    },
    getTestTimeout(120_000),
  );
});
