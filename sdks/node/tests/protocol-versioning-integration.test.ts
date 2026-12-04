/**
 * Integration tests for protocol versioning: registration payload and RPC headers.
 *
 * Covers:
 * - Registration payload includes sdkVersion, protocolVersions, preferredProtocolVersion, cliVersion
 * - RPC header emission (Blocks-Protocol-Version)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CURRENT_PROTOCOL_VERSION, PROTOCOL_VERSION_HEADER, SDK_VERSION, SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION } from '../src/runtime/protocol-version.js';
import { StaticAuthProvider } from '../src/runtime/auth-provider.js';

// ============================================================================
// 1. Registration payload tests
// ============================================================================

describe('registration payload includes version fields', () => {
  let savedCliVersion: string | undefined;

  function mockAgentAuth(result: Record<string, unknown> = { instanceId: 'AG-test_agent-minted' }) {
    return { init: vi.fn().mockResolvedValue({ pamToken: 'pam-test', ...result }) };
  }

  beforeEach(() => {
    savedCliVersion = process.env.BLOCKS_CLI_VERSION;
    delete process.env.BLOCKS_CLI_VERSION;
  });

  afterEach(() => {
    if (savedCliVersion !== undefined) process.env.BLOCKS_CLI_VERSION = savedCliVersion;
    else delete process.env.BLOCKS_CLI_VERSION;
  });

  it('sends sdkVersion, protocolVersions, and preferredProtocolVersion', async () => {
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const auth = mockAgentAuth();

    await connectAgent('test_agent', {
      baseUrl: 'http://test-api.example.com',
      agentAuth: auth as any,
    });

    expect(auth.init).toHaveBeenCalledTimes(1);
    const payload = auth.init.mock.calls[0][0];

    expect(payload.sdkVersion).toBe(SDK_VERSION);
    expect(payload).not.toHaveProperty('instanceId');
    expect(payload.protocolVersions).toEqual([...SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]);
    expect(payload.preferredProtocolVersion).toBe(CURRENT_PROTOCOL_VERSION);
  });

  it('falls back to a locally chosen instanceId when the backend does not mint', async () => {
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const { AgentAuthHttpError } = await import('../src/runtime/agent-auth.js');
    // The answer a backend from before minting gives an id-less connect.
    const auth = {
      init: vi
        .fn()
        .mockRejectedValueOnce(new AgentAuthHttpError(400, 'Agent registration failed: instanceId: Invalid input: expected string, received undefined'))
        .mockResolvedValueOnce({ pamToken: 'pam-test' }),
    };

    const result = await connectAgent('test_agent', { baseUrl: 'http://test-api.example.com', agentAuth: auth as any });

    const legacy = auth.init.mock.calls[1][0];
    expect(legacy.instanceId).toMatch(/^AG-test_agent-[0-9a-f-]{36}$/);
    expect(legacy.protocolVersions).toEqual([CURRENT_PROTOCOL_VERSION]);
    expect(result.instanceId).toBe(legacy.instanceId);
  });

  it('falls back at most once, and never for a caller-chosen instanceId', async () => {
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const { AgentAuthHttpError } = await import('../src/runtime/agent-auth.js');
    const refused = () => new AgentAuthHttpError(400, 'Agent registration failed: instanceId: must start with AG-{agentName}-');

    const twice = { init: vi.fn().mockRejectedValue(refused()) };
    await expect(
      connectAgent('test_agent', { baseUrl: 'http://test-api.example.com', agentAuth: twice as any }),
    ).rejects.toThrow(/instanceId/);
    expect(twice.init).toHaveBeenCalledTimes(2);

    const own = { init: vi.fn().mockRejectedValue(refused()) };
    await expect(
      connectAgent('test_agent', { instanceId: 'AG-test_agent-own', baseUrl: 'http://test-api.example.com', agentAuth: own as any }),
    ).rejects.toThrow(/instanceId/);
    expect(own.init).toHaveBeenCalledTimes(1);
  });

  it('does not fall back on a 400 about anything else', async () => {
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const { AgentAuthHttpError } = await import('../src/runtime/agent-auth.js');
    const auth = {
      init: vi.fn().mockRejectedValue(new AgentAuthHttpError(400, 'Agent registration failed: listing: Invalid option')),
    };

    await expect(
      connectAgent('test_agent', { baseUrl: 'http://test-api.example.com', agentAuth: auth as any }),
    ).rejects.toThrow(/listing/);
    expect(auth.init).toHaveBeenCalledTimes(1);
  });

  it('leaves the session-wire version out when the caller brings its own instanceId', async () => {
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    // An answer without instanceId, as a backend from before minting gives.
    const auth = mockAgentAuth({});

    const result = await connectAgent('test_agent', {
      instanceId: 'AG-test_agent-own',
      baseUrl: 'http://test-api.example.com',
      agentAuth: auth as any,
    });

    const payload = auth.init.mock.calls[0][0];
    expect(payload.instanceId).toBe('AG-test_agent-own');
    expect(payload.protocolVersions).toEqual([CURRENT_PROTOCOL_VERSION]);
    expect(result.instanceId).toBe('AG-test_agent-own');
  });

  it('includes cliVersion when BLOCKS_CLI_VERSION env is set', async () => {
    process.env.BLOCKS_CLI_VERSION = '1.2.3';
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const auth = mockAgentAuth();

    await connectAgent('test_agent', {
      instanceId: 'AG-test-123',
      baseUrl: 'http://test-api.example.com',
      agentAuth: auth as any,
    });

    const payload = auth.init.mock.calls[0][0];
    expect(payload.cliVersion).toBe('1.2.3');
  });

  it('omits cliVersion when BLOCKS_CLI_VERSION env is not set', async () => {
    delete process.env.BLOCKS_CLI_VERSION;
    const { connectAgent } = await import('../src/runtime/agent-registry.js');
    const auth = mockAgentAuth();

    await connectAgent('test_agent', {
      instanceId: 'AG-test-123',
      baseUrl: 'http://test-api.example.com',
      agentAuth: auth as any,
    });

    const payload = auth.init.mock.calls[0][0];
    expect(payload.cliVersion).toBeUndefined();
  });
});

// ============================================================================
// 2. RPC header tests
// ============================================================================

describe('RPC client sends Blocks-Protocol-Version header', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('includes Blocks-Protocol-Version header on every RPC call', async () => {
    const { callRpc } = await import('../src/runtime/rpc-client.js');

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: 'x', result: { ok: true } }),
    });

    await callRpc(
      { subscribeKey: 'sub-c-test', baseUrl: 'http://localhost:3001' },
      'TestMethod',
      {},
    );

    const [, init] = fetchSpy.mock.calls[0];
    expect(init.headers[PROTOCOL_VERSION_HEADER]).toBe(CURRENT_PROTOCOL_VERSION);
  });

  it('sends header alongside Authorization when authProvider is present', async () => {
    const { callRpc } = await import('../src/runtime/rpc-client.js');

    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: 'x', result: {} }),
    });

    await callRpc(
      { subscribeKey: 'sub-c-test', authProvider: new StaticAuthProvider('my-jwt'), baseUrl: 'http://localhost:3001' },
      'Method',
      {},
    );

    const [, init] = fetchSpy.mock.calls[0];
    expect(init.headers[PROTOCOL_VERSION_HEADER]).toBe(CURRENT_PROTOCOL_VERSION);
    expect(init.headers['Authorization']).toBe('Bearer my-jwt');
  });
});
