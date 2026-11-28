import type { AgentPermissionRequest, AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { ManagedAgent } from "../../../agent/agent-manager.js";

export interface RealtimeAgentStatus {
  lifecycle: ManagedAgent["lifecycle"];
  lastError: string | null;
}

export interface SendVoiceRequestOptions {
  clientMessageId: string;
}

/**
 * The operations the voice engine may cause on its one bound agent. The engine wiring implements
 * this over the session's agent manager; the engine never touches the manager directly.
 */
export interface RealtimeAgentHost {
  /** Resolves once the prompt is dispatched, not when the agent finishes. `text` is already wrapped. */
  sendVoiceRequest(agentId: string, text: string, options: SendVoiceRequestOptions): Promise<void>;
  getStatus(agentId: string): Promise<RealtimeAgentStatus>;
  /** Newest last. */
  getRecentTimelineItems(agentId: string, max: number): Promise<AgentTimelineItem[]>;
  getPendingPermissions(agentId: string): Promise<AgentPermissionRequest[]>;
  respondToPermission(agentId: string, requestId: string, allow: boolean): Promise<void>;
  interruptAgent(agentId: string): Promise<void>;
}
