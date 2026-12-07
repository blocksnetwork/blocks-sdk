import * as sdkModule from '../../../src/index.js';

export type {
  ArtifactRef,
  BlocksClient,
  Exchange,
  ExchangeContext,
  ExchangeOutcome,
  HandlerResult,
  Message,
  Session,
  SessionContext,
  SessionInput,
  SessionState,
} from '../../../src/index.js';

export type SessionSdk = typeof sdkModule;

export async function loadSessionSdk(): Promise<SessionSdk> {
  return sdkModule;
}
