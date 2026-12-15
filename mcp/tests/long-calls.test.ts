import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectTask, sendTask, type ToolDeps, type ToolResult } from '../src/tools.js';
import type { ToolCallContext } from '../src/long-call.js';
import { createHttpRequestScopeBuilder, createTaskClientCache } from '../src/http-deps.js';
import { makeFakeClient, makeFakeDeps, makeFakeSession, pendingSession } from './helpers.js';
import { mcpAccessToken } from './oauth-fixtures.js';

type LongCall = (deps: ToolDeps, timeoutMs: number | undefined, ctx?: ToolCallContext) => Promise<ToolResult>;

const LONG_CALLS: Array<[string, LongCall]> = [
  ['send_task', (deps, timeoutMs, ctx) => sendTask({ agentName: 'echo', message: 'hi', timeoutMs }, deps, ctx)],
  ['connect_task', (deps, timeoutMs, ctx) => connectTask({ taskId: 't1', timeoutMs }, deps, ctx)],
];

/** The limits the real http request scope sets, over fake tool deps. */
function httpLimits(): Pick<ToolDeps, 'maxTimeoutMs' | 'progressIntervalMs'> {
  const cache = createTaskClientCache({ maxEntries: 1, idleTtlMs: 1000 });
  const { deps, close } = createHttpRequestScopeBuilder(cache)(mcpAccessToken());
  close();
  cache.destroyAll();
  return { maxTimeoutMs: deps.maxTimeoutMs, progressIntervalMs: deps.progressIntervalMs };
}

describe.each(LONG_CALLS)('%s timeoutMs', (_tool, call) => {
  function depsWithSpy(limits: Pick<ToolDeps, 'maxTimeoutMs' | 'progressIntervalMs'>) {
    const session = makeFakeSession();
    const waitForTerminal = vi.spyOn(session, 'waitForTerminal');
    const { deps } = makeFakeDeps({ client: makeFakeClient({ session }) });
    return { deps: { ...deps, ...limits }, waitForTerminal };
  }

  it.each([
    [900_000, 300_000],
    [120_000, 120_000],
    [undefined, 60_000],
    [0, 60_000],
  ])('over HTTP turns %s into %s', async (requested, expected) => {
    const { deps, waitForTerminal } = depsWithSpy(httpLimits());

    await call(deps, requested);

    expect(waitForTerminal).toHaveBeenCalledWith(expected);
  });

  it('passes 900000 through unchanged over stdio', async () => {
    const { deps, waitForTerminal } = depsWithSpy({});

    await call(deps, 900_000);

    expect(waitForTerminal).toHaveBeenCalledWith(900_000);
  });
});

describe.each(LONG_CALLS)('%s while the task runs', (_tool, call) => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(progressEvents?: Array<{ message?: string }>) {
    const pending = pendingSession(progressEvents);
    const { deps } = makeFakeDeps({ client: makeFakeClient({ session: pending.session }) });
    const sendNotification = vi.fn<NonNullable<ToolCallContext['sendNotification']>>().mockResolvedValue(undefined);
    const controller = new AbortController();
    return { ...pending, deps, sendNotification, controller };
  }

  it.each([
    ['completes', 'finish'],
    ['rejects', 'fail'],
  ] as const)('sends progress every 20 s with a progressToken, forwards task progress, and stops once the wait %s', async (_ending, end) => {
    const running = setup([{ message: 'step 1' }]);
    const { deps, sendNotification, controller } = running;
    const ctx = { signal: controller.signal, _meta: { progressToken: 'p1' }, sendNotification };

    const result = call({ ...deps, ...httpLimits() }, 120_000, ctx);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(40_000);
    running[end]();
    const { isError } = await result;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(isError ?? false).toBe(end === 'fail');
    expect(sendNotification.mock.calls.map(([n]) => [n.params.progressToken, n.params.progress])).toEqual([
      ['p1', 1],
      ['p1', 20_000],
      ['p1', 40_000],
    ]);
    expect(sendNotification.mock.calls[0][0].params.message).toBe('step 1');
  });

  it.each([
    ['while the task runs', 'at once'],
    ['after the call answered', 'later'],
  ] as const)('answers when a progress notification fails %s, leaving no unhandled rejection', async (_when, failure) => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const { deps, sendNotification, controller, finish } = setup([{ message: 'step 1' }]);
      const rejectLater: Array<() => void> = [];
      sendNotification.mockImplementation(() =>
        failure === 'at once'
          ? Promise.reject(new Error('transport closed'))
          : new Promise<void>((_resolve, reject) => rejectLater.push(() => reject(new Error('transport closed')))),
      );
      const ctx = { signal: controller.signal, _meta: { progressToken: 'p1' }, sendNotification };

      const result = call({ ...deps, ...httpLimits() }, 120_000, ctx);
      await vi.advanceTimersByTimeAsync(20_000);
      finish();
      const { isError } = await result;
      for (const reject of rejectLater) reject();
      vi.useRealTimers();
      await new Promise((r) => setTimeout(r, 0));

      expect(isError ?? false).toBe(false);
      expect(sendNotification).toHaveBeenCalledTimes(2);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('sends no progress without a progressToken, or over stdio', async () => {
    for (const [limits, meta] of [
      [httpLimits(), undefined],
      [{}, { progressToken: 'p1' }],
    ] as const) {
      const { deps, sendNotification, controller, finish } = setup();
      const result = call({ ...deps, ...limits }, 120_000, { signal: controller.signal, _meta: meta, sendNotification });
      await vi.advanceTimersByTimeAsync(60_000);
      finish();
      await result;

      expect(sendNotification).not.toHaveBeenCalled();
    }
  });

  it('closes the task session at once when the caller left before it opened', async () => {
    const { deps, session, controller } = setup();
    controller.abort();

    const result = await call({ ...deps, ...httpLimits() }, 120_000, { signal: controller.signal });

    expect(result.isError).toBe(true);
    expect(session.closeMock).toHaveBeenCalled();
  });
});
