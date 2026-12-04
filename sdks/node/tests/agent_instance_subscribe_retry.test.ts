/**
 * Silent-park fix: the long-lived control client must opt
 * into unbounded subscribe retry (subscribeRetryUnbounded:true) so the
 * PubNub Event Engine never exhausts its retry budget and parks in
 * RECEIVE_FAILED. Short-lived per-task / per-stream clients must opt
 * out so a stuck task fails cleanly rather than looping forever.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { createPubNubClient } from '../src/runtime/pubnub-client.js';
import { startAgentInstance } from '../src/runtime/agent-instance.js';
import { makeTestCard } from './helpers/test-card.js';
import { mintedInstanceId } from './helpers/minted-instance-id.js';

const TEST_AGENT_ID = 'cccccccc-3333-3333-3333-333333333333';

const originalFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: { body?: unknown }) => {
    if (url.includes('config.json') || url.includes('/cdm')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          api: { baseUrl: 'http://test-host' },
          playground: { publishKey: 'pub-pg', subscribeKey: 'sub-pg' },
          network: { publishKey: 'pub-net', subscribeKey: 'sub-net' },
        }),
      };
    }
    if (url.includes('/registry/agents?')) {
      // Derive agentName from the query string so multiple test cases
      // can share this fetch mock without each agent's startAgentInstance
      // call mismatching against a hard-coded name.
      const match = url.match(/agentName=([^&]+)/);
      const agentName = match ? decodeURIComponent(match[1]) : 'unknown';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          agent: {
            agentName,
            billingMode: 'free',
            listing: 'public',
          },
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        accessToken: 'mock-jwt',
        refreshToken: 'mock-refresh',
        expiresIn: 3600,
        agentId: TEST_AGENT_ID,
        controlChannel: `agent.${TEST_AGENT_ID}.control`,
        instanceId: mintedInstanceId(init),
      }),
    };
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = originalFetch;
});

// Mock createPubNubClient with a spy so we can inspect every call's
// arguments. Returns a minimal PubNub stub.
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
});

describe('subscribe retry budget per client kind', () => {
  it('control client (SDK-constructed) opts into unbounded subscribe retry', async () => {
    // Don't pass opts.pubnub — force the SDK to call createPubNubClient
    // for the control client. baseUrl supplies the registry endpoint
    // resolution that the SDK needs at boot.
    const { stop } = await startAgentInstance({
      agentName: 'subretry_control',
      baseUrl: 'http://test-host',
      card: makeTestCard(),
    });
    // Allow the registration .then() to resolve.
    await new Promise((r) => setTimeout(r, 50));

    expect(mocked).toHaveBeenCalled();
    const controlCall = mocked.mock.calls.find(([cfg]) =>
      // The control client runs under the id the backend minted, not one made locally.
      cfg.userId === mintedInstanceId({ body: JSON.stringify({ agentName: 'subretry_control' }) }),
    );
    expect(controlCall, 'control client createPubNubClient call not found').toBeDefined();
    expect(controlCall![0].subscribeRetryUnbounded).toBe(true);

    stop();
  });

  it('control client has a connectivity status listener (visibility during outage)', async () => {
    const { stop } = await startAgentInstance({
      agentName: 'subretry_connectivity',
      baseUrl: 'http://test-host',
      card: makeTestCard(),
    });
    await new Promise((r) => setTimeout(r, 50));

    // Find the createPubNubClient call for the control client.
    const controlCall = mocked.mock.calls.find(([cfg]) =>
      cfg.userId === mintedInstanceId({ body: JSON.stringify({ agentName: 'subretry_connectivity' }) }),
    );
    expect(controlCall, 'control client createPubNubClient call not found').toBeDefined();

    // Get the mock PubNub stub returned for this call.
    const stubIndex = mocked.mock.calls.indexOf(controlCall!);
    const stubPn = mocked.mock.results[stubIndex]?.value as {
      addListener: ReturnType<typeof vi.fn>;
    };
    expect(stubPn).toBeDefined();

    // At least one addListener call must include a status handler.
    const hasConnectivityListener = stubPn.addListener.mock.calls.some(
      ([arg]) => arg && typeof (arg as Record<string, unknown>).status === 'function',
    );
    expect(hasConnectivityListener).toBe(true);

    // Verify no onRetry was passed to createPubNubClient.
    expect(controlCall![0]).not.toHaveProperty('onRetry');

    stop();
  });

  it('connectivity listener emits neutral category names and no PubNub vocabulary', async () => {
    const logSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { stop } = await startAgentInstance({
      agentName: 'subretry_hygiene',
      baseUrl: 'http://test-host',
      card: makeTestCard(),
    });
    await new Promise((r) => setTimeout(r, 50));

    // Pull the connectivity listener off the stub and synthesize transport
    // status events.
    const controlCall = mocked.mock.calls.find(([cfg]) =>
      cfg.userId === mintedInstanceId({ body: JSON.stringify({ agentName: 'subretry_hygiene' }) }),
    );
    const stubIndex = mocked.mock.calls.indexOf(controlCall!);
    const stubPn = mocked.mock.results[stubIndex]?.value as {
      addListener: ReturnType<typeof vi.fn>;
    };
    const connectivityListener = stubPn.addListener.mock.calls
      .map(([arg]) => arg as { status?: (e: unknown) => void })
      .find((l) => typeof l?.status === 'function' && typeof (l as any)?.message !== 'function');
    expect(connectivityListener).toBeDefined();

    connectivityListener!.status!({ category: 'PNNetworkDownCategory' });
    connectivityListener!.status!({ category: 'PNReconnectedCategory' });

    const allOutput = [
      ...logSpy.mock.calls.flat(),
      ...infoSpy.mock.calls.flat(),
    ]
      .map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))
      .join('\n');

    expect(allOutput).toContain('connectivity degraded: network_down');
    expect(allOutput).toContain('connectivity restored');
    expect(allOutput).toContain('"event":"transport_degraded"');
    expect(allOutput).toContain('"event":"transport_restored"');
    expect(allOutput).not.toContain('PubNub');
    expect(allOutput).not.toContain('PNNetworkDownCategory');
    expect(allOutput).not.toContain('PNReconnectedCategory');
    expect(allOutput).not.toContain('pubnub_');

    logSpy.mockRestore();
    infoSpy.mockRestore();
    stop();
  });
});
