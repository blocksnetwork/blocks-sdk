import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TaskInfo } from '@blocks-network/sdk';
import { createHttpServer, parseHttpListenConfig } from '../src/http.js';
import { makeFakeClient, makeFakeDeps, pendingSession } from './helpers.js';
import {
  authorizedScope,
  captureLogs,
  INITIALIZE,
  MCP_HEADERS,
  readRpc,
  recordingScopes,
  startListener,
  testOAuth,
  toolsCall,
  type TestListener,
} from './http-server.js';
import { mcpAccessToken } from './oauth-fixtures.js';

const TOKEN_A = mcpAccessToken(900, { sub: 'user_a' });
const TOKEN_B = mcpAccessToken(900, { sub: 'user_b' });

let listener: TestListener | undefined;

afterEach(async () => {
  await listener?.close();
  listener = undefined;
  vi.unstubAllEnvs();
});

describe('http mode: Streamable HTTP with an MCP access token', () => {
  it('issues no Mcp-Session-Id and serves a call with no prior initialize on the same server', async () => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);

    const init = await fetch(listener.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN_A}` },
      body: INITIALIZE,
    });
    const call = await fetch(listener.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN_A}` },
      body: toolsCall('get_task', { taskId: 't0' }),
    });

    expect(init.status).toBe(200);
    expect(init.headers.get('mcp-session-id')).toBeNull();
    expect((await readRpc(init)).result).toBeDefined();
    expect(call.headers.get('mcp-session-id')).toBeNull();
    expect((await readRpc(call)).result?.isError).toBeFalsy();
  });

  it('tears down each request scope once its response closes', async () => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);

    for (const bearer of [TOKEN_A, TOKEN_B]) {
      const res = await fetch(listener.url, {
        method: 'POST',
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${bearer}` },
        body: toolsCall('get_task', { taskId: 't0' }),
      });
      await res.text();
    }

    await vi.waitFor(() => expect(scopes.closes.sort()).toEqual([TOKEN_A, TOKEN_B].sort()));
  });
});

describe('http mode: authentication', () => {
  beforeEach(() => {
    vi.stubEnv('BLOCKS_API_KEY', 'bk_from_env');
    vi.stubEnv('BLOCKS_ORG_ID', 'org_from_env');
  });

  it.each([
    ['only a dashboard session cookie', { Cookie: 'better-auth.session_token=valid.session.cookie' }],
  ])('answers 401 to %s, even with credentials in the environment', async (_label, headers) => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);

    const res = await fetch(listener.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, ...headers },
      body: toolsCall('list_tasks', {}),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${testOAuth().metadataUrl}"`);
    expect((await readRpc(res)).error?.code).toBe(-32001);
    expect(scopes.build).not.toHaveBeenCalled();
  });
});

describe('http mode: methods, paths and CORS', () => {
  it('answers a browser preflight from claude.ai with * and no credentials', async () => {
    listener = await startListener(recordingScopes().build);

    const res = await fetch(listener.url, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://claude.ai',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type, mcp-protocol-version',
      },
    });

    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
    const allowed = res.headers.get('access-control-allow-headers')?.toLowerCase() ?? '';
    for (const header of ['authorization', 'content-type', 'mcp-protocol-version']) {
      expect(allowed).toContain(header);
    }
    expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
  });

  it('answers 404 to an unparseable request target without a 500', async () => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);
    const { port } = new URL(listener.url);

    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, method: 'POST', path: '//' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });

    expect(status).toBe(404);
    expect(scopes.build).not.toHaveBeenCalled();
  });

  it('lets a browser read the 401 challenge', async () => {
    listener = await startListener(recordingScopes().build);

    const res = await fetch(listener.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Origin: 'https://claude.ai' },
      body: toolsCall('list_tasks', {}),
    });

    expect(res.status).toBe(401);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-expose-headers')).toContain('WWW-Authenticate');
  });

  it.each(['GET', 'DELETE'])('answers %s /mcp with 405 and the allowed methods', async (method) => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);

    const res = await fetch(listener.url, {
      method,
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${TOKEN_A}` },
    });

    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST, OPTIONS');
    expect(scopes.build).not.toHaveBeenCalled();
  });

  it.each(['GET', 'HEAD'])('answers a %s probe at /healthz with 200, without a bearer or a request scope', async (method) => {
    const scopes = recordingScopes();
    listener = await startListener(scopes.build);

    const res = await fetch(listener.url.replace('/mcp', '/healthz'), { method });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(method === 'GET' ? 'ok' : '');
    expect(scopes.build).not.toHaveBeenCalled();
  });
});

describe('http mode: request body limit', () => {
  const LIMIT = 4096;

  function listTasksBodyOf(bytes: number): string {
    const empty = toolsCall('list_tasks', { state: '' });
    return toolsCall('list_tasks', { state: 'x'.repeat(bytes - Buffer.byteLength(empty)) });
  }

  async function serveWithLimit() {
    const { deps, client } = makeFakeDeps();
    listener = await startListener(recordingScopes(() => deps).build, { maxRequestBodyBytes: LIMIT });
    return client as ReturnType<typeof makeFakeClient>;
  }

  it('serves a body of exactly the limit', async () => {
    const client = await serveWithLimit();

    const res = await fetch(listener!.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN_A}` },
      body: listTasksBodyOf(LIMIT),
    });

    expect(res.status).toBe(200);
    expect((await readRpc(res)).result?.isError).toBeFalsy();
    expect(client.listTasksMock).toHaveBeenCalledTimes(1);
  });

  it('answers 413 to a body one byte over the limit, and the tool never runs', async () => {
    const client = await serveWithLimit();

    const res = await fetch(listener!.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN_A}` },
      body: listTasksBodyOf(LIMIT + 1),
    });

    expect(res.status).toBe(413);
    expect((await readRpc(res)).error?.message).toBe(`Payload Too Large: Request body must not exceed ${LIMIT} bytes`);
    expect(client.listTasksMock).not.toHaveBeenCalled();
  });
});

describe('http mode: concurrency', () => {
  it('answers 50 concurrent calls from 2 bearers each with its own caller data and its own server', async () => {
    const scopes = recordingScopes((bearer) => {
      const client = makeFakeClient();
      client.getTaskMock.mockImplementation(async (taskId: string) => {
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
        return { taskId, state: 'running', agentName: bearer } as TaskInfo;
      });
      return makeFakeDeps({ client, apiKey: bearer }).deps;
    });
    listener = await startListener(scopes.build);
    const url = listener.url;

    const calls = Array.from({ length: 50 }, (_, i) => {
      const bearer = i % 2 === 0 ? TOKEN_A : TOKEN_B;
      const taskId = `task_${i}`;
      return fetch(url, {
        method: 'POST',
        headers: { ...MCP_HEADERS, Authorization: `Bearer ${bearer}` },
        // Every request reuses JSON-RPC id 1, as independent clients do.
        body: toolsCall('get_task', { taskId }, 1),
      }).then(async (res) => ({ bearer, taskId, rpc: await readRpc(res) }));
    });
    const responses = await Promise.all(calls);

    for (const { bearer, taskId, rpc } of responses) {
      const task = JSON.parse(rpc.result?.content?.[0]?.text ?? '{}');
      expect(task).toMatchObject({ taskId, agentName: bearer });
    }
    expect(scopes.build).toHaveBeenCalledTimes(50);
    expect(scopes.bearers.filter((b) => b === TOKEN_A)).toHaveLength(25);
  });
});

describe('http mode: a caller that disconnects', () => {
  it.each([
    ['send_task', { agentName: 'echo', message: 'hi' }, 'sendMessageMock'],
    ['connect_task', { taskId: 't1' }, 'connectMock'],
  ] as const)('closes the running %s session', async (tool, args, opened) => {
    const { session } = pendingSession();
    const client = makeFakeClient({ session });
    listener = await startListener(() => authorizedScope(makeFakeDeps({ client }).deps));
    const caller = new AbortController();

    const call = fetch(listener.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${TOKEN_A}` },
      body: toolsCall(tool, args),
      signal: caller.signal,
    })
      .then((res) => res.text())
      .catch(() => {});
    await vi.waitFor(() => expect(client[opened]).toHaveBeenCalled());
    caller.abort();
    await call;

    await vi.waitFor(() => expect(session.closeMock).toHaveBeenCalled());
  });
});

describe('http mode: logs', () => {
  const CANARY = mcpAccessToken(900, { sub: 'canary_7f3a9c' });
  const API_KEY_CANARY = 'bk_canary_7f3a9c';

  it('never writes the bearer to a log on success, tool-error, auth-error and transport-error paths', async () => {
    const written = captureLogs();

    const failing = makeFakeDeps().deps;
    failing.getTaskClient = vi.fn().mockRejectedValue(new Error('backend unavailable'));
    let n = 0;
    listener = await startListener((bearer) => {
      n += 1;
      if (n === 3) throw new Error('scope build failed');
      return authorizedScope(n === 2 ? failing : makeFakeDeps({ apiKey: bearer }).deps);
    });
    const post = async (headers: Record<string, string>, body = toolsCall('get_task', { taskId: 't0' })) => {
      const res = await fetch(listener!.url, { method: 'POST', headers, body });
      return { status: res.status, body: await res.text() };
    };

    const outcomes: Array<{ status: number; body: string }> = [];
    try {
      outcomes.push(await post({ ...MCP_HEADERS, Authorization: `Bearer ${CANARY}` }));
      outcomes.push(await post({ ...MCP_HEADERS, Authorization: `Bearer ${CANARY}` }));
      outcomes.push(await post({ ...MCP_HEADERS, Authorization: `Bearer ${CANARY}` }));
      outcomes.push(await post({ ...MCP_HEADERS, Authorization: `Basic ${CANARY}` }));
      outcomes.push(await post({ ...MCP_HEADERS, Authorization: `Bearer ${API_KEY_CANARY}` }));
      outcomes.push(await post({ 'Content-Type': 'application/json', Authorization: `Bearer ${CANARY}` }));
      outcomes.push(
        await post({ ...MCP_HEADERS, Authorization: `Bearer ${CANARY}` }, `{"broken": "${CANARY}"`),
      );
    } finally {
      vi.restoreAllMocks();
    }

    expect(outcomes.map((o) => o.status)).toEqual([200, 200, 500, 401, 401, 406, 400]);
    expect(outcomes[0].body).not.toContain('"isError":true');
    expect(outcomes[1].body).toContain('"isError":true');

    expect(written.some((line) => line.includes('MCP transport error'))).toBe(true);
    expect(written.some((line) => line.includes('MCP request failed'))).toBe(true);
    expect(written.filter((line) => line.includes(CANARY) || line.includes(API_KEY_CANARY))).toEqual([]);
  });
});

describe('createHttpServer', () => {
  it("outlasts a proxy's 60 s upstream keepalive, and waits longer still for headers", () => {
    const server = createHttpServer(() => {});
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBeGreaterThan(server.keepAliveTimeout);
  });
});

describe('parseHttpListenConfig', () => {
  it.each([
    [{ PORT: '3100', HOST: '0.0.0.0' }, { host: '0.0.0.0', port: 3100 }],
    [{}, { host: '127.0.0.1', port: 8080 }],
    [{ PORT: '', HOST: '  ' }, { host: '127.0.0.1', port: 8080 }],
  ])('reads %j as %j', (env, expected) => {
    expect(parseHttpListenConfig(env)).toEqual(expected);
  });

  it.each(['abc', '-1', '80.5', '65536', '1e3'])('rejects PORT=%s', (raw) => {
    expect(() => parseHttpListenConfig({ PORT: raw })).toThrow(/PORT must be an integer/);
  });
});
