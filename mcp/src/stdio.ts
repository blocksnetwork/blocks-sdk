import { resolve, relative, dirname } from 'node:path';
import { realpathSync, mkdirSync, writeFileSync } from 'node:fs';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { TaskClient } from '@blocks-network/sdk';

import { sharedDeps, type LocalToolDeps } from './deps.js';
import { createServer } from './server.js';
import type { TaskClientLike } from './tools.js';

const ALLOWED_ROOT = process.env.BLOCKS_MCP_FILE_ROOT ?? process.cwd();

function validateFilePath(filePath: string): string {
  const resolved = resolve(filePath);
  let real: string;
  try {
    real = realpathSync(resolved);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }
  const root = realpathSync(resolve(ALLOWED_ROOT));
  const rel = relative(root, real);
  if (rel.startsWith('..') || resolve(root, rel) !== real) {
    throw new Error(`File path must be within ${ALLOWED_ROOT}`);
  }
  return real;
}

function resolveSavePath(filePath: string): string {
  const root = realpathSync(resolve(ALLOWED_ROOT));
  const resolved = resolve(root, filePath);
  const rel = relative(root, resolved);
  if (rel.startsWith('..') || resolve(root, rel) !== resolved) {
    throw new Error(`Save path must be within ${ALLOWED_ROOT}`);
  }
  mkdirSync(dirname(resolved), { recursive: true });
  return resolved;
}

function writeFile(filePath: string, data: Uint8Array): void {
  writeFileSync(filePath, data);
}

const taskClients = new Map<string, TaskClient>();

async function getTaskClient(billingMode: 'free' | 'paid' = 'free'): Promise<TaskClientLike> {
  let client = taskClients.get(billingMode);
  if (!client) {
    const apiKey = process.env.BLOCKS_API_KEY;
    client = await TaskClient.create({ apiKey, billingMode });
    taskClients.set(billingMode, client);
  }
  return client as unknown as TaskClientLike;
}

const deps: LocalToolDeps = {
  ...sharedDeps,
  getApiKey: () => process.env.BLOCKS_API_KEY,
  getOrgId: () => process.env.BLOCKS_ORG_ID,
  getTaskClient,
  validateFilePath,
  resolveSavePath,
  writeFile,
};

function shutdown() {
  for (const client of taskClients.values()) {
    client.destroy();
  }
  taskClients.clear();
}

async function main() {
  const transport = new StdioServerTransport();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  transport.onclose = shutdown;
  await createServer(deps).connect(transport);
}

export function runStdio(): void {
  if (!process.env.BLOCKS_API_KEY) {
    console.error('Warning: BLOCKS_API_KEY is not set. Private agents and paid tasks will not work.');
  }
  main().catch((err) => {
    console.error('Fatal:', err);
    shutdown();
    process.exit(1);
  });
}
