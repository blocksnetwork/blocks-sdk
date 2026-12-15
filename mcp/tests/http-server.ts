import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { format } from 'node:util';
import { vi } from 'vitest';
import {
  createHttpServer,
  createMcpRequestListener,
  MCP_PATH,
  type BuildRequestScope,
  type McpListenerOptions,
} from '../src/http.js';
import type { RequestScope } from '../src/http-deps.js';
import { parseOAuthResourceConfig, type OAuthResourceConfig } from '../src/oauth-resource.js';
import type { ToolDeps } from '../src/tools.js';
import { makeFakeDeps } from './helpers.js';
import { OAUTH_ENV } from './oauth-fixtures.js';

export const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

export interface TestListener {
  url: string;
  close(): Promise<void>;
}

export function testOAuth(): OAuthResourceConfig {
  return parseOAuthResourceConfig(OAUTH_ENV, MCP_PATH);
}

export function startListener(
  buildScope: BuildRequestScope,
  options: Partial<McpListenerOptions> = {},
): Promise<TestListener> {
  return listen(createMcpRequestListener(buildScope, { oauth: testOAuth(), ...options }));
}

export function authorizedScope(deps: ToolDeps, close: () => void = () => {}): RequestScope {
  return { deps, authorize: async () => {}, redact: (text) => text, close };
}

export async function listen(requestListener: RequestListener): Promise<TestListener> {
  const server = createHttpServer(requestListener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function recordingScopes(makeDeps: (bearer: string) => ToolDeps = () => makeFakeDeps().deps) {
  const bearers: string[] = [];
  const closes: string[] = [];
  const build = vi.fn((bearer: string): RequestScope => {
    bearers.push(bearer);
    return authorizedScope(makeDeps(bearer), () => closes.push(bearer));
  });
  return { build, bearers, closes };
}

export function toolsCall(name: string, args: Record<string, unknown>, id = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

export const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '0.0.0' },
  },
});

export async function readRpc(res: Response): Promise<{
  result?: { content?: Array<{ type: string; text: string }>; isError?: boolean };
  error?: { code: number; message: string };
}> {
  const body = await res.text();
  if (!res.headers.get('content-type')?.includes('text/event-stream')) return JSON.parse(body);
  const data = body
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice('data: '.length)))
    .find((msg) => 'result' in msg || 'error' in msg);
  if (!data) throw new Error(`no JSON-RPC response in SSE body: ${body}`);
  return data;
}

/** Console and stream output as text; `format` inspects objects, so a secret in a structured entry shows. */
export function captureLogs(): string[] {
  const written: string[] = [];
  const record = (...args: unknown[]) => written.push(format(...args));
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation(record);
  }
  for (const stream of [process.stderr, process.stdout]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true));
  }
  return written;
}
