/** Renews a session-wire instance's control token at 80% of its TTL, retrying from 5 s to 5 min until it expires. */
import { AgentAuthFatalError } from './agent-auth.js';
import { TOKEN_REFRESH_AT, TOKEN_RETRY_MAX_MS, TOKEN_RETRY_MIN_MS } from './sessions/token-schedule.js';

// Timers do not run while the host sleeps, so a due time is checked against the wall clock in slices.
const WALL_CLOCK_SLICE_MS = 60_000;

export interface ControlTokenRenewalOptions {
  /** Resolves true once a renewed token has been installed (and `schedule` called again). */
  renew: () => Promise<boolean>;
  onFatal: (err: AgentAuthFatalError) => void;
  onGiveUp: (reason: string) => void;
  now?: () => number;
}

export class ControlTokenRenewal {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dueAtMs = 0;
  private expiresAtMs = 0;
  private attempts = 0;
  private inFlight = false;
  private pendingNow = false;
  private stopped = false;
  private readonly now: () => number;

  constructor(private readonly options: ControlTokenRenewalOptions) {
    this.now = options.now ?? Date.now;
  }

  /** A token lasting `ttlMinutes` was just installed. */
  schedule(ttlMinutes: number): void {
    if (this.stopped) return;
    const ttlMs = ttlMinutes * 60_000;
    this.expiresAtMs = this.now() + ttlMs;
    this.attempts = 0;
    this.arm(ttlMs * TOKEN_REFRESH_AT);
  }

  /** Renews at once, as after an environment switch; after the renewal in flight, if one is. */
  renewNow(): void {
    if (this.stopped || this.expiresAtMs === 0) return;
    if (this.inFlight) {
      this.pendingNow = true;
      return;
    }
    this.arm(0);
  }

  /** One renewal for a token PubNub refused: true once a new one is installed. */
  async recover(): Promise<boolean> {
    if (this.stopped) return false;
    const renewed = (await this.attempt()) === 'renewed';
    this.takePending();
    return renewed;
  }

  private takePending(): boolean {
    if (!this.pendingNow || this.stopped) return false;
    this.pendingNow = false;
    this.arm(0);
    return true;
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private arm(delayMs: number): void {
    this.dueAtMs = this.now() + delayMs;
    this.tick();
  }

  private tick(): void {
    clearTimeout(this.timer);
    const remainingMs = this.dueAtMs - this.now();
    if (remainingMs <= 0) {
      void this.fire();
      return;
    }
    this.timer = setTimeout(() => this.tick(), Math.min(remainingMs, WALL_CLOCK_SLICE_MS));
    this.timer.unref?.();
  }

  private async attempt(): Promise<'renewed' | 'failed' | 'fatal'> {
    this.inFlight = true;
    try {
      return (await this.options.renew()) ? 'renewed' : 'failed';
    } catch (err) {
      // A renewal still in flight at stop() must not shut down the process that replaced it.
      if (!(err instanceof AgentAuthFatalError) || this.stopped) return 'failed';
      this.stop();
      this.options.onFatal(err);
      return 'fatal';
    } finally {
      this.inFlight = false;
    }
  }

  private async fire(): Promise<void> {
    const outcome = await this.attempt();
    if (this.takePending() || outcome !== 'failed' || this.stopped) return;
    const delayMs = Math.min(TOKEN_RETRY_MAX_MS, TOKEN_RETRY_MIN_MS * 2 ** this.attempts++);
    if (this.now() + delayMs >= this.expiresAtMs) {
      this.options.onGiveUp('control token renewal kept failing until the token expired');
      return;
    }
    this.arm(delayMs);
  }
}
