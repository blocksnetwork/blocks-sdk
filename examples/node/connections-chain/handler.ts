import { authRequiredFromOutcome, decodeInlineArtifact } from '@blocks-network/sdk';
import type {
  ExchangeContext,
  HandlerResult,
  Session,
  SessionContext,
  StartTaskMessage,
  TaskContext,
} from '@blocks-network/sdk';

const CALLED_AGENT = 'connections_salesforce_node';
const CALL_TIMEOUT_MS = 45_000;

/** Calls the Salesforce agent as this task's user. A refusal is not caught: it fails this task, and the user's client offers Connect. */
export default async function handler(
  _task: StartTaskMessage,
  ctx?: TaskContext,
): Promise<HandlerResult> {
  if (!ctx?.taskClient) throw new Error('TaskContext is required');

  ctx.reportStatus(`Calling ${CALLED_AGENT}...`);
  const text = await callAgent(ctx, CALLED_AGENT);
  return {
    artifacts: [{ data: text, mimeType: 'text/plain', outputId: 'result' }],
  };
}

async function callAgent(ctx: TaskContext, agentName: string): Promise<string> {
  const session = await ctx.taskClient.sendMessage({
    agentName,
    requestParts: [{ partId: 'request', contentType: 'application/json', text: '{}' }],
  });
  try {
    const terminal = await session.waitForTerminal(CALL_TIMEOUT_MS);
    if (terminal.state !== 'completed') {
      throw new Error(`${agentName} ${terminal.state}: ${terminal.error ?? terminal.reason ?? ''}`);
    }
    const [artifact] = session.listArtifacts();
    if (!artifact) return `${agentName} returned no result`;
    const { data } = await session.downloadArtifact(artifact);
    return new TextDecoder().decode(data);
  } finally {
    session.close();
  }
}

// Session handlers (experimental). `blocks run` serves sessions when the module exports onExchange.
// One child session per chat, reused across its messages, so a chat holds one of the called agent's seats.
const children = new Map<string, Promise<Session>>();

export async function onExchange(
  ctx: SessionContext,
  exchange: ExchangeContext,
): Promise<HandlerResult> {
  exchange.reportStatus(`Calling ${CALLED_AGENT}...`);
  const text = await callAgentInSession(ctx, exchange, CALLED_AGENT);
  return {
    artifacts: [{ data: text, mimeType: 'text/plain', outputId: 'result' }],
  };
}

export async function onSessionClose(ctx: SessionContext): Promise<void> {
  await closeChild(ctx.sessionId);
}

async function childSession(ctx: SessionContext, exchange: ExchangeContext, agentName: string): Promise<Session> {
  const existing = await children.get(ctx.sessionId)?.catch(() => undefined);
  if (existing?.state === 'ready') return existing;
  const opening = exchange.sessions.openSession(agentName);
  children.set(ctx.sessionId, opening);
  return opening;
}

async function closeChild(sessionId: string): Promise<void> {
  const child = children.get(sessionId);
  children.delete(sessionId);
  await (await child?.catch(() => undefined))?.close().catch(() => undefined);
}

/** A refusal is not caught, as in the task handler: it fails this exchange, and the user's client offers Connect. */
async function callAgentInSession(
  ctx: SessionContext,
  exchange: ExchangeContext,
  agentName: string,
): Promise<string> {
  try {
    const session = await childSession(ctx, exchange, agentName);
    const outcome = await session.send([{ partId: 'request', text: '{}' }]).waitForOutcome(CALL_TIMEOUT_MS);
    if (outcome.state !== 'completed') {
      // Thrown, it fails this exchange with the same Connect link, so it reaches the user.
      throw (
        authRequiredFromOutcome(outcome) ??
        new Error(`${agentName} ${outcome.state}: ${outcome.error ?? outcome.reason ?? ''}`)
      );
    }
    const ref = outcome.artifacts[0];
    if (!ref) return `${agentName} returned no result`;
    const bytes = ref.kind === 'inline' ? decodeInlineArtifact(ref) : await session.downloadArtifact(ref);
    return new TextDecoder().decode(bytes);
  } catch (err) {
    // The next message opens a fresh child, so a reconnect or a restarted agent is picked up.
    await closeChild(ctx.sessionId);
    throw err;
  }
}
