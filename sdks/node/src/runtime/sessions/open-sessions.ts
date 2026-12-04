/** The sessions open on an agent instance, which a graceful stop closes before it leaves. */
export interface OpenSessions {
  readonly openSessionCount: number;
  /** Closes every open session from the provider side, `provider_closed`. */
  closeSessions(): Promise<void>;
  onSessionCountChange(listener: () => void): void;
}
