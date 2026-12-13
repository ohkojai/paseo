import type { Logger } from "pino";
import type { AgentManager } from "../../../agent/agent-manager.js";
import type { AgentMessageDelivery } from "../../../agent/agent-messages/index.js";
import { sendPromptToAgent } from "../../../agent/agent-prompt.js";
import { respondToAgentPermission } from "../../../agent/permission-response.js";
import type { AgentStorage } from "../../../agent/agent-storage.js";
import type { AgentContextInput } from "./live-instructions.js";
import type { RealtimeAgentHost, RealtimeAgentStatus } from "./realtime-agent-types.js";

const CONTEXT_TIMELINE_ITEMS = 40;

/** What the engine needs to know about the bound agent, fetched on every (re)connect. */
export interface RealtimeAgentContextSource {
  getContext(): Promise<AgentContextInput>;
}

type RealtimeAgentManager = Pick<
  AgentManager,
  "getAgent" | "fetchTimeline" | "getPendingPermissions" | "respondToPermission"
>;

type PromptSender = typeof sendPromptToAgent;

export interface RealtimeAgentHostDeps {
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentMessages: AgentMessageDelivery;
  interruptAgentIfRunning: (agentId: string) => Promise<void>;
  logger: Logger;
  /** Injected by tests; production uses the shared prompt path. */
  sendPrompt?: PromptSender;
}

/**
 * The voice engine's hands on its one bound agent. Voice requests go through the shared prompt
 * path as a steer: a request made while the agent runs joins that run instead of replacing it, and
 * it never clears permissions the agent is blocked on (the user answers those, or the voice
 * router does once the user's spoken answer is classified).
 */
export function createRealtimeAgentHost(deps: RealtimeAgentHostDeps): RealtimeAgentHost {
  const { agentManager, logger } = deps;
  const sendPrompt = deps.sendPrompt ?? sendPromptToAgent;
  return {
    async sendVoiceRequest(agentId, text, { clientMessageId }) {
      const result = await sendPrompt({
        agentMessages: deps.agentMessages,
        agentManager,
        agentStorage: deps.agentStorage,
        agentId,
        prompt: text,
        messageId: clientMessageId,
        activeTurnBehavior: "steer",
        logger,
      });
      if (result.disposition === "turn_started") {
        // A start that fails is reported to the model through the bridge's error event.
        result.started.catch((error: unknown) => {
          logger.warn({ err: error, agentId }, "Voice request did not start an agent run");
        });
      }
    },

    async getStatus(agentId) {
      return readStatus(agentManager, agentId);
    },

    async getRecentTimelineItems(agentId, max) {
      return readRecentTimelineItems(agentManager, agentId, max);
    },

    async getPendingPermissions(agentId) {
      return readPendingPermissions(agentManager, agentId);
    },

    async respondToPermission(agentId, requestId, allow) {
      await respondToAgentPermission({
        agentManager,
        agentId,
        requestId,
        response: allow ? { behavior: "allow" } : { behavior: "deny" },
        logger,
      });
    },

    async interruptAgent(agentId) {
      await deps.interruptAgentIfRunning(agentId);
    },
  };
}

function readStatus(agentManager: RealtimeAgentManager, agentId: string): RealtimeAgentStatus {
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    throw new Error(`Agent ${agentId} not found`);
  }
  return {
    lifecycle: agent.lifecycle,
    lastError: agent.lifecycle === "error" ? agent.lastError : null,
  };
}

// `getPendingPermissions` throws for an agent without a live session (closed, not yet loaded).
function readPendingPermissions(agentManager: RealtimeAgentManager, agentId: string) {
  const agent = agentManager.getAgent(agentId);
  if (!agent?.session) {
    return [];
  }
  return agentManager.getPendingPermissions(agentId);
}

async function readRecentTimelineItems(
  agentManager: RealtimeAgentManager,
  agentId: string,
  limit: number,
) {
  const { rows } = await agentManager.fetchTimeline(agentId, { direction: "tail", limit });
  return rows.map(({ item }) => item);
}

export function createRealtimeAgentContextSource(deps: {
  agentManager: RealtimeAgentManager;
  agentId: string;
}): RealtimeAgentContextSource {
  const { agentManager, agentId } = deps;
  return {
    async getContext(): Promise<AgentContextInput> {
      const agent = agentManager.getAgent(agentId);
      if (!agent) {
        throw new Error(`Agent ${agentId} not found`);
      }
      return {
        title: agent.config.title ?? "",
        cwd: agent.cwd,
        provider: agent.provider,
        model: agent.runtimeInfo?.model ?? agent.config.model ?? null,
        status: readStatus(agentManager, agentId),
        pendingPermissions: readPendingPermissions(agentManager, agentId),
        recentItems: await readRecentTimelineItems(agentManager, agentId, CONTEXT_TIMELINE_ITEMS),
      };
    },
  };
}
