/**
 * Auth Consumer -- token endpoint mode.
 *
 * Demonstrates client-side consumer authentication using a
 * customer-owned backend proxy endpoint. The SDK POSTs an empty JSON
 * body to this endpoint whenever it needs a token. The developer's
 * server-side handler identifies the caller (via cookies, session
 * tokens, etc.), adds the Blocks API key, calls the Blocks backend,
 * and returns { token, expiresIn, userId? }.
 *
 * The API key never appears in client-side code. For advanced cases
 * (custom headers, credentials, OAuth2), use the custom-provider mode.
 *
 * DEPLOYMENT SHAPES: `tokenEndpoint` works for any session-
 * authenticated backend endpoint that mints a consumer JWT — this
 * example shows the customer-owned proxy shape, where the developer
 * hosts the proxy and it holds the Blocks API key. The dashboard uses
 * the other first-class shape (points directly at the Blocks backend's
 * `/api/v1/auth/agent/consumer-token` with a browser session cookie).
 * Custom apps usually use the customer-owned proxy shape shown here.
 *
 * Needs a running session_echo agent (see ../session-echo).
 *
 * Usage:
 *   npx tsx token-endpoint.ts
 *
 * Environment variables:
 *   BLOCKS_TOKEN_ENDPOINT  -- URL of the customer proxy endpoint (required)
 *   BLOCKS_CDM_URL         -- CDM config URL (optional)
 */

import 'dotenv/config';
import { BlocksClient, decodeInlineArtifact } from '@blocks-network/sdk';

const tokenEndpoint = process.env.BLOCKS_TOKEN_ENDPOINT;
if (!tokenEndpoint) {
  console.error(
    'BLOCKS_TOKEN_ENDPOINT not set. This should be the URL of your ' +
      'backend proxy that wraps the Blocks consumer-token endpoint.',
  );
  process.exit(1);
}

async function main() {
  // Mode 2: Token endpoint -- the SDK POSTs to this URL with an empty
  // JSON body. Your backend proxy adds the API key and returns a JWT.
  const client = await BlocksClient.create({
    billingMode: 'free',
    tokenEndpoint,
    onAuthError: (err) => {
      console.error('Auth refresh failed permanently:', err.message);
    },
  });

  console.log('Authenticated. Calling the session_echo agent...');

  // call() opens a session, sends one message, waits for its outcome and closes the session.
  try {
    const outcome = await client.call('session_echo', 'Hello from token endpoint auth!');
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
