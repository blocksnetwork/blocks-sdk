import PubNub from 'pubnub';
import { fetchCdmConfig } from '../../../src/runtime/cdm-config.js';

export type Keys = { subscribeKey: string; publishKey: string };

/** One minted session token and the identity and channel it was minted for. */
export interface Credential {
  pamToken: string;
  uuid: string;
  channel: string;
}

export type Verdict = 'granted' | 'denied';

/** The free-agent keyset, resolved as the SDK does: env overrides first, then the CDM. */
export async function sessionKeys(): Promise<Keys> {
  const { playground } = await fetchCdmConfig();
  return {
    subscribeKey: process.env.BLOCKS_SUBSCRIBE_KEY ?? playground.subscribeKey,
    publishKey: process.env.BLOCKS_PUBLISH_KEY ?? playground.publishKey,
  };
}

function clientFor(keys: Keys, credential: Credential): PubNub {
  // No leave on teardown: a probe shares its UUID with a live SDK client, whose counterpart must
  // not see it leave.
  const pubnub = new PubNub({ ...keys, userId: credential.uuid, suppressLeaveEvents: true });
  pubnub.setToken(credential.pamToken);
  return pubnub;
}

const TRANSIENT_ATTEMPTS = 3;
const TRANSIENT_BACKOFF_MS = 500;

const isTransient = (statusCode: number | undefined) =>
  statusCode === 429 || (statusCode !== undefined && statusCode >= 500);

async function verdictOf(
  keys: Keys,
  credential: Credential,
  op: (pn: PubNub) => Promise<unknown>,
): Promise<Verdict> {
  const pubnub = clientFor(keys, credential);
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        await op(pubnub);
        return 'granted';
      } catch (err) {
        const statusCode = (err as { status?: { statusCode?: number } }).status?.statusCode;
        if (statusCode === 403) return 'denied';
        if (!isTransient(statusCode) || attempt === TRANSIENT_ATTEMPTS) throw err;
        await new Promise((r) => setTimeout(r, TRANSIENT_BACKOFF_MS * attempt));
      }
    }
  } finally {
    pubnub.destroy();
  }
}

/** Reads one message of history: PAM's read check, answered synchronously. */
export function readVerdict(keys: Keys, credential: Credential, channel = credential.channel) {
  return verdictOf(keys, credential, (pn) => pn.fetchMessages({ channels: [channel], count: 1 }));
}

export function publishVerdict(keys: Keys, credential: Credential, channel: string) {
  return verdictOf(keys, credential, (pn) => pn.publish({ channel, message: { gateProbe: true } }));
}

export const parseToken = (keys: Keys, pamToken: string) => {
  const pubnub = new PubNub({ ...keys, userId: 'gate-token-parser' });
  try {
    const parsed = pubnub.parseToken(pamToken);
    if (!parsed) throw new Error('PubNub could not parse a minted session token');
    return parsed;
  } finally {
    pubnub.destroy();
  }
};

/** The token set on a client with `userId` that grants `channel` by name. */
export function tokenFor(
  keys: Keys,
  tokens: Array<{ userId: string; token: string }>,
  userId: string,
  channel: string,
): Credential {
  const match = tokens.find(
    (t) => t.userId === userId && parseToken(keys, t.token).resources?.channels?.[channel],
  );
  if (!match) throw new Error(`no token for ${userId} granted ${channel}`);
  return { pamToken: match.token, uuid: userId, channel };
}

const DENIAL_POLL_MS = 5_000;

/**
 * Reads `credential.channel` until PAM refuses it, and resolves with the ms from `since` to the
 * refusal. Throws when that refusal, or the lack of one, comes later than `boundMs` after `since`.
 */
export async function msUntilDenied(
  keys: Keys,
  credential: Credential,
  since: number,
  boundMs: number,
): Promise<number> {
  const late = () =>
    new Error(`${credential.uuid}'s token on ${credential.channel} not refused within ${boundMs} ms`);
  for (;;) {
    const denied = (await readVerdict(keys, credential)) === 'denied';
    const elapsed = Date.now() - since;
    if (elapsed > boundMs) throw late();
    if (denied) return elapsed;
    await new Promise((r) => setTimeout(r, DENIAL_POLL_MS));
  }
}
