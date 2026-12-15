const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NOT_BOUND = 'The credential is not bound to an org.';

/** Unverified decode: the token comes straight from the backend's exchange, and billing calls are checked server-side. */
export function orgIdFromConsumerJwt(token: string): string {
  const payload = token.split('.')[1];
  let claims: unknown;
  try {
    claims = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'));
  } catch {
    throw new Error(NOT_BOUND);
  }
  const orgId = (claims as { orgId?: unknown } | null)?.orgId;
  if (typeof orgId !== 'string' || !UUID_PATTERN.test(orgId)) throw new Error(NOT_BOUND);
  return orgId;
}
