/**
 * Daemon-wide record of which agents have a live realtime voice engine. Every engine is a paid
 * vendor session, so two client sessions must not run one for the same agent.
 */
export class RealtimeAgentClaims {
  private readonly holders = new Map<string, symbol>();

  /** Returns a release function, or null when another holder already has the agent. */
  claim(agentId: string): (() => void) | null {
    if (this.holders.has(agentId)) {
      return null;
    }
    const holder = Symbol(agentId);
    this.holders.set(agentId, holder);
    return () => {
      if (this.holders.get(agentId) === holder) {
        this.holders.delete(agentId);
      }
    };
  }
}
