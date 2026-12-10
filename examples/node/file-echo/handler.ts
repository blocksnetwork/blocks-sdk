import { createHash } from 'node:crypto';
import type {
  ExchangeContext,
  HandlerResult,
  RequestPart,
  SessionContext,
  StartTaskMessage,
  TaskContext,
} from '@blocks-network/sdk';

export default async function handler(
  task: StartTaskMessage,
  ctx?: TaskContext,
): Promise<HandlerResult> {
  if (!ctx) throw new Error('TaskContext is required');

  const parts = task.requestParts ?? [];
  const filePart = parts.find((part) => part.partId === 'input_file');
  const fileRef = filePart?.artifactRef;
  if (!filePart || !fileRef) throw new Error('Missing required file input "input_file"');
  const note = parts.find((part) => part.partId === 'text')?.text;

  ctx.reportStatus('Downloading the file...');
  const data = await ctx.downloadInputArtifact(filePart);
  const fileName = fileRef.fileName ?? 'file';
  const mimeType = fileRef.mimeType;

  const summary = [
    `file: ${fileName} (${mimeType})`,
    `size: ${data.byteLength} bytes`,
    `sha256: ${createHash('sha256').update(data).digest('hex')}`,
    ...(note ? [`note: ${note}`] : []),
  ].join('\n');

  return {
    artifacts: [
      { data, mimeType, fileName, outputId: 'file' },
      { data: summary, mimeType: 'text/plain', outputId: 'summary' },
    ],
  };
}

// ---------------------------------------------------------------------------
// Session handlers (experimental). `npm run start:sessions` serves them.
// Files over 16 KB travel as files on the session; downloadInputArtifact reads either size.
// ---------------------------------------------------------------------------

export function onSessionOpen(_ctx: SessionContext): void {}

export async function onExchange(_ctx: SessionContext, exchange: ExchangeContext): Promise<HandlerResult> {
  const parts: RequestPart[] = exchange.requestParts;
  const filePart = parts.find((part) => part.partId === 'input_file');
  const fileRef = filePart?.artifactRef;
  if (!filePart || !fileRef) throw new Error('Missing required file input "input_file"');
  const note = parts.find((part) => part.partId === 'text')?.text;

  exchange.reportStatus('Downloading the file...');
  const data = await exchange.downloadInputArtifact(filePart);
  const fileName = fileRef.fileName ?? 'file';
  const mimeType = fileRef.mimeType;

  const summary = [
    `file: ${fileName} (${mimeType})`,
    `size: ${data.byteLength} bytes`,
    `sha256: ${createHash('sha256').update(data).digest('hex')}`,
    ...(note ? [`note: ${note}`] : []),
  ].join('\n');

  return {
    artifacts: [
      { data, mimeType, fileName, outputId: 'file' },
      { data: summary, mimeType: 'text/plain', outputId: 'summary' },
    ],
  };
}

export function onSessionClose(_ctx: SessionContext): void {}
