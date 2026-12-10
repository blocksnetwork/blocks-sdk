/**
 * Claude Code agent.
 *
 * Runs the `claude` CLI headless for each message and returns its answer.
 * Read ./README.md before enabling writes.
 *
 * Safety model (see policy.ts): no permission bypass, no Bash, read-only tools
 * by default, and a scratch working directory the agent creates itself. A
 * request carries only a prompt; the tools, directory and model come from the
 * operator's environment.
 *
 *   Sessions:  one Claude Code conversation per session. Each exchange resumes
 *              it, and the session's scratch directory is deleted on close.
 *   Tasks:     one independent run per task, in a fresh scratch directory.
 *
 * Environment:
 *   ANTHROPIC_API_KEY            used by the claude CLI; unset, it uses its own login
 *   CC_EXAMPLE_WORKDIR_ROOT      scratch root (default: <tmp>/claude-code-example)
 *   CC_EXAMPLE_ALLOW_WRITES      "1" adds Write and Edit inside the scratch directory
 *   CC_EXAMPLE_READ_DIR          a directory Claude may read (not with writes)
 *   CC_EXAMPLE_MODEL             e.g. "sonnet"
 *   CC_EXAMPLE_MAX_BUDGET_USD    dollar cap per run
 */

import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import whichSync from 'which';
import type {
  ExchangeContext,
  HandlerResult,
  SessionContext,
  StartTaskMessage,
  TaskContext,
} from '@blocks-network/sdk';
import { buildClaudeArgs, extractPrompt, loadPolicy, sessionDir } from './policy.js';

const policy = loadPolicy();
const scratchRoot = resolve(process.env.CC_EXAMPLE_WORKDIR_ROOT ?? join(tmpdir(), 'claude-code-example'));

interface RunResult {
  ok: boolean;
  text: string;
  claudeSessionId: string | null;
  toolCallCount: number;
  filesChanged: string[];
  durationMs?: number;
  totalCostUsd?: number;
  cancelled?: boolean;
}

function jsonArtifact(payload: unknown): HandlerResult {
  return { artifacts: [{ data: JSON.stringify(payload), mimeType: 'application/json' }] };
}

function errorArtifact(errorType: string, error: string): HandlerResult {
  return jsonArtifact({ ok: false, errorType, error });
}

function preflight(): HandlerResult | null {
  try {
    whichSync.sync('claude');
  } catch {
    return errorArtifact('ConfigurationError', 'claude CLI not found on PATH. Install it with: npm install -g @anthropic-ai/claude-code');
  }
  return null;
}

interface RunState {
  claudeSessionId: string | null;
  toolCallCount: number;
  filesChanged: Set<string>;
  result: Record<string, unknown>;
}

function applyEvent(event: Record<string, any>, state: RunState, onText?: (text: string) => void): void {
  switch (event.type) {
    case 'system':
      if (typeof event.session_id === 'string') state.claudeSessionId ??= event.session_id;
      break;
    case 'stream_event': {
      const delta = event.event?.delta;
      if (event.event?.type === 'content_block_delta' && delta?.type === 'text_delta' && delta.text) {
        onText?.(delta.text);
      }
      break;
    }
    case 'assistant':
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_use') continue;
        state.toolCallCount++;
        if ((block.name === 'Write' || block.name === 'Edit') && block.input?.file_path) {
          state.filesChanged.add(String(block.input.file_path));
        }
      }
      break;
    case 'result':
      state.result = event;
      if (typeof event.session_id === 'string') state.claudeSessionId = event.session_id;
      break;
  }
}

function parseLine(line: string): Record<string, any> | null {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

async function runClaude(
  prompt: string,
  cwd: string,
  resumeId: string | null,
  signal: AbortSignal | undefined,
  onText?: (text: string) => void,
): Promise<RunResult> {
  const args = buildClaudeArgs(policy, { prompt, cwd, resumeId });
  // CLAUDECODE is unset so the CLI starts when this agent itself runs inside Claude Code.
  const proc = spawn('claude', args, { cwd, env: { ...process.env, CLAUDECODE: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const kill = () => proc.kill();
  signal?.addEventListener('abort', kill, { once: true });

  const state: RunState = { claudeSessionId: resumeId, toolCallCount: 0, filesChanged: new Set(), result: {} };
  try {
    for await (const line of createInterface({ input: proc.stdout })) {
      const event = parseLine(line);
      if (event) applyEvent(event, state, onText);
    }
    await new Promise<void>((done) => (proc.exitCode !== null ? done() : proc.on('close', () => done())));
  } finally {
    signal?.removeEventListener('abort', kill);
  }

  const { result } = state;
  return {
    ok: !(result.is_error ?? signal?.aborted ?? false),
    text: String(result.result ?? ''),
    claudeSessionId: state.claudeSessionId,
    toolCallCount: state.toolCallCount,
    filesChanged: [...state.filesChanged].sort(),
    durationMs: result.duration_ms as number | undefined,
    totalCostUsd: result.total_cost_usd as number | undefined,
    ...(signal?.aborted ? { cancelled: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Sessions (experimental)
// ---------------------------------------------------------------------------

/** Per-session state, in memory only. */
const sessions = new Map<string, { dir: string; claudeSessionId: string | null }>();

export async function onSessionOpen(ctx: SessionContext): Promise<void> {
  const dir = sessionDir(scratchRoot, ctx.sessionId);
  await mkdir(dir, { recursive: true });
  sessions.set(ctx.sessionId, { dir, claudeSessionId: null });
}

export async function onExchange(ctx: SessionContext, exchange: ExchangeContext): Promise<HandlerResult> {
  const failed = preflight();
  if (failed) return failed;
  const prompt = extractPrompt(exchange.requestParts);
  if (!prompt) return errorArtifact('InputError', 'Send a text prompt.');
  const state = sessions.get(ctx.sessionId);
  if (!state) return errorArtifact('SessionError', 'Unknown session.');

  exchange.reportStatus('Running Claude Code...');
  const run = await runClaude(prompt, state.dir, state.claudeSessionId, exchange.cancelSignal);
  state.claudeSessionId = run.claudeSessionId;
  return jsonArtifact({ ...run, claudeSessionId: undefined });
}

export async function onSessionClose(ctx: SessionContext): Promise<void> {
  const state = sessions.get(ctx.sessionId);
  sessions.delete(ctx.sessionId);
  if (state) await rm(state.dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// Tasks: one independent run each
// ---------------------------------------------------------------------------

export default async function handler(task: StartTaskMessage, ctx?: TaskContext): Promise<HandlerResult> {
  const failed = preflight();
  if (failed) return failed;
  const prompt = extractPrompt(task.requestParts ?? []);
  if (!prompt) return errorArtifact('InputError', 'Send a text prompt.');

  await mkdir(scratchRoot, { recursive: true });
  const dir = await mkdtemp(join(scratchRoot, 'task-'));
  let stream: Awaited<ReturnType<NonNullable<typeof ctx>['createStream']>> | undefined;
  try {
    stream = ctx?.hasStream ? await ctx.createStream() : undefined;
    const abort = new AbortController();
    const timer = setInterval(() => ctx?.isCancelled && abort.abort(), 500);
    try {
      const run = await runClaude(prompt, dir, null, abort.signal, (text) => stream?.write(text));
      return jsonArtifact(run);
    } finally {
      clearInterval(timer);
    }
  } finally {
    await stream?.end().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}
