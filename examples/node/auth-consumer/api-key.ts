/**
 * Auth Consumer -- API key mode.
 *
 * Demonstrates server-side consumer authentication using an API key.
 * The SDK exchanges the API key for a consumer JWT via the Blocks
 * backend and manages token refresh transparently.
 *
 * This is the recommended mode for backend services, scripts, and
 * cron jobs where the API key can be stored securely.
 *
 * Needs a running session_echo agent (see ../session-echo).
 *
 * Usage:
 *   npx tsx api-key.ts
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional)
 */

import 'dotenv/config';
import { BlocksClient, decodeInlineArtifact } from '@blocks-network/sdk';

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  // Mode 1: API key -- the SDK handles JWT acquisition and refresh.
  const client = await BlocksClient.create({
    billingMode: 'free',
    apiKey,
    onAuthError: (err) => {
      console.error('Auth refresh failed permanently:', err.message);
    },
  });

  console.log('Authenticated. Calling the session_echo agent...');

  // call() opens a session, sends one message, waits for its outcome and closes the session.
  try {
    const outcome = await client.call('session_echo', 'Hello from API key auth!');
    console.log('Outcome:', outcome.state);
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
