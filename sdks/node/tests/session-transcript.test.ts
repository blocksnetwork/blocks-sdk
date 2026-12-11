import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { READER_ACCEPTS } from '../src/runtime/sessions/counterpart.js';
import type { HistoryEntry } from '../src/runtime/sessions/session-history.js';
import { buildTranscript, type SessionReadGrant } from '../src/runtime/sessions/transcript.js';

const grant: SessionReadGrant = {
  sessionId: 's1',
  agentName: 'session_echo',
  sessionChannel: 'sess.s1',
  pamToken: 'read-token',
  ttlMinutes: 60,
  readerTransportUuid: 'obs-1',
  consumerTransportUuid: 'con-1',
  providerTransportUuid: 'AG-session_echo-1',
  backendTransportUuid: 'blocks-backend-playground',
  state: 'open',
  reason: null,
  createdAt: '2026-12-04T14:00:00.000Z',
  endedAt: null,
};

let timetoken = 17_000_000_000_000_000n;
const seqs = new Map<string, number>();
function from(uuid: string, type: string, fields: Record<string, unknown> = {}): HistoryEntry {
  timetoken += 10n;
  const seq = (seqs.get(uuid) ?? 0) + 1;
  seqs.set(uuid, seq);
  return { timetoken: String(timetoken), uuid, message: { type, sessionId: 's1', seq, ...fields } };
}
const creator = (type: string, fields?: Record<string, unknown>) =>
  from(grant.consumerTransportUuid, type, fields);
const instance = (type: string, fields?: Record<string, unknown>) =>
  from(grant.providerTransportUuid, type, fields);
const backendEnd = (state: string, reason: string): HistoryEntry => {
  timetoken += 10n;
  return {
    timetoken: String(timetoken),
    uuid: grant.backendTransportUuid,
    message: { type: 'session_end', sessionId: 's1', state, reason },
  };
};

const reply = { kind: 'inline', mimeType: 'text/plain', size: 2, data: 'aGk=' };
const parts = (text: string) => [{ partId: 'text', text }];

describe('buildTranscript', () => {
  it('reads turns, their outcomes and the ending from History', () => {
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      creator('exchange', { exchangeId: 'e1', requestParts: parts('hello') }),
      instance('exchange_progress', { exchangeId: 'e1', message: 'thinking' }),
      instance('exchange_artifact', { exchangeId: 'e1', artifactRef: reply }),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'completed' }),
      creator('exchange', { exchangeId: 'e2', requestParts: parts('stop') }),
      creator('exchange_cancel', { exchangeId: 'e2' }),
      instance('exchange_outcome', { exchangeId: 'e2', state: 'canceled', reason: 'consumer_canceled' }),
      creator('session_close'),
      instance('session_end', { state: 'closed', reason: 'consumer_closed' }),
    ]);

    expect(transcript).toMatchObject({ sessionId: 's1', state: 'closed', reason: 'consumer_closed' });
    expect(transcript.turns).toEqual([
      {
        exchangeId: 'e1',
        requestParts: parts('hello'),
        progress: ['thinking'],
        artifacts: [reply],
        outcome: { exchangeId: 'e1', state: 'completed', artifacts: [reply] },
        cancelRequested: false,
      },
      {
        exchangeId: 'e2',
        requestParts: parts('stop'),
        progress: [],
        artifacts: [],
        outcome: { exchangeId: 'e2', state: 'canceled', reason: 'consumer_canceled', artifacts: [] },
        cancelRequested: true,
      },
    ]);
  });

  it('drops what a publisher may not send: input from the instance, replies or endings from the creator, anything from a stranger or another session', () => {
    const otherSession = instance('exchange_outcome', { exchangeId: 'e1', state: 'failed' });
    (otherSession.message as Record<string, unknown>).sessionId = 's2';
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      instance('exchange', { exchangeId: 'forged', requestParts: parts('injected') }),
      creator('exchange', { exchangeId: 'e1', requestParts: parts('hello') }),
      creator('exchange_artifact', { exchangeId: 'e1', artifactRef: reply }),
      creator('exchange_outcome', { exchangeId: 'e1', state: 'completed' }),
      instance('exchange_cancel', { exchangeId: 'e1' }),
      from('obs-2', 'exchange_outcome', { exchangeId: 'e1', state: 'completed' }),
      { timetoken: '1', message: { type: 'session_end', sessionId: 's1', state: 'failed' } },
      otherSession,
      creator('session_end', { state: 'failed', reason: 'provider_error' }),
    ]);

    expect(transcript.state).toBe('ready');
    expect(transcript.turns).toEqual([
      {
        exchangeId: 'e1',
        requestParts: parts('hello'),
        progress: [],
        artifacts: [],
        cancelRequested: false,
      },
    ]);
  });

  it('reads a message History holds twice once', () => {
    const progress = instance('exchange_progress', { exchangeId: 'e1', message: 'once' });
    const transcript = buildTranscript(grant, [
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      progress,
      { ...progress, timetoken: String(BigInt(progress.timetoken) + 1n) },
    ]);
    expect(transcript.turns[0].progress).toEqual(['once']);
  });

  it("settles a turn a failed end left unsettled as failed with the session's reason, and takes the row's recorded end over History's", () => {
    const history = [
      instance('session_ready'),
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      backendEnd('failed', 'instance_lost'),
    ];

    const fromHistory = buildTranscript(grant, history);
    const recorded = buildTranscript(
      { ...grant, state: 'failed', reason: 'route_lost', endedAt: '2026-12-04T15:00:00.000Z' },
      history,
    );

    expect(fromHistory).toMatchObject({ state: 'failed', reason: 'instance_lost' });
    expect(fromHistory.turns[0].outcome).toEqual({
      exchangeId: 'e1',
      state: 'failed',
      error: 'instance_lost',
      artifacts: [],
    });
    expect(recorded).toMatchObject({ state: 'failed', reason: 'route_lost', endedAt: '2026-12-04T15:00:00.000Z' });
  });

  it('leaves a live session’s unsettled turn without an outcome', () => {
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
    ]);
    expect(transcript.state).toBe('ready');
    expect(transcript.turns[0].outcome).toBeUndefined();
  });

  it('settles a turn a close left unsettled as canceled', () => {
    const transcript = buildTranscript(grant, [
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      instance('session_end', { state: 'closed', reason: 'provider_closed' }),
    ]);
    expect(transcript.turns[0].outcome).toEqual({ exchangeId: 'e1', state: 'canceled', artifacts: [] });
  });

  it("keeps a failed outcome's error and every output in the order the instance sent them", () => {
    const second = { ...reply, data: 'aGkh' };
    const transcript = buildTranscript(grant, [
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      instance('exchange_artifact', { exchangeId: 'e1', artifactRef: reply }),
      instance('exchange_artifact', { exchangeId: 'e1', artifactRef: second }),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'failed', error: 'handler_error' }),
    ]);
    expect(transcript.turns[0].outcome).toEqual({
      exchangeId: 'e1',
      state: 'failed',
      error: 'handler_error',
      artifacts: [reply, second],
    });
  });

  it("keeps an auth_required outcome's Connect details from History", () => {
    const details = { integration: 'salesforce', reason: 'not_connected', connectUrl: 'https://app.example/connect/o/salesforce' };
    const transcript = buildTranscript(grant, [
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'failed', error: 'auth_required', details }),
    ]);
    expect(transcript.turns[0].outcome).toEqual({
      exchangeId: 'e1',
      state: 'failed',
      error: 'auth_required',
      details,
      artifacts: [],
    });
  });

  it('changes nothing about a turn once its outcome is in', () => {
    const transcript = buildTranscript(grant, [
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'completed' }),
      instance('exchange_progress', { exchangeId: 'e1', message: 'late' }),
      instance('exchange_artifact', { exchangeId: 'e1', artifactRef: reply }),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'failed', error: 'late' }),
      creator('exchange_cancel', { exchangeId: 'e1' }),
    ]);
    expect(transcript.turns[0]).toMatchObject({
      progress: [],
      artifacts: [],
      cancelRequested: false,
      outcome: { state: 'completed', artifacts: [] },
    });
  });

  it("settles at the first end: an instance's outcome after the backend ended the session changes nothing", () => {
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      creator('exchange', { exchangeId: 'e1', requestParts: [] }),
      backendEnd('closed', 'admin_closed'),
      instance('exchange_outcome', { exchangeId: 'e1', state: 'completed' }),
      instance('session_end', { state: 'failed', reason: 'provider_error' }),
    ]);
    expect(transcript).toMatchObject({ state: 'closed', reason: 'admin_closed' });
    expect(transcript.turns[0].outcome).toEqual({ exchangeId: 'e1', state: 'canceled', artifacts: [] });
  });

  it("drops a counterpart's message whose seq is not a positive integer, and a backend end carrying a sender seq", () => {
    const withSeq = (entry: HistoryEntry, seq: unknown): HistoryEntry => ({
      ...entry,
      message: { ...(entry.message as Record<string, unknown>), seq },
    });
    const ended = backendEnd('failed', 'route_lost');
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      ...[0, -1, 1.5, '7', undefined].map((seq, i) =>
        withSeq(creator('exchange', { exchangeId: `bad${i}`, requestParts: [] }), seq),
      ),
      withSeq(ended, 4),
    ]);
    expect(transcript.turns).toEqual([]);
    expect(transcript.state).toBe('ready');
    expect(buildTranscript(grant, [withSeq(ended, 0)]).state).toBe('failed');
  });

  it('reads closing once the creator asks to close, until the end arrives', () => {
    const closing = [instance('session_ready'), creator('session_close')];
    expect(buildTranscript(grant, closing).state).toBe('closing');
    expect(
      buildTranscript(grant, [...closing, instance('session_end', { state: 'closed', reason: 'consumer_closed' })]),
    ).toMatchObject({ state: 'closed', reason: 'consumer_closed' });
  });

  it("keeps the creator's input that reaches History after the end, settled by it", () => {
    const transcript = buildTranscript(grant, [
      instance('session_ready'),
      backendEnd('closed', 'admin_closed'),
      creator('exchange', { exchangeId: 'late', requestParts: parts('in flight') }),
      instance('exchange_outcome', { exchangeId: 'late', state: 'completed' }),
    ]);
    expect(transcript.turns).toEqual([
      {
        exchangeId: 'late',
        requestParts: parts('in flight'),
        progress: [],
        artifacts: [],
        outcome: { exchangeId: 'late', state: 'canceled', artifacts: [] },
        cancelRequested: false,
      },
    ]);
  });

  it('keeps what the shared fixture says a reader keeps, as the Python SDK does', () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../../../fixtures/sessions/reader-accepts.json', import.meta.url), 'utf8'),
    ) as { readerAccepts: Record<string, string[]> };
    const sorted = (types: Iterable<string>) => [...types].sort();
    expect(Object.fromEntries(Object.entries(READER_ACCEPTS).map(([party, types]) => [party, sorted(types)]))).toEqual(
      Object.fromEntries(Object.entries(fixture.readerAccepts).map(([party, types]) => [party, sorted(types)])),
    );
  });
});
