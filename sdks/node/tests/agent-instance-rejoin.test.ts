// An instance the backend ended while it stayed connected reconnects under a new id.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type FakeRouteClient, fakeRouteClient } from './helpers/session-provider-fakes.js';
import { makeTestCard } from './helpers/test-card.js';

const AGENT_ID = 'aaaaaaaa-1111-2222-3333-444444444444';
const CONTROL_CHANNEL = `agent.${AGENT_ID}.control`;
const UUIDS = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
const idOf = (uuid: string) => `AG-rejoin_agent-${uuid}`;
const channelOf = (uuid: string) => `agent.${AGENT_ID}.${uuid}`;

const clients: FakeRouteClient[] = [];
vi.mock('../src/runtime/pubnub-client.js', () => ({
  createPubNubClient: vi.fn((config: { userId?: string }) => {
    const client = fakeRouteClient(config.userId ?? '');
    // Honours the instance filter, as PubNub does, so a message for another instance never arrives.
    const deliver = client.deliver.bind(client);
    let filter: string | undefined;
    client.deliver = (channel, publisher, message, meta) => {
      const target = (meta as { instance?: string } | undefined)?.instance;
      if (filter && target && !filter.includes(`'${target}'`)) return;
      deliver(channel, publisher, message, meta);
    };
    Object.assign(client, {
      setFilterExpression: vi.fn((expression: string) => {
        filter = expression;
      }),
      setState: vi.fn(async () => ({})),
      getUserId: () => config.userId,
    });
    clients.push(client);
    return client;
  }),
}));

vi.mock('../src/runtime/cdm-config.js', () => ({
  DEFAULT_CDM_URL: 'https://test-cdm.example.com/config.json',
  fetchCdmConfig: vi.fn().mockResolvedValue({
    playground: { publishKey: 'pub-c-pg', subscribeKey: 'sub-c-pg' },
    network: { publishKey: 'pub-c-nw', subscribeKey: 'sub-c-nw' },
    api: { baseUrl: 'http://localhost:3001' },
  }),
}));

vi.mock('../src/runtime/agent-registry.js', () => ({
  connectAgent: vi.fn(),
  getAgent: vi.fn().mockResolvedValue({
    agentName: 'rejoin_agent',
    listing: 'private',
    billingMode: 'free',
  }),
}));

import { connectAgent } from '../src/runtime/agent-registry.js';
import { startAgentInstance } from '../src/runtime/agent-instance.js';

const controlClientOf = (uuid: string) =>
  clients.find(
    (c) =>
      c.userId === idOf(uuid) &&
      (c.subscribe.mock.calls as unknown as [{ channels: string[] }][]).some(([a]) =>
        a.channels.includes(CONTROL_CHANNEL),
      ),
  );

describe('an instance the backend has ended', () => {
  let stop: (() => void) | undefined;
  beforeEach(() => {
    clients.length = 0;
    process.env.BLOCKS_API_KEY = 'bk_test-api-key-123';
    let n = 0;
    vi.mocked(connectAgent).mockReset().mockImplementation(async () => {
      const uuid = UUIDS[n++];
      return {
        pamToken: `control-${uuid}`,
        pamTokenTtlMinutes: 1440,
        agentId: AGENT_ID,
        controlChannel: CONTROL_CHANNEL,
        instanceChannel: channelOf(uuid),
        instanceId: idOf(uuid),
      };
    });
  });
  afterEach(() => stop?.());

  it('reconnects under a new instance id, with a new control client on its new instance channel', async () => {
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0]);
    expect(first?.subscribe).toHaveBeenCalledWith({ channels: [CONTROL_CHANNEL, channelOf(UUIDS[0])] });

    first!.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });

    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
    expect(connectAgent).toHaveBeenCalledTimes(2);
    expect(vi.mocked(connectAgent).mock.calls[1][1]).not.toHaveProperty('instanceId', idOf(UUIDS[0]));
    expect(controlClientOf(UUIDS[1])?.subscribe).toHaveBeenCalledWith({
      channels: [CONTROL_CHANNEL, channelOf(UUIDS[1])],
    });
    expect(first!.destroy).toHaveBeenCalled();
    expect(handle.instanceId).toBe(idOf(UUIDS[1]));
  });

  it('reconnects once however often instance_ended arrives', async () => {
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });

    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
    expect(connectAgent).toHaveBeenCalledTimes(2);
  });

  it('rejoins after a task fails and its onError rejects', async () => {
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
      handler: async () => {
        throw new Error('handler failed');
      },
      onError: async () => {
        throw new Error('onError failed');
      },
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    first.deliver(
      CONTROL_CHANNEL,
      'blocks-backend',
      { type: 'StartTask', taskId: 't1', ownerId: 'user-1', writeToken: 'w' },
      { instance: idOf(UUIDS[0]) },
    );
    await new Promise((r) => setTimeout(r, 50));

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });

    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
  });

  it('keeps taking tasks under its old id up to its concurrency, and rejoins only once all have ended', async () => {
    const finish = new Map<string, () => void>();
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      concurrency: 2,
      onExchange: () => ({}),
      handler: async (task) => {
        await new Promise<void>((resolve) => finish.set(task.taskId, resolve));
        return {};
      },
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    const startTask = (taskId: string) =>
      first.deliver(
        CONTROL_CHANNEL,
        'blocks-backend',
        { type: 'StartTask', taskId, ownerId: 'user-1', writeToken: 'w' },
        { instance: idOf(UUIDS[0]) },
      );
    startTask('t1');
    await vi.waitFor(() => expect(finish.has('t1')).toBe(true));

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    const lastState = () =>
      (first.setState.mock.calls.at(-1) as unknown as [{ state: Record<string, unknown> }])[0].state;
    await vi.waitFor(() => expect(lastState()).not.toHaveProperty('status', 'offered'));
    expect(lastState()).toMatchObject({ activeTasks: 1, concurrency: 2 });
    startTask('t2');

    await vi.waitFor(() => expect(finish.has('t2')).toBe(true));
    finish.get('t1')!();
    await new Promise((r) => setTimeout(r, 50));
    expect(connectAgent).toHaveBeenCalledTimes(1);
    finish.get('t2')!();
    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
  });

  it('keeps a running task reachable under its old id, and rejoins once it ends', async () => {
    let cancelled = false;
    let finish!: () => void;
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
      handler: async (_task, ctx) => {
        await new Promise<void>((resolve) => {
          finish = resolve;
          ctx.cancelSignal.addEventListener('abort', () => {
            cancelled = true;
            resolve();
          });
        });
        return {};
      },
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    first.deliver(CONTROL_CHANNEL, 'blocks-backend', { type: 'StartTask', taskId: 't1', ownerId: 'user-1', writeToken: 'w' }, { instance: idOf(UUIDS[0]) });
    await vi.waitFor(() => expect(finish).toBeDefined());

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    await new Promise((r) => setTimeout(r, 20));
    expect(connectAgent).toHaveBeenCalledTimes(1);
    expect(first.destroy).not.toHaveBeenCalled();

    first.deliver(CONTROL_CHANNEL, 'blocks-backend', { type: 'CancelTask', taskId: 't1' }, { instance: idOf(UUIDS[0]) });
    await vi.waitFor(() => expect(cancelled).toBe(true));
    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
    expect(connectAgent).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(first.destroy).toHaveBeenCalled());
  });

  const nth = (uuid: string) => ({
    pamToken: `control-${uuid}`,
    pamTokenTtlMinutes: 1440,
    agentId: AGENT_ID,
    controlChannel: CONTROL_CHANNEL,
    instanceChannel: channelOf(uuid),
    instanceId: idOf(uuid),
  });
  const startPipe = (client: FakeRouteClient, taskId: string, instance: string) =>
    client.deliver(
      CONTROL_CHANNEL,
      'blocks-backend',
      {
        type: 'StartTask',
        taskId,
        taskKind: 'pipe',
        duration: 60,
        durationExpiresAtMs: Date.now() + 60_000,
        ownerId: 'user-1',
        writeToken: 'w',
      },
      { instance },
    );
  const subscribedControlClients = () =>
    clients.filter((c) => !c.destroy.mock.calls.length && controlOf(c));
  const controlOf = (c: FakeRouteClient) =>
    (c.subscribe.mock.calls as unknown as [{ channels: string[] }][]).some(([a]) => a.channels.includes(CONTROL_CHANNEL));

  it('releases the old client before it connects, and retries a failed connect on a backoff', async () => {
    vi.mocked(connectAgent)
      .mockImplementationOnce(async () => nth(UUIDS[0]))
      .mockImplementationOnce(async () => {
        throw new Error('connect 503');
      })
      .mockImplementationOnce(async () => nth(UUIDS[1]));
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    await vi.waitFor(() => expect(connectAgent).toHaveBeenCalledTimes(2));
    expect(first.destroy).toHaveBeenCalled();

    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined(), { timeout: 3000 });
    expect(connectAgent).toHaveBeenCalledTimes(3);
    expect(subscribedControlClients()).toHaveLength(1);
    expect(handle.instanceId).toBe(idOf(UUIDS[1]));
  });

  it('waits for a live pipe task, whose handler returned, before it releases the old client and rejoins', async () => {
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
      handler: async () => ({}),
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    startPipe(first, 'p1', idOf(UUIDS[0]));
    await new Promise((r) => setTimeout(r, 50));

    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    await new Promise((r) => setTimeout(r, 50));
    expect(connectAgent).toHaveBeenCalledTimes(1);
    expect(first.destroy).not.toHaveBeenCalled();

    first.deliver(CONTROL_CHANNEL, 'blocks-backend', { type: 'TerminateTask', taskId: 'p1' }, { instance: idOf(UUIDS[0]) });
    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());
    expect(connectAgent).toHaveBeenCalledTimes(2);
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(subscribedControlClients()).toHaveLength(1);

    stop = undefined;
    await handle.stopAndWait();
    expect(subscribedControlClients()).toEqual([]);
  });

  it('runs a broadcast StartTask once when it arrives while a rejoin waits for a live pipe', async () => {
    const handler = vi.fn(async () => ({}));
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
      handler,
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    startPipe(first, 'p1', idOf(UUIDS[0]));
    await new Promise((r) => setTimeout(r, 50));
    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    await new Promise((r) => setTimeout(r, 50));
    handler.mockClear();

    // PubNub fans a broadcast out to every control subscription the process holds.
    const broadcast = { type: 'StartTask', taskId: 'b1', ownerId: 'user-1', writeToken: 'w' };
    // The second copy lands after the first run has finished, so no in-flight dedup can hide it.
    for (const c of subscribedControlClients()) {
      c.deliver(CONTROL_CHANNEL, 'blocks-backend', broadcast, { broadcast: 'true' });
      await vi.waitFor(() => expect(handler).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 30));
    }

    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('serves a StartTask re-dispatched to its new id after the gap, once', async () => {
    let connected!: () => void;
    vi.mocked(connectAgent)
      .mockImplementationOnce(async () => nth(UUIDS[0]))
      .mockImplementationOnce(
        () => new Promise((resolve) => (connected = () => resolve(nth(UUIDS[1])))),
      );
    const handler = vi.fn(async () => ({}));
    const handle = await startAgentInstance({
      agentName: 'rejoin_agent',
      card: makeTestCard({ agentName: 'rejoin_agent' }),
      onExchange: () => ({}),
      handler,
    });
    stop = handle.stop;
    const first = controlClientOf(UUIDS[0])!;
    first.deliver(channelOf(UUIDS[0]), 'blocks-backend', { type: 'instance_ended' });
    await vi.waitFor(() => expect(connected).toBeDefined());

    // In the gap no control client is subscribed: a StartTask published now reaches no one.
    const task = { type: 'StartTask', taskId: 't-gap', ownerId: 'user-1', writeToken: 'w' };
    first.deliver(CONTROL_CHANNEL, 'blocks-backend', task, { instance: idOf(UUIDS[0]) });
    expect(subscribedControlClients()).toHaveLength(0);
    connected();
    await vi.waitFor(() => expect(controlClientOf(UUIDS[1])).toBeDefined());

    controlClientOf(UUIDS[1])!.deliver(CONTROL_CHANNEL, 'blocks-backend', task, { instance: idOf(UUIDS[1]) });
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
  });
});
