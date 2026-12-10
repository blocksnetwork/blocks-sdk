/**
 * Advanced-Stream Session Consumer -- opens a session with the advanced_stream
 * agent, sends one exchange and reads the three streams the agent opens.
 *
 * Usage:
 *   npx tsx session-consumer.ts        # default 5 ticks
 *   npx tsx session-consumer.ts 3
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

const AGENT_NAME = 'advanced_stream';
const OUTCOME_TIMEOUT_MS = 60_000;

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const ticks = Number.parseInt(process.argv[2] ?? '', 10);
  const parts = Number.isFinite(ticks) ? [{ partId: 'params', text: JSON.stringify({ ticks }) }] : [];
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      const exchange = session.send(parts);

      // Each stream is handled by the name the card declares and its format.
      const readers: Promise<void>[] = [];
      exchange.onStream((stream) => {
        console.log(`Stream: ${stream.declaredStream ?? stream.streamId} (format=${stream.format})`);
        const reading = readStream(stream);
        reading.catch(() => {}); // the failure is raised at Promise.all below
        readers.push(reading);
      });

      const outcome = await exchange.waitForOutcome(OUTCOME_TIMEOUT_MS);
      await Promise.all(readers);
      console.log(`--- Exchange ${outcome.state} ---`);
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

async function readStream(stream: SessionStreamReader): Promise<void> {
  const name = stream.declaredStream ?? stream.streamId;
  if (stream.format === 'bytes') {
    // One streaming decoder, so a character split across chunks decodes whole.
    const decoder = new TextDecoder();
    for await (const chunk of stream.bytes()) {
      process.stdout.write(`[${name}] ${decoder.decode(chunk, { stream: true })}`);
    }
    process.stdout.write(decoder.decode());
  } else {
    for await (const ev of stream.events<Record<string, unknown>>()) console.log(`[${name}]`, JSON.stringify(ev));
  }
  console.log(`[${name}] ended`);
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
