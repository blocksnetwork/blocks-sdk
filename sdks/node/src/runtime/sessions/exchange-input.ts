export interface DeclaredInput {
  id: string;
  required: boolean;
}

export const INVALID_INPUT = 'invalid_input';

export type InvalidInputReason =
  | 'PART_ID_MISSING'
  | 'PART_ID_DUPLICATE'
  | 'PART_ID_UNKNOWN'
  | 'REQUIRED_INPUT_MISSING';

/** The task path's `partId` rules (backend `validatePartIds`), applied by the provider to each exchange. */
export function invalidInputReason(
  requestParts: readonly unknown[],
  inputs: readonly DeclaredInput[] | undefined,
): InvalidInputReason | undefined {
  if (!inputs || inputs.length === 0) return undefined;
  const declared = new Set(inputs.map((input) => input.id));
  const seen = new Set<unknown>();
  for (const part of requestParts) {
    const partId = (part as { partId?: unknown } | null)?.partId;
    if (partId === undefined) return 'PART_ID_MISSING';
    if (seen.has(partId)) return 'PART_ID_DUPLICATE';
    seen.add(partId);
    if (typeof partId !== 'string' || !declared.has(partId)) return 'PART_ID_UNKNOWN';
  }
  return inputs.some((input) => input.required && !seen.has(input.id))
    ? 'REQUIRED_INPUT_MISSING'
    : undefined;
}
