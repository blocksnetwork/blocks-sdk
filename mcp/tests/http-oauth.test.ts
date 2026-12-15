import { request, type IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { TaskInfo, TokenResult } from '@blocks-network/sdk';

const sdk = vi.hoisted(() => ({ create: vi.fn() }));

vi.mock('../src/server.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server.js')>();
  return { ...actual, createServer: vi.fn(actual.createServer) };
});

vi.mock('@blocks-network/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@blocks-network/sdk')>()),
  TaskClient: { create: sdk.create },
}));

import type { HostedTaskClientCache } from '../src/http-deps.js';
import { hostedMcpFromEnv, MCP_PATH } from '../src/http.js';
import { createServer } from '../src/server.js';
import type { CredentialLease } from '../src/task-client-cache.js';
import type { GrantSource } from '../src/oauth-grant.js';
import { makeFakeClient, makeFakeSession } from './helpers.js';
import { captureLogs, listen, MCP_HEADERS, readRpc, toolsCall, type TestListener } from './http-server.js';
import {
  BACKEND,
  EXCHANGE_URL,
  ISSUER,
  OAUTH_ENV,
  exchangeRoute,
  jwt,
  mcpAccessToken,
  stubBackend,
  type CapturedRequest,
} from './oauth-fixtures.js';

const METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;
const ORG_1 = '0190a000-0000-7000-8000-000000000001';
const ORG_2 = '0190a000-0000-7000-8000-000000000002';
const ORG_FROM_ENV = '0190a000-0000-7000-8000-0000000000ee';

let cache: HostedTaskClientCache | undefined;
let listener: TestListener | undefined;
let providerTokens: string[];

function fakeTaskClient() {
  const session = makeFakeSession({
    artifacts: [{ fileName: 'out.txt', mimeType: 'text/plain', data: new TextEncoder().encode('done') }],
  });
  return Object.assign(makeFakeClient({ session, task: { taskId: 't0', state: 'completed' } as TaskInfo }), {
    destroy: vi.fn(),
  });
}

async function startHosted(): Promise<string> {
  const hosted = hostedMcpFromEnv(OAUTH_ENV);
  cache = hosted.cache;
  listener = await listen(hosted.listener);
  return listener.url;
}

function post(url: string, headers: Record<string, string> = {}, body = toolsCall('list_tasks', {})) {
  return fetch(url, { method: 'POST', headers: { ...MCP_HEADERS, ...headers }, body });
}

function grantResponse(token: string) {
  return () => Response.json({ token, expiresIn: 60, userId: 'user_1' });
}

beforeEach(() => {
  vi.stubEnv('BLOCKS_BACKEND_URL', BACKEND);
  vi.stubEnv('BLOCKS_API_KEY', 'bk_from_env');
  vi.stubEnv('BLOCKS_ORG_ID', ORG_FROM_ENV);
  providerTokens = [];
  sdk.create.mockImplementation(async (options: { tokenProvider?: () => Promise<TokenResult> }) => {
    if (options.tokenProvider) providerTokens.push((await options.tokenProvider()).token);
    return fakeTaskClient();
  });
});

afterEach(async () => {
  await listener?.close();
  listener = undefined;
  cache?.destroyAll();
  cache = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('OAuth challenge on POST /mcp', () => {
  it('answers a call with no bearer with 401 and the resource_metadata challenge, calling nothing', async () => {
    const backend = stubBackend();
    const url = await startHosted();

    const res = await post(url);

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${METADATA_URL}"`);
    expect((await readRpc(res)).error).toEqual({ code: -32001, message: 'Unauthorized: sign in with OAuth.' });
    expect(backend.requests).toEqual([]);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it.each([
    ['an opaque string', 'not-a-token'],
    ['a payload that is not JSON', 'eyJhbGciOiJFZERTQSJ9.bm90LWpzb24.c2ln'],
    ['an expired MCP token', mcpAccessToken(-1)],
    ['a bk_ API key', 'bk_key_a'],
  ])('refuses %s locally with error="invalid_token" and no backend call', async (_label, bearer) => {
    const backend = stubBackend();
    const url = await startHosted();

    const res = await post(url, { Authorization: `Bearer ${bearer}` });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`,
    );
    expect((await readRpc(res)).error?.message).not.toContain('<API key>');
    expect(backend.requests).toEqual([]);
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it('tells a bk_ API key caller that this server takes OAuth tokens only, without asking for a key', async () => {
    stubBackend();
    const url = await startHosted();

    const res = await post(url, { Authorization: 'Bearer bk_key_a' });

    expect((await readRpc(res)).error?.message).toBe(
      'Unauthorized: this server accepts OAuth access tokens only. Sign in with OAuth; for an API key, run the stdio server locally: npx @blocks-network/mcp-server with BLOCKS_API_KEY set.',
    );
  });

  it('answers 401 invalid_token when the backend refuses the token, and runs no tool', async () => {
    stubBackend(exchangeRoute(() => Response.json({ error: 'gone', code: 'MCP_GRANT_NOT_FOUND' }, { status: 401 })));
    const url = await startHosted();

    const res = await post(url, { Authorization: `Bearer ${mcpAccessToken()}` });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`,
    );
    expect(res.headers.get('retry-after')).toBeNull();
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it('answers a refused token with 401 while its upload is still arriving', async () => {
    stubBackend(exchangeRoute(() => Response.json({ error: 'gone', code: 'MCP_GRANT_NOT_FOUND' }, { status: 401 })));
    const url = new URL(await startHosted());
    const upload = request(url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${mcpAccessToken()}`, 'Content-Length': String(1024 * 1024) },
    });
    try {
      const res = await new Promise<IncomingMessage>((resolve, reject) => {
        upload.on('response', resolve).on('error', reject);
        upload.write('x'.repeat(1024));
      });
      res.resume();

      expect(res.statusCode).toBe(401);
      expect(res.headers['www-authenticate']).toBe(`Bearer resource_metadata="${METADATA_URL}", error="invalid_token"`);
      expect(createServer).not.toHaveBeenCalled();
    } finally {
      upload.destroy();
    }
  });

});

describe('exchange outage: 503 with Retry-After, never 401', () => {
  it.each([
    ['a 500', () => new Response('boom', { status: 500 }), '5'],
    ['a 429 with its own Retry-After', () => new Response('slow down', { status: 429, headers: { 'Retry-After': '30' } }), '30'],
    ['a refused connection', () => Promise.reject(new TypeError('fetch failed')), '5'],
    ['a 200 with no token', () => Response.json({ expiresIn: 60 }), '5'],
    ['a 200 with no expiresIn', () => Response.json({ token: 'x.y.z' }), '5'],
    ['a 200 with expiresIn "60"', () => Response.json({ token: 'x.y.z', expiresIn: '60' }), '5'],
    ['a 200 with expiresIn 0', () => Response.json({ token: 'x.y.z', expiresIn: 0 }), '5'],
    ['a 429 asking for an hour', () => new Response('', { status: 429, headers: { 'Retry-After': '3600' } }), '60'],
    ['a 429 with no Retry-After', () => new Response('', { status: 429 }), '5'],
    ['a 429 with a date Retry-After', () => new Response('', { status: 429, headers: { 'Retry-After': 'Wed, 21 Oct 2026 07:28:00 GMT' } }), '5'],
  ])('answers %s from consumer-token with 503, and logs why without the token', async (_label, answer, retryAfter) => {
    const logs = captureLogs();
    stubBackend(exchangeRoute(answer));
    const url = await startHosted();
    const bearer = mcpAccessToken();

    const res = await post(url, { Authorization: `Bearer ${bearer}`, Origin: 'https://claude.ai' });
    const body = await res.text();

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe(retryAfter);
    expect(res.headers.get('access-control-expose-headers')).toContain('Retry-After');
    expect(res.headers.get('www-authenticate')).toBeNull();
    expect(sdk.create).not.toHaveBeenCalled();
    expect(logs.filter((line) => line.includes('MCP token exchange failed'))).toHaveLength(1);
    expect(logs.join('\n')).not.toContain(bearer);
    expect(body).not.toContain(bearer);
  });

  async function leaveDuringExchange() {
    let answer: (response: Response) => void = () => {};
    const backend = stubBackend(exchangeRoute(() => new Promise<Response>((resolve) => (answer = resolve))));
    const url = await startHosted();
    const leases: Array<CredentialLease<unknown, GrantSource>> = [];
    const acquire = cache!.acquire.bind(cache);
    vi.spyOn(cache!, 'acquire').mockImplementation((bearer) => {
      const lease = acquire(bearer);
      vi.spyOn(lease, 'release');
      leases.push(lease);
      return lease;
    });
    const call = post(url, { Authorization: `Bearer ${mcpAccessToken()}` }).catch(() => undefined);
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
    const grantAnswer = () => answer(grantResponse(jwt({ orgId: ORG_1 }))());
    return { lease: leases[0], call, grantAnswer };
  }

  function leave(): Promise<void> {
    const closing = listener!.close();
    listener = undefined;
    return closing;
  }

  it('builds no server when the exchange answers after the socket is gone but before its close event', async () => {
    const { lease, call, grantAnswer } = await leaveDuringExchange();

    // Answered in the same turn as close(), so before Node emits the socket's 'close' event.
    const closing = leave();
    grantAnswer();
    await lease.grant!.get();
    await vi.waitFor(() => expect(lease.release).toHaveBeenCalled());
    await Promise.all([closing, call]);

    expect(createServer).not.toHaveBeenCalled();
    expect(sdk.create).not.toHaveBeenCalled();
  });

});

describe('protected-resource metadata', () => {
  const EXPECTED = {
    resource: 'https://api.example.test/mcp',
    authorization_servers: ['https://api.example.test'],
    scopes_supported: ['blocks:mcp', 'offline_access'],
    bearer_methods_supported: ['header'],
  };

  it.each(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'])(
    'serves the section 3 document at %s, with the issuer as its only authorization server',
    async (path) => {
      stubBackend();
      const base = (await startHosted()).slice(0, -MCP_PATH.length);

      const res = await fetch(`${base}${path}`, { headers: { Origin: 'https://claude.ai' } });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/json');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(res.headers.get('cache-control')).toBe('public, max-age=300');
      const body = await res.json();
      expect(body).toEqual(EXPECTED);
      expect(body.authorization_servers[0]).toBe(new URL(body.resource).origin);
    },
  );

  it('answers HEAD with headers only and a browser preflight with GET allowed', async () => {
    stubBackend();
    const base = (await startHosted()).slice(0, -MCP_PATH.length);

    const head = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { method: 'HEAD' });
    const preflight = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://claude.ai', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'mcp-protocol-version' },
    });
    const postRes = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`, { method: 'POST' });

    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('mcp-protocol-version');
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
    expect(postRes.status).toBe(405);
  });
});

describe('hosted config without OAuth', () => {
  it('refuses to start: there is no mode that serves bearers without MCP_RESOURCE_URL', () => {
    expect(() => hostedMcpFromEnv({ BLOCKS_BACKEND_URL: BACKEND })).toThrow('--http needs MCP_RESOURCE_URL');
  });
});

describe('the user bearer stays inside the server and billing uses the grant org', () => {
  const ALL_TOOLS: Array<[string, Record<string, unknown>]> = [
    ['send_task', { agentName: 'echo', message: 'hi' }],
    ['get_task', { taskId: 't0' }],
    ['list_tasks', {}],
    ['cancel_task', { taskId: 't0' }],
    ['pause_task', { taskId: 't0' }],
    ['resume_task', { taskId: 't0' }],
    ['retry_task', { taskId: 't0' }],
    ['list_agents', {}],
    ['search_agent', { query: 'echo' }],
    ['get_agent_card', { agentName: 'echo' }],
    ['get_agent_status', { agentNames: ['echo'] }],
    ['connect_task', { taskId: 't0' }],
    ['download_artifact', { taskId: 't0', fileName: 'out.txt' }],
    ['check_balance', {}],
    ['request_topup', { amountUsd: 10 }],
  ];

  function registryAndBilling(url: URL): Response | undefined {
    if (url.pathname === '/api/v1/registry/agents' && url.searchParams.has('agentName')) {
      return Response.json({ agent: { agentName: 'echo', card: { io: { inputs: [] } }, billingMode: 'free' } });
    }
    if (url.pathname === '/api/v1/registry/agents') {
      return Response.json({ agents: [{ agentName: 'echo', onlineCount: 1 }], totalCount: 1, next: null });
    }
    if (url.pathname === '/api/v1/agent-status') return Response.json({ agents: { echo: { online: true } } });
    if (url.pathname.endsWith('/consumer/balance')) {
      return Response.json({ balance: '1.00', reservedBalance: '0.00', availableBalance: '1.00', updatedAt: '2026-12-10T00:00:00Z' });
    }
    if (url.pathname.endsWith('/consumer/topup')) {
      return Response.json({ checkoutUrl: 'https://checkout.example.test/s', sessionId: 'cs_1' });
    }
    return undefined;
  }

  it('sends the MCP token only to consumer-token and the grant everywhere else, over one run of every tool', async () => {
    const userToken = mcpAccessToken();
    const grant = jwt({ sub: 'user_1', orgId: ORG_1, oauthConsentId: 'consent_1' }, { alg: 'EdDSA' });
    const backend = stubBackend(exchangeRoute(grantResponse(grant)), registryAndBilling);
    const url = await startHosted();
    const client = new Client({ name: 'oauth-test', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${userToken}` } } }),
    );

    const { tools } = await client.listTools();
    const outputs: string[] = [];
    for (const [name, args] of ALL_TOOLS) {
      const result = await client.callTool({ name, arguments: args });
      outputs.push(JSON.stringify(result));
    }
    await client.close();

    expect(tools.map((t) => t.name).sort()).toEqual(ALL_TOOLS.map(([name]) => name).sort());
    const toBackend = (r: CapturedRequest) => r.url.startsWith(BACKEND);
    expect(backend.requests.every(toBackend)).toBe(true);
    const exchanges = backend.requests.filter((r) => r.url === EXCHANGE_URL);
    const others = backend.requests.filter((r) => r.url !== EXCHANGE_URL);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0].authorization).toBe(`Bearer ${userToken}`);
    expect(JSON.parse(exchanges[0].body ?? '{}')).not.toHaveProperty('apiKey');
    expect(others.length).toBeGreaterThanOrEqual(5);
    expect(others.map((r) => r.authorization)).toEqual(others.map(() => `Bearer ${grant}`));
    expect(providerTokens.length).toBeGreaterThan(0);
    expect(new Set(providerTokens)).toEqual(new Set([grant]));
    expect(sdk.create.mock.calls.every(([options]) => !('apiKey' in options))).toBe(true);

    const billing = others.filter((r) => r.url.includes('/api/v1/billing/'));
    expect(billing.map((r) => new URL(r.url).pathname)).toEqual([
      `/api/v1/billing/${ORG_1}/consumer/balance`,
      `/api/v1/billing/${ORG_1}/consumer/topup`,
    ]);
    for (const output of outputs) {
      expect(output).not.toContain(userToken);
      expect(output).not.toContain(grant);
    }
  });

  it('creates a free and a paid TaskClient from the grant, each for the agent that bills that way', async () => {
    const grant = jwt({ sub: 'user_1', orgId: ORG_1 }, { alg: 'EdDSA' });
    stubBackend(exchangeRoute(grantResponse(grant)), (url) => {
      if (url.pathname !== '/api/v1/registry/agents') return undefined;
      const agentName = url.searchParams.get('agentName');
      const billingMode = agentName === 'paid_echo' ? 'paid' : 'free';
      return Response.json({ agent: { agentName, card: { io: { inputs: [] } }, billingMode } });
    });
    const url = await startHosted();
    const bearer = mcpAccessToken();

    const outputs = [];
    for (const agentName of ['free_echo', 'paid_echo']) {
      outputs.push(await callTool(url, bearer, 'send_task', { agentName, message: 'hi' }));
    }

    expect(outputs.every((o) => o.startsWith('200 ') && !o.includes('"isError":true'))).toBe(true);
    const created = (billingMode: string) =>
      [expect.objectContaining({ billingMode, tokenProvider: expect.any(Function), onAuthError: expect.any(Function) })];
    expect(sdk.create.mock.calls).toEqual([created('free'), created('paid')]);
    expect(new Set(providerTokens)).toEqual(new Set([grant]));
  });

  it('keeps two signed-in users apart: each bearer gets its own exchange, grant and billing org', async () => {
    const users = [
      { bearer: mcpAccessToken(900, { sub: 'user_a' }), grant: jwt({ sub: 'user_a', orgId: ORG_1 }, { alg: 'EdDSA' }), org: ORG_1 },
      { bearer: mcpAccessToken(900, { sub: 'user_b' }), grant: jwt({ sub: 'user_b', orgId: ORG_2 }, { alg: 'EdDSA' }), org: ORG_2 },
    ];
    const grantFor = async (authorization: string | null) => {
      const user = users.find((u) => authorization === `Bearer ${u.bearer}`);
      // Long enough that the two users' exchanges overlap.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return user ? Response.json({ token: user.grant, expiresIn: 60 }) : new Response('unknown bearer', { status: 401 });
    };
    const backend = stubBackend(
      (url, request) => (url.href === EXCHANGE_URL ? grantFor(request.authorization) : undefined),
      registryAndBilling,
    );
    const url = await startHosted();

    const calls = Array.from({ length: 10 }, (_, i) => ({
      user: users[i % 2],
      tool: Math.floor(i / 2) % 2 === 0 ? 'check_balance' : 'list_tasks',
    }));
    const outputs = await Promise.all(calls.map(({ user, tool }) => callTool(url, user.bearer, tool, {})));

    expect(outputs.every((o) => o.startsWith('200 ') && !o.includes('"isError":true'))).toBe(true);
    const exchanges = backend.requests.filter((r) => r.url === EXCHANGE_URL);
    expect(exchanges.map((r) => r.authorization).sort()).toEqual(users.map((u) => `Bearer ${u.bearer}`).sort());
    const billing = backend.requests.filter((r) => r.url.includes('/api/v1/billing/'));
    expect(billing).toHaveLength(6);
    for (const user of users) {
      const own = billing.filter((r) => r.authorization === `Bearer ${user.grant}`);
      expect(own.map((r) => new URL(r.url).pathname)).toEqual(Array(3).fill(`/api/v1/billing/${user.org}/consumer/balance`));
    }
    expect(providerTokens.sort()).toEqual(users.map((u) => u.grant).sort());
  });

  async function callTool(url: string, bearer: string, name: string, args: Record<string, unknown>): Promise<string> {
    const res = await post(url, { Authorization: `Bearer ${bearer}` }, toolsCall(name, args));
    return `${res.status} ${await res.text()}`;
  }

  it('names neither token in a failing direct-HTTP tool, even when the backend echoes the header, or in any log line', async () => {
    const logs = captureLogs();
    const userToken = mcpAccessToken();
    const grant = jwt({ sub: 'user_1', orgId: ORG_1 }, { alg: 'EdDSA' });
    // Every failure body echoes the request's Authorization header, the worst a backend could do.
    stubBackend(exchangeRoute(grantResponse(grant)), (url, request) => {
      const echo = `forbidden for ${request.authorization}`;
      if (url.pathname === '/api/v1/agent-status') return Response.json({ message: echo }, { status: 500 });
      return Response.json({ message: echo, error: echo }, { status: 403 });
    });
    const url = await startHosted();

    const outputs = [];
    for (const [name, args] of [
      ['list_agents', {}],
      ['search_agent', { query: 'echo' }],
      ['get_agent_card', { agentName: 'echo' }],
      ['get_agent_status', { agentNames: ['echo'] }],
      ['check_balance', {}],
      ['request_topup', { amountUsd: 10 }],
      ['send_task', { agentName: 'echo', message: 'hi' }],
    ] as const) {
      outputs.push(await callTool(url, userToken, name, args));
    }

    expect(outputs.every((o) => o.startsWith('200 ') && o.includes('"isError":true'))).toBe(true);
    expect(outputs.filter((o) => o.includes('[redacted]')).length).toBeGreaterThan(0);
    for (const text of [...outputs, ...logs]) {
      expect(text).not.toContain(userToken);
      expect(text).not.toContain(grant);
    }
  });
});
