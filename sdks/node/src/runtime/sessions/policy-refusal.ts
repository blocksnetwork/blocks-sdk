// The session policy gate's refusal of a publish. PubNub answers it 403, as it
// does a PAM refusal, so only the marker in the abort body tells them apart.

const POLICY_REFUSAL_CODE = 'PolicyRejected';

export type PolicyRefusalError = 'policy_rejected' | 'policy_unavailable';
const POLICY_ERRORS: ReadonlySet<string> = new Set<PolicyRefusalError>([
  'policy_rejected',
  'policy_unavailable',
]);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

/**
 * The `error` of a publish the policy gate refused (403 with the gate's marker at
 * `status.errorData.message`), or undefined for any other failure.
 */
export function policyRefusalError(error: unknown): PolicyRefusalError | undefined {
  const status = asRecord(asRecord(error)?.status);
  if (!status || status.statusCode !== 403) return undefined;
  const body = asRecord(asRecord(asRecord(status.errorData)?.message)?.error);
  if (body?.code !== POLICY_REFUSAL_CODE) return undefined;
  return POLICY_ERRORS.has(String(body.error)) ? (body.error as PolicyRefusalError) : undefined;
}
