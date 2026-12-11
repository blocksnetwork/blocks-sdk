// The session runtime's own retry of a channel publish. The PubNub transport does not retry
// publishes on session clients (see `subscribeRetryUnbounded`), so a blip reaches this schedule.
// Mirrors `_session/publish_retry.py`.

/** The waits before each retry of a failed session publish; after the last one fails, it fails. */
export const PUBLISH_RETRY_MS: readonly number[] = [500, 1_000, 2_000];

const IN_TRANSIT: ReadonlySet<string> = new Set(['PNNetworkIssuesCategory', 'PNTimeoutCategory']);

/**
 * A publish that failed in transit, or that PubNub answered 429 or 5xx. A 4xx, the policy gate's
 * refusal among them, is final, and so is a cancel or any error that is not PubNub's.
 */
export function isRetriablePublishError(err: unknown): boolean {
  const status = (err as { status?: { statusCode?: unknown; category?: unknown } } | null)?.status;
  if (!status) return false;
  const code = typeof status.statusCode === 'number' ? status.statusCode : 0;
  if (code === 0) return IN_TRANSIT.has(String(status.category));
  return code === 429 || code >= 500;
}

/** Resolves after `ms`, or at once when `signal` aborts, leaving no timer behind. */
export function waitUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

export interface PublishRetryOptions {
  /** Ends a retry wait at once. */
  signal?: AbortSignal;
  /** Read before every retry: once false, the last failure stands. */
  proceed?: () => boolean;
}

/**
 * Runs `publish`, retrying a retriable failure on {@link PUBLISH_RETRY_MS}. A retry goes out only
 * while `signal` has not aborted and `proceed` holds. The same message goes out on every try, so
 * a receiver that dedupes by publisher and seq sees it once.
 */
export async function publishWithRetry<T>(
  publish: () => Promise<T>,
  { signal = new AbortController().signal, proceed = () => true }: PublishRetryOptions = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await publish();
    } catch (err) {
      const wait = PUBLISH_RETRY_MS[attempt];
      if (wait === undefined || !isRetriablePublishError(err)) throw err;
      await waitUnlessAborted(wait, signal);
      if (signal.aborted || !proceed()) throw err;
    }
  }
}
