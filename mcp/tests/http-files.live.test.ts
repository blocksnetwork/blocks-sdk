// Needs a running --http server and the file-echo agent online: MCP_LIVE_TEST=1 MCP_LIVE_TOKEN=<MCP access token> npx vitest run tests/http-files.live.test.ts
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const live = process.env.MCP_LIVE_TEST === '1';
const url = process.env.MCP_LIVE_URL ?? 'http://127.0.0.1:8080/mcp';
const agentName = process.env.MCP_LIVE_AGENT ?? 'file_echo_node';
const FILE_BYTES = 5 * 1024 * 1024;

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function firstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const [first] = result.content as Array<{ type: string; text?: string }>;
  if (result.isError) throw new Error(`tool error: ${first?.text}`);
  return first?.text ?? '';
}

describe.skipIf(!live)('live: hosted file round trip', () => {
  it('uploads a random 5 MiB binary and downloads the echoed artifact byte-identical', async () => {
    const token = process.env.MCP_LIVE_TOKEN;
    if (!token) throw new Error('Set MCP_LIVE_TOKEN to an MCP access token.');
    const client = new Client({ name: 'hosted-files-live', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const source = randomBytes(FILE_BYTES);
    const fileName = `roundtrip-${Date.now()}.bin`;

    try {
      const sent = firstText(
        await client.callTool(
          {
            name: 'send_task',
            arguments: {
              agentName,
              message: 'round trip',
              file: { name: fileName, mimeType: 'application/octet-stream', contentBase64: source.toString('base64') },
              timeoutMs: 240_000,
            },
          },
          undefined,
          { timeout: 300_000 },
        ),
      );
      const taskId = /^Task (\S+) completed/.exec(sent)?.[1];
      expect(taskId, sent).toBeDefined();
      expect(sent).toContain(`[artifact: ${fileName}] (application/octet-stream, ${FILE_BYTES} bytes)`);
      expect(sent).toContain(`sha256: ${sha256(source)}`);

      const downloaded = firstText(
        await client.callTool(
          { name: 'download_artifact', arguments: { taskId, fileName } },
          undefined,
          { timeout: 120_000 },
        ),
      );
      const [header, base64] = downloaded.split('\n');
      expect(header).toBe(`[artifact: ${fileName}] (application/octet-stream, ${FILE_BYTES} bytes, base64)`);
      expect(sha256(Buffer.from(base64, 'base64'))).toBe(sha256(source));
    } finally {
      await client.close();
    }
  }, 360_000);
});
