import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  createConsumer,
  decodeEcho,
  liveGuard,
  openSessionWhenOffered,
  publishSessionAgent,
  removeAgents,
  sessionsFlagOn,
  TURN_TIMEOUT_MS,
} from './session-harness.js';
import { type BlocksClient, loadSessionSdk } from './session-sdk.js';
import {
  firstProgress,
  killChild,
  type ProviderChild,
  recordStates,
  spawnProvider,
} from './failure/child-provider.js';

// A crash is a leave within about a second, then the backend's 10 s wait and hereNow.
const KILLED_BOUND_MS = 20_000;
// pubnub 14 sends heartbeat on subscribe, so a frozen instance times out at its 20 s presence
// timeout; then the E&A delivery and the same 10 s wait.
const DEAF_BOUND_MS = 60_000;
// Under the backend's 10 s wait, so the instance is back before hereNow is read.
const BLIP_MS = 3_000;
// Past the wait and its hereNow, so a wrongly ended session has had time to fail.
const AFTER_BLIP_MS = 15_000;

describe.skipIf(liveGuard || !sessionsFlagOn)('instance liveness through Presence (live)', () => {
  const agents: string[] = [];
  let provider: ProviderChild | undefined;
  let client: BlocksClient | undefined;

  afterEach(() => {
    killChild(provider);
    client?.destroy();
  });
  afterAll(() => removeAgents(agents));

  async function hungSession(prefix: string) {
    const sdk = await loadSessionSdk();
    const agentName = await publishSessionAgent(prefix, agents);
    provider = await spawnProvider(agentName, 'hang');
    client = await createConsumer(sdk);
    const session = await openSessionWhenOffered(client, agentName);
    const states = recordStates(session);
    const exchange = session.send('never finishes');
    await firstProgress(exchange);
    return { session, states, exchange };
  }

  it(
    'a SIGKILLed instance fails its session route_lost within the leave bound',
    async () => {
      const { session, states, exchange } = await hungSession('sess_kill');

      provider!.process.kill('SIGKILL');
      const killedAt = Date.now();
      const outcome = await exchange.waitForOutcome(KILLED_BOUND_MS * 2);
      const elapsed = Date.now() - killedAt;

      expect(outcome).toMatchObject({ state: 'failed', error: 'route_lost' });
      expect(elapsed).toBeLessThanOrEqual(KILLED_BOUND_MS);
      expect(session.state).toBe('failed');
      expect(states.filter((s) => s === 'failed')).toHaveLength(1);
    },
    KILLED_BOUND_MS * 2 + 60_000,
  );

  it(
    'a frozen instance (SIGSTOP, socket open) fails its session route_lost within the timeout bound',
    async () => {
      const { session, exchange } = await hungSession('sess_deaf');

      provider!.process.kill('SIGSTOP');
      const frozenAt = Date.now();
      const outcome = await exchange.waitForOutcome(DEAF_BOUND_MS * 2);
      const elapsed = Date.now() - frozenAt;

      expect(outcome).toMatchObject({ state: 'failed', error: 'route_lost' });
      expect(elapsed).toBeLessThanOrEqual(DEAF_BOUND_MS);
      expect(session.state).toBe('failed');
    },
    DEAF_BOUND_MS * 2 + 60_000,
  );

  it(
    'an instance whose network drops for less than the wait keeps its session',
    async () => {
      const sdk = await loadSessionSdk();
      const agentName = await publishSessionAgent('sess_pblip', agents);
      provider = await spawnProvider(agentName, 'echo');
      client = await createConsumer(sdk);
      const session = await openSessionWhenOffered(client, agentName);
      const states = recordStates(session);
      const before = await session.send('before').waitForOutcome(TURN_TIMEOUT_MS);
      expect(before.state).toBe('completed');

      await provider.blip(BLIP_MS);
      await new Promise((r) => setTimeout(r, AFTER_BLIP_MS));

      const after = await session.send('after').waitForOutcome(TURN_TIMEOUT_MS);
      expect(after.state).toBe('completed');
      expect(decodeEcho(after.artifacts[0])).toMatchObject({ text: 'after' });
      expect(session.state).toBe('ready');
      expect(states).not.toContain('failed');
    },
    BLIP_MS + AFTER_BLIP_MS + 2 * TURN_TIMEOUT_MS + 60_000,
  );
});
