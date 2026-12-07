import { buildArtifactRef, shouldInlineArtifact, type ArtifactRef } from '../artifacts.js';
import { normalizeFileInput } from '../file-input.js';
import { uploadFile, type FileUploadAuth } from '../file-upload.js';
import type { SendMessageRequestPart } from '../task-client.js';

export function hasFileParts(parts: readonly SendMessageRequestPart[]): boolean {
  return parts.some((part) => part.file !== undefined);
}

/**
 * The parts an `exchange` carries: each file part becomes an `artifactRef`,
 * inline at or under the §9.2 threshold, otherwise uploaded into the session as `session-input`.
 * The shape is the task client's file part, so one part shape serves both.
 */
export async function toWireParts(
  parts: readonly SendMessageRequestPart[],
  target: { auth: FileUploadAuth; sessionId: string; exchangeId: string },
): Promise<SendMessageRequestPart[]> {
  const wire: SendMessageRequestPart[] = [];
  for (const part of parts) {
    const { file, fileName, text: _text, ...rest } = part;
    if (file === undefined) {
      wire.push(part);
      continue;
    }
    const input = normalizeFileInput(file);
    const name = fileName ?? 'unnamed';
    const mimeType = part.contentType ?? 'application/octet-stream';
    const artifactRef: ArtifactRef = shouldInlineArtifact(input.size)
      ? buildArtifactRef({ data: await input.getBytes(), mimeType, fileName: name })
      : (
          await uploadFile(
            target.auth,
            {
              role: 'session-input',
              sessionId: target.sessionId,
              exchangeId: target.exchangeId,
              fileName: name,
              fileSize: input.size,
              mimeType,
            },
            input.uploadBody,
          )
        ).artifactRef;
    wire.push({ ...rest, artifactRef });
  }
  return wire;
}
