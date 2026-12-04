/**
 * The session keys a session-wire provider adds to its control-channel Presence State. Placement
 * offers an instance only while `status` is `offered`; whether it has room is Postgres's to decide,
 * and `sessions` is for the dashboard. A leave whose state says `draining` is a graceful stop.
 */
export type SessionPresenceStatus = 'offered' | 'draining';

export interface SessionPresenceState {
  status: SessionPresenceStatus;
  sessions: number;
}

export function sessionPresenceState(draining: boolean, sessions: number): SessionPresenceState {
  return { status: draining ? 'draining' : 'offered', sessions };
}
