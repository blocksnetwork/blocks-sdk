/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';

const configs = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('pubnub', () => ({
  default: vi.fn((config: Record<string, unknown>) => {
    configs.push(config);
    return {};
  }),
}));

import { createPubNubClient, createSubscribeOnlyPubNubClient } from '../src/runtime/pubnub-client.js';
import { rpcEndpoint } from '../src/runtime/rpc-client.js';

describe('in a browser the SDK uses the HTTP/2 PubNub host', () => {
  it('builds clients on h2.pubnubapi.com unless the backend hands over an origin', () => {
    createPubNubClient({ publishKey: 'pub', subscribeKey: 'sub' });
    createSubscribeOnlyPubNubClient({ subscribeKey: 'sub', userId: 'u', origin: null });
    createSubscribeOnlyPubNubClient({ subscribeKey: 'sub', userId: 'u', origin: 'ps-eu.example.net' });
    expect(configs.map((config) => config.origin)).toEqual([
      'h2.pubnubapi.com',
      'h2.pubnubapi.com',
      'ps-eu.example.net',
    ]);
  });

  it('falls back to the Functions RPC gateway on the same host', () => {
    expect(rpcEndpoint('sub-c-abc')).toBe('https://h2.pubnubapi.com/v1/blocks/sub-key/sub-c-abc/rpc');
  });
});
