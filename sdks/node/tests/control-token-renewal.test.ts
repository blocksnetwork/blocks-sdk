import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentAuthFatalError } from '../src/runtime/agent-auth.js';
import { ControlTokenRenewal } from '../src/runtime/control-token-renewal.js';

const MINUTE = 60_000;

describe('ControlTokenRenewal', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function make(renew: () => Promise<boolean>) {
    const onFatal = vi.fn();
    const onGiveUp = vi.fn();
    const renewal = new ControlTokenRenewal({ renew, onFatal, onGiveUp });
    return { renewal, onFatal, onGiveUp };
  }

  it('renews at 80% of the token lifetime', async () => {
    const renew = vi.fn(async () => true);
    const { renewal } = make(renew);

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(80 * MINUTE - 1);
    expect(renew).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('backs off from 5 s, doubling, and gives up before the token expires', async () => {
    const renew = vi.fn(async () => false);
    const { renewal, onGiveUp } = make(renew);

    renewal.schedule(1); // renews at 48 s; 12 s left
    await vi.advanceTimersByTimeAsync(48_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(onGiveUp).toHaveBeenCalledTimes(1); // a 10 s wait would land at expiry
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('keeps retrying past a thrown non-fatal error', async () => {
    const renew = vi.fn().mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(true);
    const { renewal } = make(renew);

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(80 * MINUTE + 5_000);

    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('stops and reports a fatal auth error', async () => {
    const fatal = new AgentAuthFatalError('forced offline');
    const renew = vi.fn(async () => {
      throw fatal;
    });
    const { renewal, onFatal } = make(renew);

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(100 * MINUTE);

    expect(onFatal).toHaveBeenCalledWith(fatal);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('caps the backoff at 5 minutes', async () => {
    const renew = vi.fn(async () => false);
    const { renewal } = make(renew);

    renewal.schedule(24 * 60);
    await vi.advanceTimersByTimeAsync(0.8 * 24 * 60 * MINUTE); // first attempt
    await vi.advanceTimersByTimeAsync((5 + 10 + 20 + 40 + 80 + 160) * 1000); // six more
    expect(renew).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(renew).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(1);

    expect(renew).toHaveBeenCalledTimes(8);
  });

  it('re-arms at 80% of the token a renewal installed', async () => {
    let renewal!: ControlTokenRenewal;
    const renew = vi.fn(async () => {
      renewal.schedule(10);
      return true;
    });
    renewal = make(renew).renewal;

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    await vi.advanceTimersByTimeAsync(8 * MINUTE);

    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('renews within a minute of waking when the host slept past the due time', async () => {
    const renew = vi.fn(async () => true);
    const { renewal } = make(renew);

    renewal.schedule(100);
    vi.setSystemTime(Date.now() + 90 * MINUTE); // the timers did not run meanwhile
    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(renew).toHaveBeenCalledTimes(1);
  });

  it('recovers a refused token with one renewal, and reports a refused renewal', async () => {
    const renew = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const { renewal } = make(renew);

    await expect(renewal.recover()).resolves.toBe(true);
    await expect(renewal.recover()).resolves.toBe(false);
  });

  it('runs a renewal requested during one in flight once that one finishes, once', async () => {
    let finish!: (renewed: boolean) => void;
    const renew = vi.fn(() => new Promise<boolean>((r) => (finish = r)));
    const { renewal } = make(renew);

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    renewal.renewNow();
    renewal.renewNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(renew).toHaveBeenCalledTimes(1);
    finish(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(renew).toHaveBeenCalledTimes(2);
  });

  it('does not report a fatal error from a renewal that outlived stop()', async () => {
    let fail!: (err: unknown) => void;
    const renew = vi.fn(() => new Promise<boolean>((_resolve, reject) => (fail = reject)));
    const { renewal, onFatal } = make(renew);

    renewal.schedule(100);
    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    renewal.stop();
    fail(new AgentAuthFatalError('forced offline'));
    await vi.advanceTimersByTimeAsync(0);

    expect(renew).toHaveBeenCalledTimes(1);
    expect(onFatal).not.toHaveBeenCalled();
  });

  it('renews at once on request, and not at all once stopped', async () => {
    const renew = vi.fn(async () => true);
    const { renewal } = make(renew);

    renewal.renewNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(renew).not.toHaveBeenCalled(); // nothing scheduled yet

    renewal.schedule(100);
    renewal.renewNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(renew).toHaveBeenCalledTimes(1);

    renewal.schedule(100);
    renewal.stop();
    await vi.advanceTimersByTimeAsync(100 * MINUTE);
    expect(renew).toHaveBeenCalledTimes(1);
  });
});
