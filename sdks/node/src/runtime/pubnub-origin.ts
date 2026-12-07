// A browser negotiates HTTP/2 on `h2.pubnubapi.com`. `pubsub.pubnub.com` offers HTTP/1.1 only, so Node uses HTTP/1.1.
export const PUBNUB_ORIGIN = 'document' in globalThis ? 'h2.pubnubapi.com' : 'pubsub.pubnub.com';
