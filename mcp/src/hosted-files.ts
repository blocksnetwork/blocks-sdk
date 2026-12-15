export const MAX_FILE_BYTES_ENV = 'MCP_HTTP_MAX_FILE_BYTES';
export const DEFAULT_HTTP_MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Room in a request body for the message, the inputs and JSON's `\/` escaping beside the base64. */
const REQUEST_BODY_HEADROOM_BYTES = 1024 * 1024;

const MAX_INLINE_FILE_NAME_LENGTH = 512;
const MAX_INLINE_MIME_TYPE_LENGTH = 256;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const UNSAFE_NAME_CHARACTER = /[/\\\p{Cc}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const MIME_TOKEN = '[A-Za-z0-9!#$&^_.+-]+';
const MIME_TYPE_PATTERN = new RegExp(`^${MIME_TOKEN}/${MIME_TOKEN}(?:[ \\t]*;[\\x20-\\x7e]*)?$`);
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface InlineFile {
  name: string;
  mimeType?: string;
  contentBase64: string;
}

export type DecodedInlineFile =
  | { ok: true; name: string; mimeType?: string; data: Uint8Array }
  | { ok: false; message: string };

export function requestBodyLimitFor(maxFileBytes: number): number {
  return 4 * Math.ceil(maxFileBytes / 3) + REQUEST_BODY_HEADROOM_BYTES;
}

export function localPathRefusal(param: 'filePath' | 'savePath'): string {
  const alternative =
    param === 'filePath'
      ? 'Send the file inline instead: file: { name, mimeType, contentBase64 }.'
      : 'Leave savePath out: the artifact comes back inline (text as is, binary as base64).';
  return `${param} is not available on a hosted (HTTP) server: it cannot reach your disk. ${alternative}`;
}

export function overFileCapMessage(what: string, bytes: number, maxBytes: number): string {
  return `${what} is ${bytes} bytes, over the ${maxBytes}-byte limit for files over HTTP (${MAX_FILE_BYTES_ENV}).`;
}

function decodedBase64Length(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

function invalidName(name: string): boolean {
  return (
    name.trim() === '' ||
    name === '.' ||
    name === '..' ||
    name.length > MAX_INLINE_FILE_NAME_LENGTH ||
    UNSAFE_NAME_CHARACTER.test(name)
  );
}

function invalidMimeType(mimeType: string): boolean {
  return mimeType.length > MAX_INLINE_MIME_TYPE_LENGTH || !MIME_TYPE_PATTERN.test(mimeType);
}

export function decodeInlineFile(file: InlineFile, maxBytes: number): DecodedInlineFile {
  if (invalidName(file.name)) {
    return {
      ok: false,
      message: `Invalid file.name: give a file name of 1-${MAX_INLINE_FILE_NAME_LENGTH} characters, not "." or "..", with no "/", "\\", control, line-separator or bidi characters.`,
    };
  }
  if (file.mimeType !== undefined && invalidMimeType(file.mimeType)) {
    return {
      ok: false,
      message: `Invalid file.mimeType: give a type/subtype MIME type of at most ${MAX_INLINE_MIME_TYPE_LENGTH} characters, such as application/pdf.`,
    };
  }
  const base64 = file.contentBase64;
  if (base64.length % 4 !== 0 || !BASE64_PATTERN.test(base64)) {
    return {
      ok: false,
      message: 'Invalid file.contentBase64: use standard base64 (A-Z, a-z, 0-9, "+", "/", "=" padding) with no line breaks.',
    };
  }
  const size = decodedBase64Length(base64);
  if (size === 0) return { ok: false, message: 'Invalid file.contentBase64: the file is empty.' };
  if (size > maxBytes) return { ok: false, message: overFileCapMessage(`File "${file.name}"`, size, maxBytes) };
  const decoded = Buffer.from(base64, 'base64');
  // A small Buffer is a view over Node's shared pool; only a Buffer that owns its memory is passed on uncopied.
  const ownsMemory = decoded.byteOffset === 0 && decoded.byteLength === decoded.buffer.byteLength;
  const data = ownsMemory ? new Uint8Array(decoded.buffer) : new Uint8Array(decoded);
  return { ok: true, name: file.name, mimeType: file.mimeType, data };
}

export function decodeUtf8Exact(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}
