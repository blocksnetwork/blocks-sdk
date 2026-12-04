import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPubNubClient } from '../src/runtime/pubnub-client.js';
import { startAgentInstance } from '../src/runtime/agent-instance.js';
import { AgentAuth, type ControlToken } from '../src/runtime/agent-auth.js';
import { SESSION_WIRE_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '../src/runtime/protocol-version.js';
import { makeTestCard } from './helpers/test-card.js';
import { mintedInstanceId } from './helpers/minted-instance-id.js';

const TEST_AGENT_ID = 'dddddddd-4444-4444-4444-444444444444';

// The refresh answer the fake backend gives a renewal; the test sets it.
let renewalAnswer: Record<string, unknown> = {};
let connectTtlMinutes: number | undefined = 1440;
// When set, the fake backend holds a refresh until it resolves.
let holdRefresh: Promise<void> | undefined;
const refreshBodies: Array<Record<string, unknown>> = [];

const originalFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: { body?: unknown }) => {
    const ok = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body });
    if (url.includes('config.json') || url.includes('/cdm')) {
      return ok({
        api: { baseUrl: 'http://test-host' },
        playground: { publishKey: 'pub-pg', subscribeKey: 'sub-pg' },
        network: { publishKey: 'pub-net', subscribeKey: 'sub-net' },
      });
    }
    if (url.includes('/registry/agents?')) {
      const agentName = decodeURIComponent(url.match(/agentName=([^&]+)/)?.[1] ?? 'unknown');
      return ok({ agent: { agentName, billingMode: 'free', listing: 'public' } });
    }
    if (url.endsWith('/auth/agent/refresh')) {
      refreshBodies.push(JSON.parse(String(init?.body)));
      await holdRefresh;
      return ok({ accessToken: 'jwt-2', refreshToken: 'rt-2', expiresIn: 60, ...renewalAnswer });
    }
    return ok({
      accessToken: 'jwt-1',
      refreshToken: 'rt-1',
      expiresIn: 60,
      agentId: TEST_AGENT_ID,
      controlChannel: `agent.${TEST_AGENT_ID}.control`,
      instanceId: mintedInstanceId(init),
      pamToken: 'instance-24h',
      ...(connectTtlMinutes !== undefined ? { pamTokenTtlMinutes: connectTtlMinutes } : {}),
    });
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

vi.mock('../src/runtime/pubnub-client.js', () => ({
  createPubNubClient: vi.fn(() => ({
    publish: vi.fn(async () => ({ timetoken: Date.now().toString() })),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    setFilterExpression: vi.fn(),
    setToken: vi.fn(),
    setState: vi.fn(async () => ({})),
    destroy: vi.fn(),
    reconnect: vi.fn(),
    hereNow: vi.fn(async () => ({ channels: {} })),
  })),
}));

const mocked = vi.mocked(createPubNubClient);

beforeEach(() => {
  mocked.mockClear();
  refreshBodies.length = 0;
});

async function deniedSessionWireInstance(agentName: string, settle = 50) {
  const handle = await startAgentInstance({ agentName, baseUrl: 'http://test-host', card: makeTestCard() });
  await new Promise((r) => setTimeout(r, 50));
  const index = mocked.mock.calls.findIndex(
    ([cfg]) => typeof cfg.userId === 'string' && cfg.userId.startsWith(`AG-${agentName}-`),
  );
  const control = mocked.mock.results[index]?.value as Record<string, ReturnType<typeof vi.fn>>;
  const main = control.addListener.mock.calls
    .map(([l]) => l as { status?: (e: unknown) => void; message?: unknown })
    .find((l) => typeof l.status === 'function' && typeof l.message === 'function');
  main!.status!({ category: 'PNAccessDeniedCategory', operation: 'PNSubscribeOperation', statusCode: 403 });
  await new Promise((r) => setTimeout(r, settle));
  return { handle, control };
}

describe('a session-wire instance whose control token PubNub refuses', () => {
  it('renews it, naming itself, and reconnects instead of going silent', async () => {
    renewalAnswer = { pamToken: 'instance-renewed', pamTokenTtlMinutes: 1440 };

    const { handle, control } = await deniedSessionWireInstance('ct_recover');

    expect(refreshBodies).toEqual([{ refreshToken: 'rt-1', instanceId: expect.stringMatching(/^AG-ct_recover-/) }]);
    expect(control.setToken.mock.calls.map(([t]) => t)).toEqual(['instance-24h', 'instance-renewed']);
    expect(control.reconnect).toHaveBeenCalledTimes(1);
    expect(control.destroy).not.toHaveBeenCalled();
    handle.stop();
  });

  it('does not reconnect once stopped while its renewal was in flight', async () => {
    renewalAnswer = { pamToken: 'instance-renewed', pamTokenTtlMinutes: 1440 };
    let release!: () => void;
    holdRefresh = new Promise((r) => (release = r));

    const { handle, control } = await deniedSessionWireInstance('ct_stopped', 0);
    handle.stop();
    release();
    holdRefresh = undefined;
    await new Promise((r) => setTimeout(r, 50));

    expect(refreshBodies).toHaveLength(1);
    expect(control.reconnect).not.toHaveBeenCalled();
  });

  it('goes silent as before when the renewal brings no token', async () => {
    renewalAnswer = {};

    const { handle, control } = await deniedSessionWireInstance('ct_refused');

    expect(refreshBodies).toHaveLength(1);
    expect(control.reconnect).not.toHaveBeenCalled();
    expect(control.destroy).toHaveBeenCalled();
    handle.stop();
  });
});

describe('the Presence declaration of a session-wire instance', () => {
  function controlOf(agentName: string) {
    const index = mocked.mock.calls.findIndex(
      ([cfg]) => typeof cfg.userId === 'string' && cfg.userId.startsWith(`AG-${agentName}-`),
    );
    return mocked.mock.results[index]?.value as Record<string, ReturnType<typeof vi.fn>>;
  }
  const declared = (control: Record<string, ReturnType<typeof vi.fn>>) =>
    control.setState.mock.calls.map(([arg]) => (arg as { state: { protocolVersions: string[] } }).state.protocolVersions);

  it('names the session-wire version once connect gave it a token it renews', async () => {
    const handle = await startAgentInstance({ agentName: 'ct_declares', baseUrl: 'http://test-host', card: makeTestCard() });
    await new Promise((r) => setTimeout(r, 50));

    expect(declared(controlOf('ct_declares'))[0]).toEqual([...SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]);
    handle.stop();
  });

  it('adds it, and drops the cached StartTask token, when a later refresh brings a renewable token', async () => {
    connectTtlMinutes = undefined;
    const onControlToken = vi.spyOn(AgentAuth.prototype, 'onControlToken');
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    try {
      const handle = await startAgentInstance({
        agentName: 'ct_promote',
        baseUrl: 'http://test-host',
        card: makeTestCard(),
        handler: async () => {
          await held;
          return {};
        },
      });
      await new Promise((r) => setTimeout(r, 50));
      const control = controlOf('ct_promote');
      const main = control.addListener.mock.calls
        .map(([l]) => l as { message?: (e: unknown) => void; status?: unknown })
        .find((l) => typeof l.message === 'function' && typeof l.status === 'function');
      expect(declared(control)[0]).toEqual([...SUPPORTED_PROTOCOL_VERSIONS]);

      main!.message!({
        channel: `agent.${TEST_AGENT_ID}.control`,
        message: {
          type: 'StartTask',
          taskId: 'ct-promote-task',
          taskKind: 'request',
          ownerId: 'alice',
          callerClaims: { sub: 'alice' },
          writeToken: 'task-write',
          controlToken: 'start-task-30-day',
        },
        userMetadata: { broadcast: 'true' },
      });
      await new Promise((r) => setTimeout(r, 50));
      const renewed = onControlToken.mock.calls.at(-1)![0] as (t: ControlToken) => void;
      renewed({ pamToken: 'own-renewable', ttlMinutes: 1440 });
      await vi.waitFor(() =>
        expect(declared(control).at(-1)).toEqual([...SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]),
      );
      const beforeCompletion = control.setState.mock.calls.length;
      release();
      await vi.waitFor(() => expect(control.setState.mock.calls.length).toBeGreaterThan(beforeCompletion));

      expect(control.setToken.mock.calls.map(([t]) => t).at(-1)).toBe('own-renewable');
      handle.stop();
    } finally {
      release();
      onControlToken.mockRestore();
      connectTtlMinutes = 1440;
    }
  });
});

describe('a running session-wire instance', () => {
  beforeEach(() => {
    connectTtlMinutes = 1;
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });
  afterEach(() => {
    connectTtlMinutes = 1440;
    vi.useRealTimers();
  });

  function controlClients(agentName: string) {
    return mocked.mock.calls
      .map(([cfg], i) => ({ cfg, pn: mocked.mock.results[i]?.value as Record<string, ReturnType<typeof vi.fn>> }))
      .filter(({ cfg }) => typeof cfg.userId === 'string' && cfg.userId.startsWith(`AG-${agentName}-`))
      .map(({ pn }) => pn);
  }

  it('renews at 80% of each token it installs, naming itself', async () => {
    renewalAnswer = { pamToken: 'renewed', pamTokenTtlMinutes: 1 };
    const handle = await startAgentInstance({ agentName: 'ct_cycle', baseUrl: 'http://test-host', card: makeTestCard() });
    await vi.advanceTimersByTimeAsync(100);
    const [control] = controlClients('ct_cycle');

    await vi.advanceTimersByTimeAsync(48_000);
    expect(refreshBodies).toEqual([{ refreshToken: 'rt-1', instanceId: expect.stringMatching(/^AG-ct_cycle-/) }]);
    await vi.advanceTimersByTimeAsync(48_000);

    expect(refreshBodies).toHaveLength(2);
    expect(control.setToken.mock.calls.map(([t]) => t)).toEqual(['instance-24h', 'renewed', 'renewed']);
    handle.stop();
  });

  it('replaces the 30-day token a SwitchEnvironment brings with its own, at once', async () => {
    renewalAnswer = { pamToken: 'renewed-network', pamTokenTtlMinutes: 1440 };
    const handle = await startAgentInstance({ agentName: 'ct_switch', baseUrl: 'http://test-host', card: makeTestCard() });
    await vi.advanceTimersByTimeAsync(100);
    const [control] = controlClients('ct_switch');
    const main = control.addListener.mock.calls
      .map(([l]) => l as { message?: (e: unknown) => void; status?: unknown })
      .find((l) => typeof l.message === 'function' && typeof l.status === 'function');

    main!.message!({
      channel: `agent.${TEST_AGENT_ID}.control`,
      message: { type: 'SwitchEnvironment', environment: 'network', pamToken: 'switch-30-day' },
    });
    await vi.advanceTimersByTimeAsync(100);

    const switched = controlClients('ct_switch').at(-1)!;
    expect(switched).not.toBe(control);
    expect(refreshBodies).toEqual([{ refreshToken: 'rt-1', instanceId: expect.stringMatching(/^AG-ct_switch-/) }]);
    expect(switched.setToken.mock.calls.map(([t]) => t)).toEqual(['switch-30-day', 'renewed-network']);
    handle.stop();
  });
});
