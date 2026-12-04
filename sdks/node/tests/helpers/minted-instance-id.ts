/** The id the fake connect answers with, as the backend does: the one sent, else one minted for the agent named. */
export function mintedInstanceId(init?: { body?: unknown }): string {
  const { agentName, instanceId } = JSON.parse(String(init?.body ?? '{}')) as {
    agentName?: string;
    instanceId?: string;
  };
  return instanceId ?? `AG-${agentName ?? 'unknown'}-00000000-0000-4000-8000-000000000000`;
}
