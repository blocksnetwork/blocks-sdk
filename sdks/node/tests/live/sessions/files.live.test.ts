import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ArtifactRef } from '../../../src/runtime/artifacts.js';
import type { Session as SdkSession } from '../../../src/runtime/sessions/session.js';
import type { ExchangeContext as SdkExchangeContext } from '../../../src/runtime/sessions/provider-types.js';
import { getBaseUrl, getTestTimeout, publishAgent } from '../../helpers/live-test-config.js';
import { makeTestCard } from '../../helpers/test-card.js';
import {
  createConsumer,
  liveGuard,
  openSessionWhenOffered,
  removeAgents,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
  uniqueAgentName,
} from './session-harness.js';
import { loadSessionSdk } from './session-sdk.js';

// Over the 16 KB inline threshold, so both directions take the upload path.
const SIZE = 40_000;

describe.skipIf(liveGuard || !sessionsFlagOn)('session files over the inline limit (live)', () => {
  it(
    'a 40 KB input reaches the instance and a 40 KB artifact comes back, byte for byte',
    async () => {
      const sdk = await loadSessionSdk();
      const agentName = uniqueAgentName('sess_files');
      const card = makeTestCard({ agentName });
      await publishAgent(agentName, card, { billingMode: 'free', listing: 'private' });
      const input = randomBytes(SIZE);
      const expectedOutput = Buffer.from(input).reverse();
      const received: Array<{ ref: ArtifactRef | undefined; bytes: Buffer }> = [];

      const instance = await sdk.startAgentInstance({
        agentName,
        card,
        baseUrl: getBaseUrl(),
        handler: async () => ({ artifacts: [] }),
        onExchange: async (_ctx, exchange) => {
          const ctx = exchange as unknown as SdkExchangeContext;
          const [part] = ctx.requestParts;
          const bytes = await ctx.downloadInputArtifact(part);
          received.push({ ref: part.artifactRef as ArtifactRef | undefined, bytes });
          return {
            artifacts: [
              {
                data: Buffer.from(bytes).reverse(),
                mimeType: 'application/octet-stream',
                fileName: 'reversed.bin',
              },
            ],
          };
        },
      });
      const client = await createConsumer(sdk);
      try {
        const session = (await openSessionWhenOffered(client, agentName)) as unknown as SdkSession;
        const exchange = session.send([
          { partId: 'doc', file: input, fileName: 'input.bin', contentType: 'application/octet-stream' },
        ]);
        const outcome = await exchange.waitForOutcome(TURN_TIMEOUT_MS);

        expect(outcome.state).toBe('completed');
        expect(received).toHaveLength(1);
        expect(received[0].ref).toMatchObject({ kind: 'file', size: SIZE, fileName: 'input.bin' });
        expect(received[0].ref?.channel).toMatch(/^sess\./);
        expect(received[0].bytes.equals(input)).toBe(true);

        expect(outcome.artifacts).toHaveLength(1);
        const [artifact] = outcome.artifacts;
        expect(artifact).toMatchObject({
          kind: 'file',
          channel: received[0].ref?.channel,
          fileName: 'reversed.bin',
          size: SIZE,
        });
        const downloaded = Buffer.from(await session.downloadArtifact(artifact));
        expect(downloaded.equals(expectedOutput)).toBe(true);
        await session.close();
      } finally {
        client.destroy();
        instance.stop();
        await removeAgents([agentName]);
      }
    },
    getTestTimeout(90_000),
  );
});
