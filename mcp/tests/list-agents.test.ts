import { describe, it, expect } from 'vitest';
import { listAgents } from '../src/tools.js';
import { listAllAgentsAuthenticated } from '../src/registry-list.js';
import { fetchAgentStatus, MAX_AGENT_NAMES } from '../src/agent-status.js';
import { makeFakeDeps } from './helpers.js';

// A status response where every named agent has one online instance, so the
// default online-only filter is a no-op for these agents.
function allOnline(...names: string[]) {
  const agents: Record<string, unknown> = {};
  for (const name of names) {
    agents[name] = { agentName: name, instances: [], onlineCount: 1, taskCount: 0 };
  }
  return { agents };
}

describe('list_agents', () => {
  it('renders one row per agent with tag names joined by commas', async () => {
    const { deps } = makeFakeDeps({
      listAgentsResult: {
        agents: [
          {
            agentName: 'alice',
            name: 'Alice',
            listing: 'public',
            orgName: 'Hamilton Labs',
            tags: [
              { id: 'translate', name: 'Translate' },
              { id: 'summarize', name: 'Summarize' },
            ],
          },
          { agentName: 'bob', listing: 'private' },
        ],
        totalCount: 2,
      },
      agentStatusResult: allOnline('alice', 'bob'),
    });

    const res = await listAgents({}, deps);
    const lines = res.content[0].text.split('\n');
    // Row format: agentName | displayName | provider | listing | tags
    expect(lines).toEqual([
      'Agents (2 online of 2 total):',
      'alice | Alice | Hamilton Labs | public | Translate, Summarize',
      'bob | bob |  | private | ',
    ]);
  });

  it('forwards baseUrl, tag, listing, limit (as maxAgents) to the registry helper', async () => {
    const { deps, mocks } = makeFakeDeps({ baseUrl: 'http://api.test' });

    await listAgents(
      { tag: 'translate', listing: 'private', limit: 25 },
      deps,
    );

    expect(mocks.listAgents).toHaveBeenCalledWith({
      baseUrl: 'http://api.test',
      getApiKey: expect.any(Function),
      tag: 'translate',
      listing: 'private',
      maxAgents: 25,
    });
  });

  it('forwards the provider filter to the registry helper', async () => {
    const { deps, mocks } = makeFakeDeps();

    await listAgents({ provider: 'Acme Corp' }, deps);

    expect(mocks.listAgents).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'Acme Corp' }),
    );
  });

  it('defaults to "public" for missing listing and uses agentName when name is absent', async () => {
    const { deps } = makeFakeDeps({
      listAgentsResult: {
        agents: [{ agentName: 'naked', tags: [] }],
        totalCount: 1,
      },
      agentStatusResult: allOnline('naked'),
    });

    const res = await listAgents({}, deps);
    expect(res.content[0].text).toContain('naked | naked |  | public |');
  });

  it('uses the online agent count for the header, falling back to length for total', async () => {
    const { deps } = makeFakeDeps({
      listAgentsResult: { agents: [{ agentName: 'a' }, { agentName: 'b' }] },
      agentStatusResult: allOnline('a', 'b'),
    });

    const res = await listAgents({}, deps);
    expect(res.content[0].text.split('\n')[0]).toBe('Agents (2 online of 2 total):');
  });

  it('reports the registry total separately from the online count', async () => {
    const { deps } = makeFakeDeps({
      listAgentsResult: {
        agents: [{ agentName: 'online' }, { agentName: 'offline' }],
        totalCount: 50,
      },
      agentStatusResult: {
        agents: {
          online: { agentName: 'online', instances: [], onlineCount: 1, taskCount: 0 },
          offline: { agentName: 'offline', instances: [], onlineCount: 0, taskCount: 0 },
        },
      },
    });

    const res = await listAgents({}, deps);
    expect(res.content[0].text.split('\n')[0]).toBe('Agents (1 online of 50 total):');
  });

  it('drops offline agents by default, keeping only those with online instances', async () => {
    const { deps, mocks } = makeFakeDeps({
      listAgentsResult: {
        agents: [
          { agentName: 'online', name: 'Online' },
          { agentName: 'offline', name: 'Offline' },
        ],
        totalCount: 2,
      },
      agentStatusResult: {
        agents: {
          online: { agentName: 'online', instances: [], onlineCount: 1, taskCount: 0 },
          offline: { agentName: 'offline', instances: [], onlineCount: 0, taskCount: 0 },
        },
      },
    });

    const res = await listAgents({}, deps);
    const lines = res.content[0].text.split('\n');
    expect(lines).toEqual([
      'Agents (1 online of 2 total):',
      'online | Online |  | public | ',
    ]);
    expect(mocks.fetchAgentStatus).toHaveBeenCalledWith({
      baseUrl: 'http://api.test',
      apiKey: undefined,
      agentNames: ['online', 'offline'],
    });
  });

  it('includes offline agents and skips the status check when includeOffline is true', async () => {
    const { deps, mocks } = makeFakeDeps({
      listAgentsResult: {
        agents: [
          { agentName: 'online' },
          { agentName: 'offline' },
        ],
        totalCount: 2,
      },
    });

    const res = await listAgents({ includeOffline: true }, deps);
    expect(res.content[0].text.split('\n')[0]).toBe('Agents (2 of 2 total):');
    expect(mocks.fetchAgentStatus).not.toHaveBeenCalled();
  });

  it('drops agents whose names the status endpoint cannot query', async () => {
    const { deps } = makeFakeDeps({
      listAgentsResult: {
        agents: [
          { agentName: 'valid_name' },
          { agentName: 'has-dash' },
        ],
        totalCount: 2,
      },
      agentStatusResult: allOnline('valid_name'),
    });

    const res = await listAgents({}, deps);
    const lines = res.content[0].text.split('\n');
    expect(lines).toEqual([
      'Agents (1 online of 2 total):',
      'valid_name | valid_name |  | public | ',
    ]);
  });

  it('sends the current key on every registry page and status batch', async () => {
    const agentCount = MAX_AGENT_NAMES + 1;
    const names = Array.from({ length: agentCount }, (_, i) => `agent_${i}`);
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      requests.push(`${url.pathname} ${(init?.headers as Record<string, string>).Authorization}`);
      const body = url.pathname.endsWith('/registry/agents')
        ? url.searchParams.has('cursor')
          ? { agents: names.slice(MAX_AGENT_NAMES).map((agentName) => ({ agentName })), next: null }
          : { agents: names.slice(0, MAX_AGENT_NAMES).map((agentName) => ({ agentName })), next: 'p2' }
        : allOnline(...url.searchParams.get('agentNames')!.split(','));
      return new Response(JSON.stringify(body));
    }) as typeof fetch;
    let issued = 0;
    const { deps } = makeFakeDeps();
    deps.getApiKey = () => `token_${++issued}`;
    deps.listAgents = (opts) => listAllAgentsAuthenticated({ ...opts, fetchImpl });
    deps.fetchAgentStatus = (opts) => fetchAgentStatus({ ...opts, fetchImpl });

    const res = await listAgents({}, deps);

    expect(res.content[0].text.split('\n')[0]).toBe(`Agents (${agentCount} online of ${agentCount} total):`);
    expect(requests).toEqual([
      '/api/v1/registry/agents Bearer token_1',
      '/api/v1/registry/agents Bearer token_2',
      '/api/v1/agent-status Bearer token_3',
      '/api/v1/agent-status Bearer token_4',
    ]);
  });
});
