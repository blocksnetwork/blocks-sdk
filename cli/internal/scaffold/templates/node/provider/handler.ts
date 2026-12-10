import type {
  ExchangeContext,
  HandlerResult,
  SessionContext,
  StartTaskMessage,
  TaskContext,
} from '@blocks-network/sdk';

/**
 * Task handler. Receives a task and echoes back the input text.
 */
export default async function handler(
  task: StartTaskMessage,
  ctx?: TaskContext,
): Promise<HandlerResult> {
  const text = task.requestParts?.[0]?.text ?? '';

  ctx?.reportStatus('Processing...');

  // Replace this with your agent logic
  return {
    artifacts: [{ data: text, mimeType: 'text/plain' }],
  };
}

/**
 * Session handlers (experimental). `blocks run` serves sessions when this module
 * exports `onExchange`; delete the three exports below for a task-only agent.
 * A session is one conversation: `onExchange` runs once per message, returning
 * completes the exchange and throwing fails it.
 */
export function onSessionOpen(ctx: SessionContext): void {
  console.log(`session ${ctx.sessionId} opened`);
}

export function onExchange(_ctx: SessionContext, exchange: ExchangeContext): HandlerResult {
  const text = exchange.requestParts.find((part) => typeof part.text === 'string')?.text ?? '';

  exchange.reportStatus('Processing...');

  // Replace this with your agent logic
  return {
    artifacts: [{ data: text, mimeType: 'text/plain' }],
  };
}

export function onSessionClose(ctx: SessionContext, reason: string): void {
  console.log(`session ${ctx.sessionId} ended (${reason})`);
}
