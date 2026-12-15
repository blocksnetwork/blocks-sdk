const DEFAULT_TIMEOUT_MS = 60_000;

export interface ProgressNotification {
  method: 'notifications/progress';
  params: { progressToken: string | number; progress: number; message?: string };
}

/** A narrow view of the MCP SDK's RequestHandlerExtra. */
export interface ToolCallContext {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: ProgressNotification) => Promise<void>;
}

export function resolveTimeoutMs(requested: number | undefined, maxTimeoutMs: number | undefined): number {
  if (maxTimeoutMs === undefined) return requested ?? DEFAULT_TIMEOUT_MS;
  const valid = requested !== undefined && Number.isFinite(requested) && requested > 0;
  return Math.min(valid ? requested : DEFAULT_TIMEOUT_MS, maxTimeoutMs);
}

export interface LongCallWatch {
  forward(message: string): void;
  stop(): void;
}

/** `progress` in each notification is the elapsed time in ms. */
export function watchLongCall(
  ctx: ToolCallContext | undefined,
  intervalMs: number | undefined,
  label: string,
  closeSession: () => void,
): LongCallWatch {
  const signal = ctx?.signal;
  if (signal?.aborted) closeSession();
  else signal?.addEventListener('abort', closeSession, { once: true });

  const progressToken = ctx?._meta?.progressToken;
  const send = ctx?.sendNotification;
  if (progressToken === undefined || !send || !intervalMs) {
    return { forward: () => {}, stop: () => signal?.removeEventListener('abort', closeSession) };
  }

  const startedAt = Date.now();
  let lastProgress = 0;
  const notify = (message: string) => {
    lastProgress = Math.max(Date.now() - startedAt, lastProgress + 1);
    send({
      method: 'notifications/progress',
      params: { progressToken, progress: lastProgress, message },
    }).catch(() => {});
  };
  const timer = setInterval(
    () => notify(`Waiting for ${label} (${Math.round((Date.now() - startedAt) / 1000)} s)`),
    intervalMs,
  );
  return {
    forward: notify,
    stop: () => {
      clearInterval(timer);
      signal?.removeEventListener('abort', closeSession);
    },
  };
}
