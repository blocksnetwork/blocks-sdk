/**
 * What the agent lets Claude Code do. Everything here comes from the operator's
 * environment; nothing a consumer sends can widen it.
 *
 * Claude Code runs headless (`-p`), where a tool outside `--allowedTools` is
 * denied instead of prompted for. So the agent never needs a permission bypass.
 */

import { resolve, sep } from 'node:path';

export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'] as const;
export const WRITE_TOOLS = ['Write', 'Edit'] as const;

/** Never allowed, with or without writes. There is deliberately no switch for Bash. */
const ALWAYS_DENIED = ['Bash', 'WebFetch', 'WebSearch', 'NotebookEdit', 'Task'] as const;

export interface AgentPolicy {
  allowWrites: boolean;
  /** Optional directory Claude may read (never written). Ignored if writes are on. */
  readDir: string | null;
  model: string | null;
  maxBudgetUsd: string | null;
}

export function loadPolicy(env: NodeJS.ProcessEnv = process.env): AgentPolicy {
  const allowWrites = env.CC_EXAMPLE_ALLOW_WRITES === '1';
  const readDir = env.CC_EXAMPLE_READ_DIR?.trim() || null;
  if (allowWrites && readDir) {
    throw new Error('CC_EXAMPLE_READ_DIR and CC_EXAMPLE_ALLOW_WRITES=1 cannot be combined: writes would reach the read directory.');
  }
  return {
    allowWrites,
    readDir: readDir ? resolve(readDir) : null,
    model: env.CC_EXAMPLE_MODEL?.trim() || null,
    maxBudgetUsd: env.CC_EXAMPLE_MAX_BUDGET_USD?.trim() || null,
  };
}

export interface ClaudeRun {
  prompt: string;
  /** Claude Code's own session id, to continue a conversation. In memory only. */
  resumeId?: string | null;
  /** A directory this agent created for the run. */
  cwd: string;
}

/** The argument list for the `claude` CLI. Pure, so tests can pin it. */
export function buildClaudeArgs(policy: AgentPolicy, run: ClaudeRun): string[] {
  const allowed = [...READ_ONLY_TOOLS, ...(policy.allowWrites ? WRITE_TOOLS : [])];
  const denied = [...ALWAYS_DENIED, ...(policy.allowWrites ? [] : WRITE_TOOLS)];
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-mode', 'default',
    '--strict-mcp-config',
    '--allowedTools', allowed.join(','),
    '--disallowedTools', denied.join(','),
  ];
  if (policy.readDir) args.push('--add-dir', policy.readDir);
  if (run.resumeId) args.push('--resume', run.resumeId);
  if (policy.maxBudgetUsd) args.push('--max-budget-usd', policy.maxBudgetUsd);
  if (policy.model) args.push('--model', policy.model);
  args.push('--', run.prompt);
  return args;
}

/**
 * The prompt is the only thing taken from a request. Fields such as `cwd`,
 * `tools`, `model` or `disableBashSafety` in a request are ignored.
 */
export function extractPrompt(parts: readonly unknown[]): string | null {
  let prompt: string | null = null;
  for (const part of parts) {
    if (typeof part === 'string') {
      prompt = part;
    } else if (part !== null && typeof part === 'object') {
      const text = (part as Record<string, unknown>).text;
      if (typeof text !== 'string') continue;
      prompt = promptFromText(text);
    }
  }
  return prompt?.trim() ? prompt : null;
}

function promptFromText(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const inner = (parsed as Record<string, unknown>).text;
      if (typeof inner === 'string') return inner;
    }
  } catch {
    // plain text
  }
  return text;
}

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A per-session directory under `root`. Throws unless the id is plain and the path stays inside the root. */
export function sessionDir(root: string, sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw new Error('Unsafe session id');
  const base = resolve(root);
  const dir = resolve(base, sessionId);
  if (!dir.startsWith(base + sep)) throw new Error('Session directory escapes the scratch root');
  return dir;
}
