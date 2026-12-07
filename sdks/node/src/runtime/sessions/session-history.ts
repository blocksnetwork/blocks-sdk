import type PubNub from 'pubnub';
import { withinDeadline } from './deadlines.js';

export const HISTORY_PAGE = 100;
export const HISTORY_PAGE_TIMEOUT_MS = 10_000;

export interface HistoryEntry {
  timetoken: string;
  uuid?: string;
  message: unknown;
}

/** Oldest first, `end` inclusive; throws if any page fails, so a partial replay is never applied. */
export async function fetchSessionHistory(
  pubnub: PubNub,
  channel: string,
  end: string | undefined,
  stopped: () => boolean = () => false,
): Promise<HistoryEntry[]> {
  const fetched: HistoryEntry[] = [];
  let start: string | undefined;
  while (!stopped()) {
    const response = await withinDeadline(
      pubnub.fetchMessages({
        channels: [channel],
        count: HISTORY_PAGE,
        stringifiedTimeToken: true,
        ...(end !== undefined ? { end } : {}),
        ...(start !== undefined ? { start } : {}),
      }),
      HISTORY_PAGE_TIMEOUT_MS,
      'session history page',
    );
    const page = (response.channels[channel] ?? []).map((m) => ({
      timetoken: String(m.timetoken),
      uuid: typeof m.uuid === 'string' ? m.uuid : undefined,
      message: m.message,
    }));
    fetched.push(...page);
    if (page.length < HISTORY_PAGE) break;
    const oldest = page.reduce(
      (min, m) => (BigInt(m.timetoken) < BigInt(min) ? m.timetoken : min),
      page[0].timetoken,
    );
    // A page that does not move the cursor back would repeat forever.
    if (start !== undefined && BigInt(oldest) >= BigInt(start)) break;
    start = oldest;
  }
  return fetched.sort((a, b) => (BigInt(a.timetoken) < BigInt(b.timetoken) ? -1 : 1));
}

export function laterTimetoken(current: string | undefined, candidate: unknown): string | undefined {
  if (typeof candidate !== 'string' && typeof candidate !== 'number') return current;
  const value = String(candidate);
  if (!/^\d+$/.test(value)) return current;
  return current === undefined || BigInt(value) > BigInt(current) ? value : current;
}
