import type { ExchangeContext, HandlerResult, StartTaskMessage, TaskContext } from '@blocks-network/sdk';
import {
  finalizeStockRequest,
  parseStockRequest,
  promptForStockRequest,
  runStockSimSession,
  runStockSimTask,
} from './stock-sim-client.js';

// Session handler (experimental). `npm run start:sessions` serves it.
// Each exchange opens a session with the stock_sim agent on behalf of the
// caller, reads one quote run from its stream and returns the summary.
//   { "symbols": "AAPL,MSFT", "seconds": 5 }
export async function onExchange(_ctx: unknown, exchange: ExchangeContext): Promise<HandlerResult> {
  const request = finalizeStockRequest(parseStockRequest(exchange.requestParts));
  const seconds = parseSeconds(exchange.requestParts);
  exchange.reportStatus(`Requesting ${request.symbols.join(', ')} from stock_sim...`);
  try {
    const result = await runStockSimSession({
      exchangeSessions: exchange.sessions,
      symbols: request.symbols,
      seconds,
      signal: exchange.cancelSignal,
      log: (line) => console.log(`[stock-sim-consumer] ${line}`),
    });
    return { artifacts: [{ data: JSON.stringify({ ok: true, ...result }, null, 2), mimeType: 'application/json' }] };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { artifacts: [{ data: JSON.stringify({ ok: false, error, symbols: request.symbols }, null, 2), mimeType: 'application/json' }] };
  }
}

function parseSeconds(parts: unknown[]): number {
  for (const part of parts) {
    const text = (part as { text?: unknown } | null)?.text;
    if (typeof text !== 'string') continue;
    try {
      const seconds = (JSON.parse(text) as { seconds?: unknown }).seconds;
      if (typeof seconds === 'number' && seconds > 0) return Math.min(600, Math.trunc(seconds));
    } catch {
      // plain text
    }
  }
  return 5;
}

export default async function handler(
  task: StartTaskMessage,
  ctx?: TaskContext,
): Promise<HandlerResult> {
  if (!ctx?.taskClient) {
    return {
      artifacts: [{ data: JSON.stringify({ error: 'TaskClient not available — handler requires TaskContext' }), mimeType: 'application/json' }],
    };
  }

  const initialRequest = parseStockRequest(task.requestParts);
  // Only prompt interactively if no input was provided AND running in a terminal.
  const hasInput = !!(initialRequest.symbolsInput || initialRequest.durationMinutes || initialRequest.provider);
  const request = !hasInput && process.stdin.isTTY
    ? await promptForStockRequest(initialRequest)
    : finalizeStockRequest(initialRequest);

  ctx.reportStatus(`Requesting ${request.symbols.join(', ')} from stock-sim...`);

  try {
    const result = await runStockSimTask({
      taskClient: ctx.taskClient,
      ownerId: task.ownerId,
      request,
      log: (line) => console.log(`[stock-sim-consumer] ${line}`),
    });

    ctx.reportStatus('Stock simulation finished');

    return {
      artifacts: [{ data: JSON.stringify({ ok: true, ...result }, null, 2), mimeType: 'application/json' }],
    };
  } catch (err) {
    return {
      artifacts: [{ data: JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        symbols: request.symbols,
        provider: request.provider,
      }, null, 2), mimeType: 'application/json' }],
    };
  }
}
