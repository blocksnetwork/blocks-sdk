import {
  createServer as createNodeServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { createServer } from './server.js';
import {
  createHttpRequestScopeBuilder,
  createTaskClientCache,
  parseHttpMaxFileBytes,
  parseShutdownGraceMs,
  parseBillingTools,
  parseTaskClientCacheConfig,
  type HostedTaskClientCache,
  type RequestScope,
} from './http-deps.js';
import { DEFAULT_HTTP_MAX_FILE_BYTES, requestBodyLimitFor } from './hosted-files.js';
import { DEFAULT_RETRY_AFTER_SECONDS, GrantRefusedError, GrantUnavailableError } from './oauth-grant.js';
import {
  bearerChallenge,
  classifyBearer,
  parseOAuthResourceConfig,
  protectedResourceMetadata,
  type OAuthResourceConfig,
} from './oauth-resource.js';

export const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8080;
// Above the 60 s upstream keepalive of nginx ingress, so the proxy never reuses a socket Node already closed.
const KEEP_ALIVE_TIMEOUT_MS = 65_000;

const DEFAULT_ALLOW_HEADERS =
  'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID';

// Bearer-only endpoint: no cookie is ever read, so `*` without credentials is safe.
const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': DEFAULT_ALLOW_HEADERS,
  'Access-Control-Expose-Headers': 'WWW-Authenticate, Retry-After',
  'Access-Control-Max-Age': '86400',
};

const METADATA_CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': DEFAULT_ALLOW_HEADERS,
  'Access-Control-Max-Age': '86400',
};
const METADATA_CACHE_CONTROL = 'public, max-age=300';

export type BuildRequestScope = (bearer: string) => RequestScope;

export interface HttpListenConfig {
  host: string;
  port: number;
}

export function parseHttpListenConfig(env: NodeJS.ProcessEnv): HttpListenConfig {
  const host = env.HOST?.trim() || DEFAULT_HOST;
  const rawPort = env.PORT?.trim();
  if (!rawPort) return { host, port: DEFAULT_PORT };
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || port > 65535) {
    throw new Error(`PORT must be an integer from 0 to 65535, got "${rawPort}".`);
  }
  return { host, port };
}

function readBearer(header: string | undefined): string | undefined {
  return /^Bearer +(\S+) *$/i.exec(header ?? '')?.[1];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sendRpcError(res: ServerResponse, status: number, code: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

export interface McpListenerOptions {
  maxRequestBodyBytes?: number;
  oauth: OAuthResourceConfig;
}

function setCorsHeaders(res: ServerResponse, req: IncomingMessage, headers: Record<string, string>): void {
  for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
  const requested = req.headers['access-control-request-headers'];
  if (req.method === 'OPTIONS' && requested) res.setHeader('Access-Control-Allow-Headers', requested);
}

function serveResourceMetadata(req: IncomingMessage, res: ServerResponse, oauth: OAuthResourceConfig): void {
  setCorsHeaders(res, req, METADATA_CORS_HEADERS);
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD, OPTIONS');
    sendRpcError(res, 405, -32000, 'Method not allowed.');
    return;
  }
  const body = JSON.stringify(protectedResourceMetadata(oauth));
  res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': METADATA_CACHE_CONTROL });
  res.end(req.method === 'HEAD' ? undefined : body);
}

type UnauthorizedReason = 'noBearer' | 'invalidToken' | 'apiKey';

const UNAUTHORIZED_MESSAGES: Record<UnauthorizedReason, string> = {
  noBearer: 'Unauthorized: sign in with OAuth.',
  invalidToken: 'Unauthorized: the access token was not accepted. Sign in again.',
  apiKey: 'Unauthorized: this server accepts OAuth access tokens only. Sign in with OAuth; for an API key, run the stdio server locally: npx @blocks-network/mcp-server with BLOCKS_API_KEY set.',
};

function sendUnauthorized(res: ServerResponse, oauth: OAuthResourceConfig, reason: UnauthorizedReason): void {
  res.setHeader('WWW-Authenticate', bearerChallenge(oauth, reason !== 'noBearer'));
  sendRpcError(res, 401, -32001, UNAUTHORIZED_MESSAGES[reason]);
}

function sendAuthorizeFailure(res: ServerResponse, err: unknown, oauth: OAuthResourceConfig): void {
  if (err instanceof GrantRefusedError) {
    sendUnauthorized(res, oauth, 'invalidToken');
    return;
  }
  const retryAfter = err instanceof GrantUnavailableError ? err.retryAfterSeconds : DEFAULT_RETRY_AFTER_SECONDS;
  if (!(err instanceof GrantUnavailableError)) console.warn('MCP token exchange failed:', errorMessage(err));
  res.setHeader('Retry-After', String(retryAfter));
  sendRpcError(res, 503, -32000, 'The sign-in service is unavailable. Retry shortly.');
}

async function serveMcpPost(
  req: IncomingMessage,
  res: ServerResponse,
  bearer: string,
  buildScope: BuildRequestScope,
  { maxRequestBodySize, oauth }: { maxRequestBodySize: number; oauth: OAuthResourceConfig },
): Promise<void> {
  const scope = buildScope(bearer);
  let server: McpServer | undefined;
  let closed = false;
  res.on('close', () => {
    closed = true;
    server?.close().catch(() => {});
    scope.close();
  });
  // Before the body is read, so a refused or unexchangeable token costs no upload.
  try {
    await scope.authorize();
  } catch (err) {
    sendAuthorizeFailure(res, err, oauth);
    return;
  }
  // 'close' lags socket destruction by a loop phase (http-oauth.test.ts, "socket is gone").
  if (closed || req.socket.destroyed) return;
  server = createServer(scope.deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, maxRequestBodySize });
  const send = transport.send.bind(transport);
  // Tokens are base64url, so replacing one inside serialized JSON keeps it valid.
  transport.send = (message, options) => send(JSON.parse(scope.redact(JSON.stringify(message))), options);
  // The transport reports client mistakes (406, 415, bad JSON) here too, so this is not error level.
  transport.onerror = (err) => console.warn('MCP transport error:', errorMessage(err));
  await server.connect(transport);
  await transport.handleRequest(req, res);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  buildScope: BuildRequestScope,
  { maxRequestBodyBytes, oauth }: { maxRequestBodyBytes: number; oauth: OAuthResourceConfig },
): Promise<void> {
  const pathname = (req.url ?? '/').split('?', 1)[0];
  if (pathname === HEALTH_PATH && (req.method === 'GET' || req.method === 'HEAD')) {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    return;
  }
  if (oauth.metadataPaths.includes(pathname)) {
    serveResourceMetadata(req, res, oauth);
    return;
  }
  if (pathname !== MCP_PATH) {
    sendRpcError(res, 404, -32000, 'Not found.');
    return;
  }
  setCorsHeaders(res, req, CORS_HEADERS);

  if (req.method === 'OPTIONS') {
    res.writeHead(204).end();
    return;
  }
  // Stateless: no standalone SSE stream (GET) and no session to delete (DELETE).
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    sendRpcError(res, 405, -32000, 'Method not allowed.');
    return;
  }
  const bearer = readBearer(req.headers.authorization);
  if (!bearer) {
    sendUnauthorized(res, oauth, 'noBearer');
    return;
  }
  const kind = classifyBearer(bearer);
  if (kind !== 'mcpToken') {
    sendUnauthorized(res, oauth, kind === 'apiKey' ? 'apiKey' : 'invalidToken');
    return;
  }
  await serveMcpPost(req, res, bearer, buildScope, { maxRequestBodySize: maxRequestBodyBytes, oauth });
}

export function createMcpRequestListener(
  buildScope: BuildRequestScope,
  { maxRequestBodyBytes = requestBodyLimitFor(DEFAULT_HTTP_MAX_FILE_BYTES), oauth }: McpListenerOptions,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    handleRequest(req, res, buildScope, { maxRequestBodyBytes, oauth }).catch((err) => {
      console.error('MCP request failed:', errorMessage(err));
      if (!res.headersSent) sendRpcError(res, 500, -32603, 'Internal server error.');
      else res.end();
    });
  };
}

export function createHostedMcpListener(
  cache: HostedTaskClientCache,
  maxFileBytes: number,
  oauth: OAuthResourceConfig,
  billingTools = true,
): (req: IncomingMessage, res: ServerResponse) => void {
  return createMcpRequestListener(createHttpRequestScopeBuilder(cache, maxFileBytes, billingTools), {
    maxRequestBodyBytes: requestBodyLimitFor(maxFileBytes),
    oauth,
  });
}

export function createHttpServer(listener: RequestListener): Server {
  const server = createNodeServer(listener);
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000;
  return server;
}

export interface HostedMcpFromEnv {
  listener: (req: IncomingMessage, res: ServerResponse) => void;
  cache: HostedTaskClientCache;
  oauth: OAuthResourceConfig;
  billingTools: boolean;
}

/** Every hosted env setting except the listen address and shutdown grace; throws on an invalid one. */
export function hostedMcpFromEnv(env: NodeJS.ProcessEnv): HostedMcpFromEnv {
  const maxFileBytes = parseHttpMaxFileBytes(env);
  const oauth = parseOAuthResourceConfig(env, MCP_PATH);
  const billingTools = parseBillingTools(env);
  const cache = createTaskClientCache(parseTaskClientCacheConfig(env));
  return { listener: createHostedMcpListener(cache, maxFileBytes, oauth, billingTools), cache, oauth, billingTools };
}

export async function runHttp(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { host, port } = parseHttpListenConfig(env);
  const shutdownGraceMs = parseShutdownGraceMs(env);
  const { listener, cache, oauth, billingTools } = hostedMcpFromEnv(env);
  const server = createHttpServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', (err) => console.error('MCP http server error:', errorMessage(err)));
  const bound = server.address() as AddressInfo;
  const urlHost = host.includes(':') ? `[${host}]` : host;
  console.error(`Blocks MCP server listening on http://${urlHost}:${bound.port}${MCP_PATH}`);
  console.error(`OAuth sign-in on for resource ${oauth.resource}`);
  if (!billingTools) console.error('Billing tools off: check_balance and request_topup are not listed');
  let stopping = false;
  // In-flight calls get a grace period; closing their sockets then runs each request's teardown.
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    server.close(() => {
      cache.destroyAll();
      process.exit(0);
    });
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), shutdownGraceMs).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
