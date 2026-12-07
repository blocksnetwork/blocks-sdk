// The session policy gate's refusal of a publish. PubNub answers it 403, as it
// does a PAM refusal, so only the marker in the abort body tells them apart.

const POLICY_REFUSAL_CODE = 'PolicyRejected';
const POLICY_ERRORS = new Set(['policy_rejected', 'policy_unavailable']);

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;

/** True for a publish the policy gate refused: 403 with the gate's marker at `status.errorData.message`. */
export function isPolicyRefusal(error: unknown): boolean {
  const status = asRecord(asRecord(error)?.status);
  if (!status || status.statusCode !== 403) return false;
  const body = asRecord(asRecord(asRecord(status.errorData)?.message)?.error);
  return body?.code === POLICY_REFUSAL_CODE && POLICY_ERRORS.has(String(body.error));
}
