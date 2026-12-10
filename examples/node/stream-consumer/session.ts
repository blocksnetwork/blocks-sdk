/**
 * Stream Consumer (sessions) -- open a session, send one exchange and read
 * whatever streams the agent opens during it.
 *
 * Demonstrates the session streaming consumer flow:
 *   1. Create a BlocksClient with API key authentication
 *   2. Open a session and send an exchange
 *   3. Discover the exchange's streams with exchange.onStream()
 *   4. Iterate events<T>() for `format: events` streams, bytes() for `format: bytes`
 *   5. Wait for the outcome and close the session
 *
 * Usage:
 *   npx tsx session.ts                                   # echo_stream agent
 *   npx tsx session.ts <agentName> "<message>" [--part-id <id>] [--timeout <seconds>]
 *
 * The message goes in one input part, and its id must be one the agent's card
 * declares. Known examples are filled in (echo_stream: text, stock_sim:
 * symbols, advanced_stream: params, stock_sim_consumer: config); for any other
 * agent pass --part-id. The exchange may run for 60 seconds; raise that with
 * --timeout for a longer run. A JSON message is sent as is, e.g.
 *   npx tsx session.ts stock_sim '{"symbols":"AAPL","seconds":3}'
 *
 * The agent must declare an outbound stream on its card and serve sessions,
 * for example the echo-stream example started with `npm run start:sessions`.
 *
 * Environment variables:
 *   BLOCKS_API_KEY  -- Blocks API key (required)
 *   BLOCKS_CDM_URL  -- CDM config URL (optional, defaults to production CDN)
 */

import 'dotenv/config';
import { BlocksClient, type SessionStreamReader } from '@blocks-network/sdk';

const KNOWN_PART_IDS: Record<string, string> = {
  echo_stream: 'text',
  stock_sim: 'symbols',
  advanced_stream: 'params',
  stock_sim_consumer: 'config',
};

const DEFAULT_TIMEOUT_SEC = 60;

const apiKey = process.env.BLOCKS_API_KEY;
if (!apiKey) {
  console.error("BLOCKS_API_KEY not set. Run 'blocks login --write-env' first.");
  process.exit(1);
}

function takeOption(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const [, value] = args.splice(at, 2);
  return value;
}

function parseArgs(argv: string[]): { agentName: string; message: string; partId: string; timeoutMs: number } {
  const args = [...argv];
  const partId = takeOption(args, '--part-id');
  const timeoutSec = Number.parseInt(takeOption(args, '--timeout') ?? '', 10);
  const agentName = args[0] ?? 'echo_stream';
  return {
    agentName,
    message: args[1] ?? 'Stream this text back to me.',
    partId: partId ?? KNOWN_PART_IDS[agentName] ?? 'text',
    timeoutMs: (timeoutSec > 0 ? timeoutSec : DEFAULT_TIMEOUT_SEC) * 1000,
  };
}

async function main() {
  const { agentName, message, partId, timeoutMs } = parseArgs(process.argv.slice(2));
  const client = await BlocksClient.create({ billingMode: 'free', apiKey });
  try {
    const session = await client.openSession(agentName);
    try {
      const exchange = session.send([{ partId, text: message }]);

      const readers: Promise<void>[] = [];
      exchange.onStream((stream) => {
        console.log(`Stream discovered: ${stream.streamId} (format=${stream.format})`);
        const reading = readStream(stream);
        reading.catch(() => {}); // the failure is raised at Promise.all below
        readers.push(reading);
      });

      const outcome = await exchange.waitForOutcome(timeoutMs);
      await Promise.all(readers);
      console.log(`Exchange ${outcome.state}`);
    } finally {
      await session.close();
    }
  } finally {
    client.destroy();
  }
}

async function readStream(stream: SessionStreamReader): Promise<void> {
  let count = 0;
  if (stream.format === 'bytes') {
    // One streaming decoder, so a character split across chunks decodes whole.
    const decoder = new TextDecoder();
    for await (const chunk of stream.bytes()) {
      count += 1;
      process.stdout.write(`[chunk ${count}] ${decoder.decode(chunk, { stream: true })}`);
    }
    process.stdout.write(decoder.decode());
  } else {
    for await (const ev of stream.events<unknown>()) {
      count += 1;
      process.stdout.write(`[chunk ${count}] ${eventText(ev)}\n`);
    }
  }
  console.log('--- Stream ended ---');
}

/** An event is any JSON value, null included. */
function eventText(ev: unknown): string {
  if (typeof ev === 'string') return ev;
  if (ev !== null && typeof ev === 'object' && typeof (ev as { text?: unknown }).text === 'string') {
    return (ev as { text: string }).text;
  }
  return JSON.stringify(ev);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
