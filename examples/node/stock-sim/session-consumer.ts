/**
 * Stock-Sim Session Consumer -- opens a session with the stock_sim agent,
 * asks for a short run of quotes and prints them as they stream in.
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
  type SessionStreamReader,
} from '@blocks-network/sdk';

const AGENT_NAME = 'stock_sim';
const DRAIN_TIMEOUT_MS = 10_000;

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const symbols = process.argv[2] ?? 'AAPL,MSFT,NVDA';
  const seconds = Number.parseInt(process.argv[3] ?? '', 10) || 5;
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      const exchange = session.send([{ partId: 'symbols', text: JSON.stringify({ symbols, seconds }) }]);

      // The agent ends the stream when the run ends. Wait for the reader to
      // drain what is still in flight; stop it if the end never arrives.
      let quotes = 0;
      let reader: SessionStreamReader | undefined;
      let reading: Promise<void> | undefined;
      exchange.onStream((stream) => {
        reader = stream;
        reading = (async () => {
          for await (const q of stream.events<{ symbol: string; price: number; change: number }>()) {
            quotes += 1;
            console.log(`${q.symbol} $${q.price.toFixed(2)} (${q.change >= 0 ? '+' : ''}${q.change.toFixed(2)})`);
          }
        })();
        reading.catch(() => {}); // the failure is raised where `reading` is awaited
      });

      const outcome = await exchange.waitForOutcome((seconds + 30) * 1000);
      if (reading) {
        await settleWithin(reading, DRAIN_TIMEOUT_MS);
        await reader?.stop();
        await reading;
      }
      console.log(`--- Exchange ${outcome.state}; ${quotes} quotes received ---`);
      if (outcome.state !== 'completed') process.exitCode = 1;
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

/** Resolves when `reading` settles or after `ms`, and clears the timer either way. */
async function settleWithin(reading: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([reading, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
  } finally {
    clearTimeout(timer);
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
