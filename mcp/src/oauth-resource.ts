export const RESOURCE_URL_ENV = 'MCP_RESOURCE_URL';
export const MCP_SCOPE = 'blocks:mcp';
// Clients request what this document lists; without offline_access the server issues no refresh token.
const OFFLINE_ACCESS_SCOPE = 'offline_access';
const BACKEND_URL_ENV = 'BLOCKS_BACKEND_URL';

const API_KEY_PREFIX = 'bk_';
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const PROTECTED_RESOURCE_WELL_KNOWN = '/.well-known/oauth-protected-resource';

export interface OAuthResourceConfig {
  resource: string;
  issuer: string;
  metadataUrl: string;
  metadataPaths: readonly string[];
}

export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
  scopes_supported: string[];
  bearer_methods_supported: string[];
}

export function parseOAuthResourceConfig(
  env: NodeJS.ProcessEnv,
  mcpPath: string,
): OAuthResourceConfig {
  const raw = env[RESOURCE_URL_ENV]?.trim();
  if (!raw) {
    throw new Error(`--http needs ${RESOURCE_URL_ENV} and ${BACKEND_URL_ENV}: the hosted server accepts OAuth access tokens only.`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${RESOURCE_URL_ENV} must be an absolute URL, got "${raw}".`);
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname));
  if (!secure) {
    throw new Error(`${RESOURCE_URL_ENV} must be an https URL (http only on a loopback host), got "${raw}".`);
  }
  if (url.pathname !== mcpPath || url.search || url.hash || url.username || url.password) {
    throw new Error(`${RESOURCE_URL_ENV} must be <origin>${mcpPath}, the path this server serves, got "${raw}".`);
  }
  const canonical = `${url.origin}${url.pathname}`;
  if (raw !== canonical) {
    throw new Error(`${RESOURCE_URL_ENV} must be written as "${canonical}", got "${raw}".`);
  }
  if (!env[BACKEND_URL_ENV]?.trim()) {
    throw new Error(`${RESOURCE_URL_ENV} needs ${BACKEND_URL_ENV}, so access tokens go only to this deployment's backend.`);
  }
  const suffixedPath = `${PROTECTED_RESOURCE_WELL_KNOWN}${mcpPath}`;
  return {
    resource: canonical,
    issuer: url.origin,
    metadataUrl: `${url.origin}${suffixedPath}`,
    metadataPaths: [suffixedPath, PROTECTED_RESOURCE_WELL_KNOWN],
  };
}

export function protectedResourceMetadata(config: OAuthResourceConfig): ProtectedResourceMetadata {
  return {
    resource: config.resource,
    authorization_servers: [config.issuer],
    scopes_supported: [MCP_SCOPE, OFFLINE_ACCESS_SCOPE],
    bearer_methods_supported: ['header'],
  };
}

export function bearerChallenge(config: OAuthResourceConfig, invalidToken = false): string {
  const params = [`resource_metadata="${config.metadataUrl}"`];
  if (invalidToken) params.push('error="invalid_token"');
  return `Bearer ${params.join(', ')}`;
}

export interface McpTokenClaims {
  /** Epoch ms of the token's `exp`, when it states one. */
  expiresAt?: number;
}

/** Unverified read: only the backend's exchange decides whether the token is good. */
export function readMcpToken(bearer: string): McpTokenClaims | undefined {
  if (bearer.startsWith(API_KEY_PREFIX)) return undefined;
  const payload = JWT_SHAPE.exec(bearer)?.[1];
  if (!payload) return undefined;
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return undefined;
  }
  if (typeof claims !== 'object' || claims === null || Array.isArray(claims)) return undefined;
  const exp = (claims as { exp?: unknown }).exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? { expiresAt: exp * 1000 } : {};
}

export type BearerKind = 'apiKey' | 'mcpToken' | 'invalid';

export function classifyBearer(bearer: string, now: number = Date.now()): BearerKind {
  if (bearer.startsWith(API_KEY_PREFIX)) return 'apiKey';
  const token = readMcpToken(bearer);
  if (!token) return 'invalid';
  if (token.expiresAt !== undefined && token.expiresAt <= now) return 'invalid';
  return 'mcpToken';
}
