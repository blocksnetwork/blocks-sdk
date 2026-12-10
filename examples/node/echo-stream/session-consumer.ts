/**
 * Echo-Stream Session Consumer -- opens a session with the echo_stream agent,
 * sends one message and reads the agent's stream while the exchange runs.
 *
 * Usage:
 *   npx tsx session-consumer.ts
 *   npx tsx session-consumer.ts "custom text to echo"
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

const AGENT_NAME = 'echo_stream';
const OUTCOME_TIMEOUT_MS = 30_000;

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const text = process.argv[2] || 'Hello from the echo-stream consumer!\nThis is line two.\nAnd line three.';
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      const exchange = session.send([{ partId: 'text', text }]);

      // A stream the agent opens during this exchange arrives on onStream, so
      // register before awaiting the outcome. The card declares `format: events`.
      let reading: Promise<void> | undefined;
      exchange.onStream((stream) => {
        console.log(`Stream ${stream.streamId} (${stream.format})`);
        reading = readChunks(stream);
        reading.catch(() => {}); // the failure is raised where `reading` is awaited
      });

      const outcome = await exchange.waitForOutcome(OUTCOME_TIMEOUT_MS);
      await reading; // undefined when the agent failed before opening a stream
      if (outcome.state !== 'completed') {
        console.error(`Exchange ${outcome.state}: ${outcome.error ?? 'no error given'}`);
        return;
      }
      for (const ref of outcome.artifacts) {
        // downloadArtifact reads inline artifacts and files (output over 16 KB)
        console.log('Artifact:', new TextDecoder().decode(await session.downloadArtifact(ref)));
      }
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

async function readChunks(stream: SessionStreamReader): Promise<void> {
  let count = 0;
  for await (const ev of stream.events<{ text?: string } | null>()) {
    count += 1;
    process.stdout.write(`[chunk ${count}] ${ev?.text ?? JSON.stringify(ev)}`);
  }
  console.log('\n--- Stream ended ---');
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
