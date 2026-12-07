export const SESSION_LIFETIME_SEC = 30 * 24 * 60 * 60;
export const DEFAULT_SESSION_IDLE_SEC = 600;
export const DEFAULT_EXCHANGE_SEC = 3_600;

/** Node fires a `setTimeout` longer than this at once, so longer waits are chained. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export interface SessionLimits {
  idleMs: number;
  exchangeMs: number;
}

const isLimit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

export function sessionLimitSec(option: unknown, cardMax: unknown, fallback: number): number {
  const chosen = isLimit(option) ? option : fallback;
  return Math.min(chosen, isLimit(cardMax) ? cardMax : SESSION_LIFETIME_SEC, SESSION_LIFETIME_SEC);
}

export function resolveSessionLimits(
  options: { maxSessionIdleSec?: number; maxExchangeSec?: number },
  card: { maxSessionIdleSec?: number; maxExchangeSec?: number } | undefined,
): SessionLimits {
  return {
    idleMs:
      sessionLimitSec(options.maxSessionIdleSec, card?.maxSessionIdleSec, DEFAULT_SESSION_IDLE_SEC) *
      1_000,
    exchangeMs:
      sessionLimitSec(options.maxExchangeSec, card?.maxExchangeSec, DEFAULT_EXCHANGE_SEC) * 1_000,
  };
}

export class SessionTimer {
  private handle: ReturnType<typeof setTimeout> | undefined;
  private paused = false;
  private remaining: number | undefined;
  private at = 0;

  constructor(private readonly onExpired: () => void) {}

  start(ms: number): void {
    this.stop();
    if (this.paused) this.remaining = ms;
    else this.schedule(Date.now() + ms);
  }

  stop(): void {
    clearTimeout(this.handle);
    this.handle = undefined;
    this.remaining = undefined;
  }

  /** A paused timer keeps what it had left; `start` while paused sets that, and `resume` runs it. */
  pause(): void {
    if (this.paused) return;
    this.paused = true;
    if (this.handle === undefined) return;
    clearTimeout(this.handle);
    this.handle = undefined;
    this.remaining = Math.max(0, this.at - Date.now());
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    const remaining = this.remaining;
    this.remaining = undefined;
    if (remaining !== undefined) this.schedule(Date.now() + remaining);
  }

  private schedule(at: number): void {
    this.at = at;
    const wait = at - Date.now();
    this.handle = setTimeout(
      () => {
        if (wait > MAX_TIMEOUT_MS) return this.schedule(at);
        this.handle = undefined;
        this.onExpired();
      },
      Math.max(0, Math.min(wait, MAX_TIMEOUT_MS)),
    );
    this.handle.unref?.();
  }
}
