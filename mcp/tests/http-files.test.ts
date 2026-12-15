import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SendMessageRequestPart } from '@blocks-network/sdk';

const sdk = vi.hoisted(() => ({ create: vi.fn(), getAgent: vi.fn() }));
const fsCalls = vi.hoisted(() => [] as string[]);

vi.mock('@blocks-network/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@blocks-network/sdk')>()),
  TaskClient: { create: sdk.create },
  getAgent: sdk.getAgent,
}));
vi.mock('node:fs', () => {
  const names = [
    'readFileSync',
    'writeFileSync',
    'statSync',
    'mkdirSync',
    'realpathSync',
    'existsSync',
    'openSync',
    'createReadStream',
    'createWriteStream',
  ];
  const api = Object.fromEntries(
    names.map((name) => [
      name,
      () => {
        fsCalls.push(name);
        throw new Error(`fs.${name} must not run in http mode`);
      },
    ]),
  );
  return { ...api, default: api };
});

import type { HostedTaskClientCache } from '../src/http-deps.js';
import { hostedMcpFromEnv } from '../src/http.js';
import { DEFAULT_HTTP_MAX_FILE_BYTES } from '../src/hosted-files.js';
import { makeFakeClient, makeFakeSession, type FakeSessionConfig } from './helpers.js';
import { captureLogs, listen, MCP_HEADERS, readRpc, toolsCall, type TestListener } from './http-server.js';
import { BACKEND, grantEveryToken, mcpAccessToken, OAUTH_ENV, stubBackend } from './oauth-fixtures.js';

const BEARER = mcpAccessToken();

const FILE_ECHO = {
  agentName: 'file_echo',
  card: {
    io: {
      inputs: [
        { id: 'input_file', contentType: 'image/png' },
        { id: 'text', contentType: 'text/plain' },
      ],
    },
  },
};

let cache: HostedTaskClientCache | undefined;
let listener: TestListener | undefined;
let client: ReturnType<typeof makeFakeClient>;
let session: ReturnType<typeof makeFakeSession>;

function useSession(cfg: FakeSessionConfig) {
  session = makeFakeSession(cfg);
  client = makeFakeClient({ session, task: { taskId: 'task_123', state: 'completed' } as never });
  sdk.create.mockImplementation(async () => Object.assign(client, { destroy: vi.fn() }));
}

async function serve(maxFileBytes = DEFAULT_HTTP_MAX_FILE_BYTES): Promise<void> {
  const hosted = hostedMcpFromEnv({ ...OAUTH_ENV, MCP_HTTP_MAX_FILE_BYTES: String(maxFileBytes) });
  cache = hosted.cache;
  listener = await listen(hosted.listener);
}

const INVALID_UTF8 = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a, 0xff, 0xfe]);

async function call(name: string, args: Record<string, unknown>) {
  const res = await fetch(listener!.url, {
    method: 'POST',
    headers: { ...MCP_HEADERS, Authorization: `Bearer ${BEARER}` },
    body: toolsCall(name, args),
  });
  expect(res.status).toBe(200);
  const { result } = await readRpc(res);
  return { isError: result?.isError ?? false, text: result?.content?.[0]?.text ?? '' };
}

function sentFilePart(): { partId?: string; file: Uint8Array; fileName?: string; contentType?: string } {
  const [{ requestParts }] = client.sendMessageMock.mock.calls[0] as [{ requestParts: SendMessageRequestPart[] }];
  const part = requestParts.find((p) => p.file !== undefined);
  if (!(part?.file instanceof Uint8Array)) throw new Error('send_task sent no file part');
  return { ...part, file: part.file };
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function expectNoCredentialOrDiskUse(): void {
  expect(sdk.create).not.toHaveBeenCalled();
  expect(sdk.getAgent).not.toHaveBeenCalled();
  expect(fsCalls).toEqual([]);
}

beforeEach(() => {
  vi.stubEnv('BLOCKS_BACKEND_URL', BACKEND);
  stubBackend(grantEveryToken());
  fsCalls.length = 0;
  sdk.getAgent.mockResolvedValue(FILE_ECHO);
  useSession({});
});

afterEach(async () => {
  await listener?.close();
  listener = undefined;
  cache?.destroyAll();
  cache = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('http mode: local paths are refused before any TaskClient, registry call or disk access', () => {
  it('refuses send_task with filePath, naming the inline alternative', async () => {
    await serve();

    const result = await call('send_task', { agentName: 'file_echo', message: 'hi', filePath: '/etc/passwd' });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/filePath is not available on a hosted \(HTTP\) server/);
    expect(result.text).toContain('file: { name, mimeType, contentBase64 }');
    expectNoCredentialOrDiskUse();
  });

  it('refuses download_artifact with savePath before downloading anything', async () => {
    useSession({ artifacts: [{ fileName: 'out.bin', mimeType: 'application/octet-stream', data: randomBytes(8) }] });
    await serve();

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'out.bin', savePath: 'out.bin' });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/savePath is not available on a hosted \(HTTP\) server/);
    expect(result.text).toContain('comes back inline');
    expectNoCredentialOrDiskUse();
  });
});

describe('http mode: send_task file input', () => {
  it('uploads a file of exactly MCP_HTTP_MAX_FILE_BYTES byte for byte through the default body limit', async () => {
    const source = randomBytes(DEFAULT_HTTP_MAX_FILE_BYTES);
    await serve();

    const result = await call('send_task', {
      agentName: 'file_echo',
      message: 'echo it',
      file: { name: 'blob.bin', mimeType: 'application/x-test', contentBase64: source.toString('base64') },
    });

    expect(result).toEqual({ isError: false, text: expect.stringContaining('Task task_123 completed') });
    const part = sentFilePart();
    expect(part).toMatchObject({ partId: 'input_file', fileName: 'blob.bin', contentType: 'application/x-test' });
    expect(Buffer.from(part.file).equals(source)).toBe(true);
  });

  it('refuses one byte over MCP_HTTP_MAX_FILE_BYTES before any lookup or upload, naming the cap', async () => {
    await serve();

    const result = await call('send_task', {
      agentName: 'file_echo',
      message: 'echo it',
      file: { name: 'blob.bin', contentBase64: randomBytes(DEFAULT_HTTP_MAX_FILE_BYTES + 1).toString('base64') },
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      `File "blob.bin" is ${DEFAULT_HTTP_MAX_FILE_BYTES + 1} bytes, over the ${DEFAULT_HTTP_MAX_FILE_BYTES}-byte limit for files over HTTP (MCP_HTTP_MAX_FILE_BYTES).`,
    );
    expectNoCredentialOrDiskUse();
  });

  it('derives the request body limit from the configured cap', async () => {
    await serve(1000);

    const res = await fetch(listener!.url, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${BEARER}` },
      body: toolsCall('list_tasks', { state: 'x'.repeat(1_100_000) }),
    });

    expect(res.status).toBe(413);
    expect((await readRpc(res)).error?.message).toBe('Payload Too Large: Request body must not exceed 1049912 bytes');
    expect(sdk.create).not.toHaveBeenCalled();
  });

  it.each([
    ['contentBase64 not a multiple of 4', { contentBase64: 'YWJ' }, /Invalid file\.contentBase64: use standard base64/],
    ['base64url characters', { contentBase64: 'YW-_' }, /Invalid file\.contentBase64: use standard base64/],
    ['an empty file', { contentBase64: '' }, /the file is empty/],
    ['a blank name', { name: '   ' }, /Invalid file\.name/],
    ['a name with a directory', { name: 'dir/a.txt' }, /Invalid file\.name/],
    ['a 513-character name', { name: 'x'.repeat(513) }, /Invalid file\.name/],
    ['the name "."', { name: '.' }, /Invalid file\.name/],
    ['the name ".."', { name: '..' }, /Invalid file\.name/],
    ['a name with a bidi override', { name: 'invoice\u202efdp.exe' }, /Invalid file\.name/],
    ['a mimeType with no subtype', { mimeType: 'pdf' }, /Invalid file\.mimeType/],
    ['a line break in the parameters', { mimeType: 'text/plain; x=1\r\nX-Evil: 1' }, /Invalid file\.mimeType/],
    ['a 257-character mimeType', { mimeType: `application/${'x'.repeat(245)}` }, /Invalid file\.mimeType/],
  ])('refuses %s before any lookup or upload', async (_label, override, message) => {
    await serve();

    const result = await call('send_task', {
      agentName: 'file_echo',
      message: 'm',
      file: { name: 'a.txt', contentBase64: 'YWJj', ...override },
    });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(message);
    expectNoCredentialOrDiskUse();
  });

  it('accepts a 512-character name and a 256-character mimeType, and sends bytes it owns', async () => {
    const mimeType = `application/${'x'.repeat(244)}`;
    await serve();

    const result = await call('send_task', {
      agentName: 'file_echo',
      message: 'm',
      file: { name: 'n'.repeat(512), mimeType, contentBase64: 'YWI=' },
    });

    expect(result.isError).toBe(false);
    const part = sentFilePart();
    expect(part).toMatchObject({ fileName: 'n'.repeat(512), contentType: mimeType });
    expect(Buffer.from(part.file).toString()).toBe('ab');
    expect({ offset: part.file.byteOffset, bufferBytes: part.file.buffer.byteLength }).toEqual({ offset: 0, bufferBytes: 2 });
  });

  it.each([
    ['the agent’s declared file input type', FILE_ECHO, 'image/png'],
    ['application/octet-stream when the agent declares none', null, 'application/octet-stream'],
  ])('labels an upload sent without a mimeType with %s', async (_label, agent, expected) => {
    sdk.getAgent.mockResolvedValue(agent);
    await serve();

    await call('send_task', { agentName: 'file_echo', message: 'm', file: { name: 'a.bin', contentBase64: 'YWJj' } });

    expect(sentFilePart().contentType).toBe(expected);
  });
});

describe('http mode: download_artifact returns content inline within the cap', () => {
  it('returns a text artifact inline', async () => {
    useSession({ artifacts: [{ fileName: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('zażółć') }] });
    await serve();

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'notes.txt' });

    expect(result).toEqual({ isError: false, text: '[artifact: notes.txt] (text/plain, 10 bytes)\nzażółć' });
  });

  it('returns a binary artifact as base64 that decodes to the same bytes', async () => {
    const source = randomBytes(256 * 1024);
    useSession({ artifacts: [{ fileName: 'blob.bin', mimeType: 'application/octet-stream', data: source }] });
    await serve();

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'blob.bin' });

    const [header, base64] = result.text.split('\n');
    expect(header).toBe(`[artifact: blob.bin] (application/octet-stream, ${source.length} bytes, base64)`);
    expect(sha256(Buffer.from(base64, 'base64'))).toBe(sha256(source));
  });

  it('returns an artifact of exactly the cap', async () => {
    useSession({ artifacts: [{ fileName: 'cap.bin', mimeType: 'application/octet-stream', data: randomBytes(1024) }] });
    await serve(1024);

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'cap.bin' });

    expect(result.isError).toBe(false);
    expect(result.text.split('\n')[0]).toBe('[artifact: cap.bin] (application/octet-stream, 1024 bytes, base64)');
  });

  it('returns a text-typed artifact that is not valid UTF-8 as base64 of the exact bytes', async () => {
    useSession({ artifacts: [{ fileName: 'latin1.csv', mimeType: 'text/csv', data: INVALID_UTF8 }] });
    await serve();

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'latin1.csv' });

    const [header, base64] = result.text.split('\n');
    expect(header).toBe(`[artifact: latin1.csv] (text/csv, ${INVALID_UTF8.length} bytes, base64)`);
    expect(sha256(Buffer.from(base64, 'base64'))).toBe(sha256(INVALID_UTF8));
  });

  it('refuses an artifact whose ref is over the cap without downloading it', async () => {
    useSession({ artifacts: [{ fileName: 'big.txt', mimeType: 'text/plain', data: new Uint8Array(1), declaredSize: 1025 }] });
    const download = vi.spyOn(session, 'downloadArtifact');
    await serve(1024);

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'big.txt' });

    expect(result).toEqual({
      isError: true,
      text: 'Artifact "big.txt" is 1025 bytes, over the 1024-byte limit for files over HTTP (MCP_HTTP_MAX_FILE_BYTES).',
    });
    expect(download).not.toHaveBeenCalled();
  });

  it('refuses an artifact whose downloaded bytes are over the cap though its ref is not', async () => {
    useSession({
      artifacts: [{ fileName: 'big.bin', mimeType: 'application/octet-stream', data: randomBytes(1025), declaredSize: 10 }],
    });
    await serve(1024);

    const result = await call('download_artifact', { taskId: 'task_123', fileName: 'big.bin' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('is 1025 bytes, over the 1024-byte limit');
  });
});

const TASK_RESULT_CALLS: Array<[string, Record<string, unknown>]> = [
  ['get_task', { taskId: 'task_123' }],
  ['send_task', { agentName: 'file_echo', message: 'go' }],
];

describe('http mode: task results inline at most one cap of text', () => {
  it.each(TASK_RESULT_CALLS)('%s names binaries, undeclared and over-cap artifacts by size without downloading them', async (tool, args) => {
    useSession({
      artifacts: [
        { fileName: 'image.png', mimeType: 'image/png', data: randomBytes(2000) },
        { fileName: 'mystery.txt', mimeType: 'text/plain', data: new Uint8Array(2000).fill(67), undeclared: true },
        { fileName: 'big.txt', mimeType: 'text/plain', data: new Uint8Array(2000).fill(65) },
        { fileName: 'liar.txt', mimeType: 'text/plain', data: new Uint8Array(2000).fill(66), declaredSize: 10 },
        { fileName: 'small.txt', mimeType: 'text/plain', data: new TextEncoder().encode('hello') },
      ],
    });
    const download = vi.spyOn(session, 'downloadArtifact');
    await serve(1024);

    const { text } = await call(tool, args);

    expect(text).toContain('[artifact: image.png] (image/png, 2000 bytes)');
    expect(text).toContain('[artifact: mystery.txt] (size or type not declared, not downloaded)');
    expect(text).toContain('[artifact: big.txt] (text/plain, 2000 bytes, over the 1024-byte inline limit)');
    expect(text).toContain('[artifact: liar.txt] (text/plain, 2000 bytes, over the 1024-byte inline limit)');
    expect(text).toContain('[artifact: small.txt]\nhello');
    expect(text).not.toMatch(/AAAA|BBBB|CCCC/);
    expect(download.mock.calls.map(([ref]) => ref.fileName)).toEqual(['liar.txt', 'small.txt']);
  });

  it.each(TASK_RESULT_CALLS)('%s stops inlining text once the result holds one cap of it', async (tool, args) => {
    const text600 = (fill: number) => new Uint8Array(600).fill(fill);
    useSession({
      artifacts: [
        { fileName: 'a.txt', mimeType: 'text/plain', data: text600(97) },
        { fileName: 'b.txt', mimeType: 'text/plain', data: text600(98) },
        { fileName: 'c.txt', mimeType: 'text/plain', data: new Uint8Array(400).fill(99) },
        { fileName: 'd.txt', mimeType: 'text/plain', data: new Uint8Array(24).fill(100) },
        { fileName: 'e.txt', mimeType: 'text/plain', data: new Uint8Array(1).fill(101) },
      ],
    });
    const download = vi.spyOn(session, 'downloadArtifact');
    await serve(1024);

    const { text } = await call(tool, args);

    expect(text).toContain(`[artifact: a.txt]\n${'a'.repeat(600)}`);
    expect(text).toContain(
      '[artifact: b.txt] (text/plain, 600 bytes, not shown: one result holds at most 1024 bytes of text; use download_artifact)',
    );
    expect(text).toContain(`[artifact: c.txt]\n${'c'.repeat(400)}`);
    expect(text).toContain(`[artifact: d.txt]\n${'d'.repeat(24)}`);
    expect(text).toContain('[artifact: e.txt] (text/plain, 1 bytes, not shown');
    expect(download.mock.calls.map(([ref]) => ref.fileName)).toEqual(['a.txt', 'c.txt', 'd.txt']);
  });

  it.each(TASK_RESULT_CALLS)('%s debits the budget by the bytes downloaded, not the size a ref declares', async (tool, args) => {
    useSession({
      artifacts: [
        { fileName: 'a.txt', mimeType: 'text/plain', data: new Uint8Array(600).fill(97), declaredSize: 1 },
        { fileName: 'b.txt', mimeType: 'text/plain', data: new Uint8Array(600).fill(98), declaredSize: 1 },
      ],
    });
    const download = vi.spyOn(session, 'downloadArtifact');
    await serve(1024);

    const { text } = await call(tool, args);

    expect(text).toContain(`[artifact: a.txt]\n${'a'.repeat(600)}`);
    expect(text).toContain(
      '[artifact: b.txt] (text/plain, 600 bytes, not shown: one result holds at most 1024 bytes of text; use download_artifact)',
    );
    expect(download.mock.calls.map(([ref]) => ref.fileName)).toEqual(['a.txt', 'b.txt']);
  });

  it.each(TASK_RESULT_CALLS)('%s keeps the completed outcome when one artifact download fails', async (tool, args) => {
    useSession({
      artifacts: [
        { fileName: 'broken.txt', mimeType: 'text/plain', data: new Uint8Array(4), downloadFails: true },
        { fileName: 'ok.txt', mimeType: 'text/plain', data: new TextEncoder().encode('hello') },
      ],
    });
    await serve(1024);

    const { isError, text } = await call(tool, args);

    expect(isError).toBe(false);
    expect(text).toContain(tool === 'get_task' ? '"state": "completed"' : 'Task task_123 completed');
    expect(text).toContain('[artifact: broken.txt] (download failed)');
    expect(text).toContain('[artifact: ok.txt]\nhello');
  });

  it.each([
    ['size null', { size: null }],
    ['a negative size', { size: -1 }],
    ['a fractional size', { size: 1.5 }],
    ['mimeType as a number', { mimeType: 5 }],
  ])('treats a ref with %s as undeclared: named in results, refused by download_artifact, never downloaded', async (_label, refFields) => {
    useSession({ artifacts: [{ fileName: 'odd.txt', mimeType: 'text/plain', data: new Uint8Array(4).fill(69), refFields }] });
    const download = vi.spyOn(session, 'downloadArtifact');
    await serve();

    const connected = await call('connect_task', { taskId: 'task_123' });
    const fetched = await call('download_artifact', { taskId: 'task_123', fileName: 'odd.txt' });

    expect(connected).toEqual({
      isError: false,
      text: 'Task task_123 completed\n[artifact: odd.txt] (size or type not declared, not downloaded)',
    });
    expect(fetched).toEqual({
      isError: true,
      text: 'Artifact "odd.txt" does not declare its size and type, so it is not fetched over HTTP.',
    });
    expect(download).not.toHaveBeenCalled();
  });
});

describe('http mode: file contents stay out of logs', () => {
  it('logs neither the bytes nor the base64 of an uploaded, refused or downloaded file', async () => {
    const canary = 'file_canary_51d0e7';
    const canaryBase64 = Buffer.from(canary).toString('base64');
    const written = captureLogs();
    useSession({ artifacts: [{ fileName: 'echo.txt', mimeType: 'text/plain', data: new TextEncoder().encode(canary) }] });
    await serve();

    try {
      await call('send_task', { agentName: 'file_echo', message: 'm', file: { name: 'a.txt', contentBase64: canaryBase64 } });
      await call('send_task', { agentName: 'file_echo', message: 'm', file: { name: 'a/b', contentBase64: canaryBase64 } });
      await call('download_artifact', { taskId: 'task_123', fileName: 'echo.txt' });
    } finally {
      vi.restoreAllMocks();
    }

    expect(written.filter((line) => line.includes(canary) || line.includes(canaryBase64))).toEqual([]);
  });
});
