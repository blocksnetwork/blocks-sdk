/**
 * Request Consumer -- open a session, send a message, read the outcome and artifacts.
 *
 * Demonstrates the simplest consumer flow:
 *   1. Create a BlocksClient with API key authentication
 *   2. Open a session with openSession()
 *   3. Send a message and listen for progress and artifacts
 *   4. Wait for the outcome and read its artifacts
 *   5. Clean up with session.close() and client.destroy()
 *
 * Needs a running session_echo agent (see ../session-echo).
 *
 * Usage:
 *   npx tsx index.ts
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { BlocksClient, SessionNoRouteError, SessionsDisabledError, decodeInlineArtifact } from '@blocks-network/sdk';

const AGENT_NAME = 'session_echo';

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(AGENT_NAME);
    console.log(`Session ${session.sessionId} is ${session.state}`);
    try {
      const exchange = session.send('Hello from the request consumer!');
      exchange.onProgress((progress) => console.log('Progress:', progress.message));
      exchange.onArtifact((ref) => console.log('Artifact event:', ref));

      const outcome = await exchange.waitForOutcome(30_000);
      console.log(`Outcome: ${outcome.state}`);
      for (const ref of outcome.artifacts) {
        // Inline artifacts carry their bytes; a file artifact is read with session.downloadArtifact(ref).
        const bytes = ref.kind === 'inline' ? decodeInlineArtifact(ref) : await session.downloadArtifact(ref);
        console.log(`Artifact (${ref.mimeType ?? 'unknown'}): ${new TextDecoder().decode(bytes)}`);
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
    console.error(`No running ${AGENT_NAME} instance is serving sessions.`);
  } else {
    console.error(err);
  }
  process.exit(1);
});
