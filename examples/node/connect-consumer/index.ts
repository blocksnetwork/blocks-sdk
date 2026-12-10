/**
 * Connect Consumer -- read an existing session's record.
 *
 * Demonstrates reading a session you did not open in this process, live or
 * ended, from the session channel's History:
 *   1. Create a BlocksClient with API key authentication
 *   2. Read the transcript with readTranscript(sessionId)
 *   3. Print each exchange: input, progress, outcome and artifacts
 *
 * The session id is printed by the other consumers (`Session <id> is ready`).
 * readTranscript() subscribes to nothing: a live session is read up to now.
 *
 * Usage:
 *   npx tsx index.ts <sessionId>
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { BlocksClient } from '@blocks-network/sdk';

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

const sessionId = process.argv[2];
if (!sessionId) {
  console.error('Usage: npx tsx index.ts <sessionId>');
  process.exit(1);
}

async function main() {
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const transcript = await client.readTranscript(sessionId);
    console.log(`Session ${transcript.sessionId} with ${transcript.agentName}: ${transcript.state}`);
    if (transcript.reason) console.log(`  ended: ${transcript.reason}`);

    for (const turn of transcript.turns) {
      console.log(`\nExchange ${turn.exchangeId}`);
      console.log(`  input:    ${JSON.stringify(turn.requestParts)}`);
      for (const message of turn.progress) console.log(`  progress: ${message}`);
      console.log(`  outcome:  ${turn.outcome?.state ?? 'unsettled'}`);
      console.log(`  artifacts: ${turn.artifacts.length}`);
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
