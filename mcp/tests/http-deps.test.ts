import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const billing = vi.hoisted(() => ({ getConsumerBalance: vi.fn() }));

vi.mock('../src/billing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/billing.js')>()),
  getConsumerBalance: billing.getConsumerBalance,
}));

import {
  createHttpRequestScopeBuilder,
  createTaskClientCache,
  parseBillingTools,
  parseHttpMaxFileBytes,
  parseTaskClientCacheConfig,
} from '../src/http-deps.js';
import { checkBalance } from '../src/tools.js';
import { BACKEND, EXCHANGE_URL, jwt, mcpAccessToken, stubBackend } from './oauth-fixtures.js';

const ORG_FROM_ENV = '0190a000-0000-7000-8000-0000000000ee';

function exchangeByBearer(grants: Record<string, string>) {
  return stubBackend((url, request) => {
    if (url.href !== EXCHANGE_URL) return undefined;
    const grant = grants[request.authorization?.replace(/^Bearer /, '') ?? ''];
    return grant ? Response.json({ token: grant, expiresIn: 60 }) : new Response('unknown', { status: 401 });
  });
}

let cache: ReturnType<typeof createTaskClientCache>;
let buildScope: ReturnType<typeof createHttpRequestScopeBuilder>;

beforeEach(() => {
  vi.stubEnv('BLOCKS_API_KEY', 'bk_from_env');
  vi.stubEnv('BLOCKS_ORG_ID', ORG_FROM_ENV);
  vi.stubEnv('BLOCKS_BACKEND_URL', BACKEND);
  billing.getConsumerBalance.mockResolvedValue({ balance: '1.00' });
  cache = createTaskClientCache({ maxEntries: 500, idleTtlMs: 600_000 });
  buildScope = createHttpRequestScopeBuilder(cache);
});

afterEach(async () => {
  cache.destroyAll();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('http request scopes over the per-credential cache', () => {
  it.each([
    ['a grant with no orgId claim', jwt({ sub: 'user_1' })],
    ['a grant whose orgId is not a UUID', jwt({ orgId: '../other-org' })],
    ['a grant whose payload is not JSON', 'aaa.bm90IGpzb24.ccc'],
  ])('refuses billing when the exchange returns %s, never falling back to BLOCKS_ORG_ID', async (_label, grant) => {
    const bearer = mcpAccessToken();
    exchangeByBearer({ [bearer]: grant });
    const { deps } = buildScope(bearer);

    await expect(checkBalance({}, deps)).rejects.toThrow('The credential is not bound to an org.');
    expect(billing.getConsumerBalance).not.toHaveBeenCalled();
  });

  it('refuses every local file operation', () => {
    const { deps } = buildScope(mcpAccessToken());

    expect(() => deps.validateFilePath('report.pdf')).toThrow(/not available/);
    expect(() => deps.resolveSavePath('out.bin')).toThrow(/not available/);
    expect(() => deps.writeFile('out.bin', new Uint8Array([1]))).toThrow(/not available/);
    expect(() => deps.fileSize('/etc/passwd')).toThrow(/not available/);
    expect(() => deps.filePartFromPath('/etc/passwd', { partId: 'file' })).toThrow(/not available/);
  });
});

describe('parseTaskClientCacheConfig', () => {
  it('defaults to 500 entries and a 10 minute idle TTL', () => {
    expect(parseTaskClientCacheConfig({})).toEqual({ maxEntries: 500, idleTtlMs: 600_000 });
  });

  it('reads both limits from the environment', () => {
    expect(
      parseTaskClientCacheConfig({ MCP_TASK_CLIENT_CACHE_MAX: '1', MCP_TASK_CLIENT_IDLE_TTL_MS: '30000' }),
    ).toEqual({ maxEntries: 1, idleTtlMs: 30_000 });
  });

  it.each(['0', '-5', '1.5', 'ten', '9007199254740993'])('fails fast on MCP_TASK_CLIENT_CACHE_MAX=%s', (raw) => {
    expect(() => parseTaskClientCacheConfig({ MCP_TASK_CLIENT_CACHE_MAX: raw })).toThrow(
      /MCP_TASK_CLIENT_CACHE_MAX must be a positive integer/,
    );
  });
});

describe('parseHttpMaxFileBytes', () => {
  it('defaults to 10 MiB', () => {
    expect(parseHttpMaxFileBytes({}, 25 * 1024 * 1024)).toBe(10_485_760);
  });

  it('reads the cap from the environment, up to the SDK upload limit', () => {
    expect(parseHttpMaxFileBytes({ MCP_HTTP_MAX_FILE_BYTES: '2048' }, 4096)).toBe(2048);
    expect(parseHttpMaxFileBytes({ MCP_HTTP_MAX_FILE_BYTES: '4096' }, 4096)).toBe(4096);
  });

  it('fails fast on a cap over the SDK upload limit', () => {
    expect(() => parseHttpMaxFileBytes({ MCP_HTTP_MAX_FILE_BYTES: '4097' }, 4096)).toThrow(
      'MCP_HTTP_MAX_FILE_BYTES must be at most the SDK upload limit of 4096 bytes, got 4097.',
    );
  });
});

describe('parseBillingTools', () => {
  it.each([
    ['unset', {}],
    ['blank', { MCP_BILLING_TOOLS: ' ' }],
    ['"true"', { MCP_BILLING_TOOLS: 'true' }],
  ])('lists the billing tools when %s', (_name, env) => {
    expect(parseBillingTools(env)).toBe(true);
  });

  it('leaves them out on "false"', () => {
    expect(parseBillingTools({ MCP_BILLING_TOOLS: 'false' })).toBe(false);
  });

  it.each(['0', 'no', 'FALSE', 'off'])('fails fast on MCP_BILLING_TOOLS=%s', (raw) => {
    expect(() => parseBillingTools({ MCP_BILLING_TOOLS: raw })).toThrow(
      `MCP_BILLING_TOOLS must be "true" or "false", got "${raw}".`,
    );
  });
});
