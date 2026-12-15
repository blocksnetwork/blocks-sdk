import { vi } from 'vitest';

export const RESOURCE = 'https://api.example.test/mcp';
export const ISSUER = 'https://api.example.test';
export const BACKEND = 'http://backend.internal:3001';
export const EXCHANGE_URL = `${BACKEND}/api/v1/auth/agent/consumer-token`;
export const OAUTH_ENV = { MCP_RESOURCE_URL: RESOURCE, BLOCKS_BACKEND_URL: BACKEND };

export function jwt(claims: Record<string, unknown>, header: Record<string, unknown> = { alg: 'EdDSA', typ: 'at+jwt' }): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${part(header)}.${part(claims)}.c2lnbmF0dXJl`;
}

export function mcpAccessToken(expiresInSeconds = 900, extra: Record<string, unknown> = {}): string {
  return jwt({ aud: RESOURCE, scope: 'blocks:mcp', exp: Math.floor(Date.now() / 1000) + expiresInSeconds, ...extra });
}

export interface CapturedRequest {
  url: string;
  method: string;
  authorization: string | null;
  body: string | undefined;
}

type Route = (url: URL, request: CapturedRequest) => Response | Promise<Response> | undefined;

const realFetch = globalThis.fetch;
const TEST_LISTENER_HOST = '127.0.0.1';

/** Records the server's outbound requests; the test's own calls to its 127.0.0.1 listener pass through. */
export function stubBackend(...routes: Route[]) {
  const requests: CapturedRequest[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).hostname === TEST_LISTENER_HOST) return realFetch(input, init);
    const request: CapturedRequest = {
      url,
      method: init?.method ?? 'GET',
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? init.body : undefined,
    };
    requests.push(request);
    for (const route of routes) {
      const response = await route(new URL(url), request);
      if (response) return response;
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { requests, fetchMock };
}

export function exchangeRoute(answer: () => Response | Promise<Response>): Route {
  return (url) => (url.href === EXCHANGE_URL ? answer() : undefined);
}

export function grantEveryToken(grant = jwt({ sub: 'user_1', orgId: '0190a000-0000-7000-8000-000000000001' })): Route {
  return exchangeRoute(() => Response.json({ token: grant, expiresIn: 60, userId: 'user_1' }));
}
