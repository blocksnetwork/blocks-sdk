/**
 * Lifecycle session consumer -- one timeline exercising cancel and retry
 * against the lifecycle_node agent over a session:
 *
 *   1. Send a long exchange, read a few progress ticks, then cancel it:
 *      the agent stops cooperatively and the exchange ends `canceled`.
 *   2. Retry: send with failOnce -> the exchange ends `failed`. Send it again
 *      without the flag -> `completed`. The agent keeps no state between attempts.
 *
 * Pause and resume have no session equivalent: a session runs one exchange at a time.
 *
 * Usage:
 *   npx tsx session-consumer.ts
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { BlocksClient, SessionNoRouteError, SessionsDisabledError } from '@blocks-network/sdk';

const AGENT_NAME = 'lifecycle_node';
const INPUT_PART_ID = 'params'; // an input id from agent-card.json

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

const params = (value: Record<string, unknown>) => [{ partId: INPUT_PART_ID, text: JSON.stringify(value) }];

async function main() {
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      console.log('== cancel');
      const long = session.send(params({ ticks: 40 }));
      let ticks = 0;
      const enough = new Promise<void>((resolve) =>
        long.onProgress((progress) => {
          console.log('Progress:', progress.message);
          if (++ticks === 3) resolve();
        }),
      );
      // Stop waiting if the exchange settles before three ticks (for example, it failed)
      const early = long.waitForOutcome(30_000);
      await Promise.race([enough, early]);
      await long.cancel();
      console.log('Outcome:', (await early).state);

      console.log('== retry');
      const first = await session.send(params({ failOnce: true })).waitForOutcome(30_000);
      console.log(`First attempt: ${first.state} (${first.error ?? 'no error'})`);
      const second = await session.send(params({ ticks: 2 })).waitForOutcome(30_000);
      console.log(`Second attempt: ${second.state}`);
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  if (err instanceof SessionsDisabledError) {
    console.error('Sessions are not enabled for your organization yet.');
  } else if (err instanceof SessionNoRouteError) {
    console.error(`No running ${AGENT_NAME} instance is serving sessions. Start it with 'npm run start:sessions'.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
