// A browser negotiates HTTP/2 on `h2.pubnubapi.com`; the Node transport speaks HTTP/1.1 only.
export const PUBNUB_ORIGIN = 'document' in globalThis ? 'h2.pubnubapi.com' : 'pubsub.pubnub.com';
