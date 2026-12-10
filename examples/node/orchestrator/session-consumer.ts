/**
 * Orchestrator session consumer -- asks the orchestrator agent to call the echo2
 * and adder agents in child sessions and compile their results.
 *
 * Needs the orchestrator, echo2 and adder agents running with `npm run start:sessions`.
 *
 * Usage:
 *   npx tsx session-consumer.ts
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { BlocksClient, decodeInlineArtifact } from '@blocks-network/sdk';

const AGENT_NAME = 'orchestrator';
const INPUT_PART_ID = 'params'; // an input id from agent-card.json

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const outcome = await client.call(
      AGENT_NAME,
      [{ partId: INPUT_PART_ID, text: JSON.stringify({ echoText: 'Hello from a session', a: 20, b: 22 }) }],
      { timeoutMs: 90_000 },
    );
    console.log(`Outcome: ${outcome.state}`);
    for (const ref of outcome.artifacts) {
      console.log(new TextDecoder().decode(decodeInlineArtifact(ref)));
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
