/**
 * Stock-Sim-Consumer Session Consumer -- opens a session with the
 * stock_sim_consumer agent, which in turn opens a session with stock_sim and
 * returns a summary of one quote run.
 *
 * Usage:
 *   npx tsx session-consumer.ts
 *   npx tsx session-consumer.ts AAPL,MSFT 5     # symbols, seconds
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import {
  BlocksClient,
  SessionNoRouteError,
  SessionsDisabledError,
} from '@blocks-network/sdk';

const AGENT_NAME = 'stock_sim_consumer';

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const symbols = process.argv[2] ?? 'AAPL,MSFT';
  const seconds = Number.parseInt(process.argv[3] ?? '', 10) || 5;
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      const exchange = session.send([{ partId: 'config', text: JSON.stringify({ symbols, seconds }) }]);
      exchange.onProgress((progress) => console.log('Progress:', progress.message));
      const outcome = await exchange.waitForOutcome((seconds + 60) * 1000);
      console.log(`Exchange ${outcome.state}`);
      for (const ref of outcome.artifacts) {
        console.log(new TextDecoder().decode(await session.downloadArtifact(ref)));
      }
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
