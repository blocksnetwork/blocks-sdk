import { describe, expect, it } from 'vitest';

import { MCP_PATH } from '../src/http.js';
import { classifyBearer, parseOAuthResourceConfig } from '../src/oauth-resource.js';
import { jwt } from './oauth-fixtures.js';

const BACKEND_ENV = { BLOCKS_BACKEND_URL: 'http://backend.internal:3001' };

describe('parseOAuthResourceConfig', () => {
  it.each([undefined, '', '   '])('refuses to start with MCP_RESOURCE_URL=%j: there is no API-key-only mode', (value) => {
    expect(() => parseOAuthResourceConfig({ ...BACKEND_ENV, MCP_RESOURCE_URL: value }, MCP_PATH)).toThrow(
      '--http needs MCP_RESOURCE_URL and BLOCKS_BACKEND_URL: the hosted server accepts OAuth access tokens only.',
    );
  });

  it.each([
    ['https://api.example.test/mcp', 'https://api.example.test'],
    ['http://[::1]:8080/mcp', 'http://[::1]:8080'],
  ])('takes %s as the resource, its origin as the issuer', (resource, issuer) => {
    expect(parseOAuthResourceConfig({ ...BACKEND_ENV, MCP_RESOURCE_URL: resource }, MCP_PATH)).toEqual({
      resource,
      issuer,
      metadataUrl: `${issuer}/.well-known/oauth-protected-resource/mcp`,
      metadataPaths: ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'],
    });
  });

  it.each([
    ['not a URL', 'api.example.test/mcp', 'absolute URL'],
    ['plain http on a public host', 'http://api.example.test/mcp', 'https'],
    ['a trailing slash', 'https://api.example.test/mcp/', '<origin>/mcp'],
    ['credentials', 'https://user:pw@api.example.test/mcp', '<origin>/mcp'],
    ['an upper-case host', 'https://API.example.test/mcp', 'written as "https://api.example.test/mcp"'],
  ])('refuses to start with %s', (_label, value, message) => {
    expect(() => parseOAuthResourceConfig({ ...BACKEND_ENV, MCP_RESOURCE_URL: value }, MCP_PATH)).toThrow(message);
  });

  it.each([
    ['only BLOCKS_CDM_URL', { BLOCKS_CDM_URL: 'http://backend.internal:3001/api/v1/cdm' }],
  ])('refuses to start with %s, so tokens never go to the public default', (_label, env) => {
    expect(() => parseOAuthResourceConfig({ ...env, MCP_RESOURCE_URL: 'https://api.example.test/mcp' }, MCP_PATH)).toThrow(
      'needs BLOCKS_BACKEND_URL,',
    );
  });
});

describe('classifyBearer', () => {
  const NOW = 1_800_000_000_000;
  const exp = (seconds: unknown) => jwt({ aud: 'https://api.example.test/mcp', exp: seconds });

  it.each([
    ['a bk_ key shaped like a JWT', `bk_${exp(NOW / 1000 + 60)}`, 'apiKey'],
    ['a token expiring exactly now', exp(NOW / 1000), 'invalid'],
    ['a token with a non-numeric exp', exp('tomorrow'), 'mcpToken'],
    ['a payload of null', jwt(null as unknown as Record<string, unknown>), 'invalid'],
  ])('classifies %s as %s', (_label, bearer, kind) => {
    expect(classifyBearer(bearer, NOW)).toBe(kind);
  });
});
