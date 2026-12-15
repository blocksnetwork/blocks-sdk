import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { makeFakeDeps } from './helpers.js';

// The stdio server's published tools/list; change these constants only for a deliberate schema change.
const STDIO_TOOL_NAMES = [
  'send_task',
  'get_task',
  'list_tasks',
  'cancel_task',
  'pause_task',
  'resume_task',
  'retry_task',
  'list_agents',
  'search_agent',
  'get_agent_card',
  'get_agent_status',
  'check_balance',
  'request_topup',
  'connect_task',
  'download_artifact',
];
const STDIO_TOOLS_LIST_SHA256 = '27cb336a2eaed62f17d859fde66e15f020fc35a46d94f29ba93787be0d01888f';

/** Keys sorted at every depth, arrays in order, no whitespace, undefined dropped. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  );
}

describe('createServer', () => {
  it('lists the same 15 tools and schemas the stdio server published', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createServer(makeFakeDeps().deps).connect(serverTransport);
    const client = new Client({ name: 'tools-list-test', version: '0.0.0' });
    await client.connect(clientTransport);

    const listed = await client.listTools();

    expect(listed.tools).toHaveLength(15);
    expect(listed.tools.map((t) => t.name)).toEqual(STDIO_TOOL_NAMES);
    const canonical = canonicalJson(listed);
    expect(createHash('sha256').update(canonical).digest('hex'), canonical).toBe(STDIO_TOOLS_LIST_SHA256);
    await client.close();
  });
});
