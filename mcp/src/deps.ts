import {
  textPart,
  filePartFromPath,
  fetchCdmConfig,
  getAgent,
  BLOCKS_MAX_UPLOAD_BYTES,
} from '@blocks-network/sdk';

import { listAllAgentsAuthenticated } from './registry-list.js';
import { fetchAgentStatus } from './agent-status.js';
import { getConsumerBalance, createConsumerTopUp } from './billing.js';
import { defaultFileSize, type ToolDeps, type AgentEntryLike } from './tools.js';

let resolvedBaseUrl: string | undefined;

async function getBaseUrl(): Promise<string> {
  if (resolvedBaseUrl) return resolvedBaseUrl;
  if (process.env.BLOCKS_BACKEND_URL) {
    resolvedBaseUrl = process.env.BLOCKS_BACKEND_URL;
    return resolvedBaseUrl;
  }
  const cdm = await fetchCdmConfig(process.env.BLOCKS_CDM_URL);
  resolvedBaseUrl = cdm.api.baseUrl;
  return resolvedBaseUrl;
}

export type CredentialDeps = Pick<
  ToolDeps,
  'getApiKey' | 'getOrgId' | 'getTaskClient' | 'validateFilePath' | 'resolveSavePath' | 'writeFile'
>;

export type HttpOnlyDeps = Pick<ToolDeps, 'hostedFileMaxBytes' | 'maxTimeoutMs' | 'progressIntervalMs' | 'billingTools'>;

/** Stdio's deps: setting an http-only field would change its published tools/list. */
export type LocalToolDeps = ToolDeps & { [K in keyof HttpOnlyDeps]?: never };

export const sharedDeps: Omit<ToolDeps, keyof CredentialDeps | keyof HttpOnlyDeps> = {
  getBaseUrl,
  getAgentByName: (agentName, options) =>
    getAgent(agentName, options) as Promise<AgentEntryLike | null>,
  listAgents: listAllAgentsAuthenticated,
  fetchAgentStatus,
  getConsumerBalance,
  createConsumerTopUp,
  fileSize: defaultFileSize,
  maxUploadBytes: BLOCKS_MAX_UPLOAD_BYTES,
  filePartFromPath,
  textPart,
};
