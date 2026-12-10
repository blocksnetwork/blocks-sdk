/**
 * File Consumer -- send a file in a session, download the artifacts.
 *
 * Demonstrates file exchange between consumer and agent:
 *   1. Create a BlocksClient with API key authentication
 *   2. Open a session with the file_echo_node agent
 *   3. Send a message with a file part
 *   4. Wait for the outcome and download its artifacts (inline or file)
 *
 * Needs a running file_echo_node agent (see ../file-echo, `npm run start:sessions`).
 *
 * Usage:
 *   npx tsx index.ts [path-to-file]
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { BlocksClient, decodeInlineArtifact } from '@blocks-network/sdk';
import type { SendMessageRequestPart } from '@blocks-network/sdk';

const AGENT_NAME = 'file_echo_node';

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

async function main() {
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });

  const parts: SendMessageRequestPart[] = [{ partId: 'text', text: 'Process this file and return results.' }];
  const filePath = process.argv[2];
  if (filePath && existsSync(filePath)) {
    const file = readFileSync(filePath);
    console.log(`Attaching file: ${basename(filePath)} (${file.length} bytes)`);
    parts.push({ partId: 'input_file', file, fileName: basename(filePath), contentType: 'application/octet-stream' });
  } else {
    const file = Buffer.from('Sample file content for the agent to process.');
    parts.push({ partId: 'input_file', file, fileName: 'sample.txt', contentType: 'text/plain' });
  }

  try {
    const session = await client.openSession(AGENT_NAME);
    try {
      const exchange = session.send(parts);
      exchange.onProgress((progress) => console.log('Progress:', progress.message));
      const outcome = await exchange.waitForOutcome(60_000);
      console.log(`Outcome: ${outcome.state}`);
      if (outcome.state !== 'completed') {
        console.error(outcome.error ?? 'no error given');
        return;
      }

      for (const ref of outcome.artifacts) {
        console.log(`\nArtifact: kind=${ref.kind}, mimeType=${ref.mimeType ?? 'unknown'}`);
        // An inline artifact carries its bytes; a larger one is a file read with the session's token.
        const bytes = ref.kind === 'inline' ? decodeInlineArtifact(ref) : await session.downloadArtifact(ref);
        console.log(`  Downloaded: ${bytes.length} bytes`);
        if (ref.mimeType?.startsWith('text/')) {
          const text = new TextDecoder().decode(bytes);
          console.log(`  Content: ${text.slice(0, 200)}${text.length > 200 ? '...' : ''}`);
        }
      }
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
