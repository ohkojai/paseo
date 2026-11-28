import type { Logger } from "pino";
import type { AgentManager } from "../../../agent/agent-manager.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import {
  LiveVoiceSession,
  type LiveVoiceEndReason,
  type LiveVoiceSessionOptions,
} from "./live-voice-session.js";
import { createRealtimeAgentContextSource } from "./realtime-agent-host.js";
import type { RealtimeAgentHost } from "./realtime-agent-types.js";
import type { ResolvedRealtimeVoiceConfig } from "./realtime-config.js";
import { OpenAILiveSession } from "./vendor/openai-live.js";
import type { LiveVendorSession } from "./vendor/live-vendor.js";

export interface CreateRealtimeEngineParams {
  agentId: string;
  config: ResolvedRealtimeVoiceConfig;
  emit: (message: SessionOutboundMessage) => void;
  onEnded: (reason: LiveVoiceEndReason) => void;
  logger: Logger;
}

export interface RealtimeEngineFactoryDeps {
  agentManager: AgentManager;
  host: RealtimeAgentHost;
  /** Injected by tests that script the vendor connection. */
  createVendorSession?: (config: ResolvedRealtimeVoiceConfig, logger: Logger) => LiveVendorSession;
}

export function createLiveVendorSession(
  config: ResolvedRealtimeVoiceConfig,
  logger: Logger,
): LiveVendorSession {
  if (config.vendor !== "openai") {
    throw new Error(`Realtime voice vendor "${config.vendor}" is not supported`);
  }
  if (!config.apiKey) {
    throw new Error("Realtime voice has no API key");
  }
  return new OpenAILiveSession({
    apiKey: config.apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    logger,
  });
}

export function createRealtimeEngineFactory(
  deps: RealtimeEngineFactoryDeps,
): (params: CreateRealtimeEngineParams) => LiveVoiceSession {
  const createVendor = deps.createVendorSession ?? createLiveVendorSession;
  return (params) => {
    const options: LiveVoiceSessionOptions = {
      agentId: params.agentId,
      config: params.config,
      createVendorSession: () => createVendor(params.config, params.logger),
      host: deps.host,
      contextSource: createRealtimeAgentContextSource({
        agentManager: deps.agentManager,
        agentId: params.agentId,
      }),
      subscribeAgentEvents: (listener) =>
        deps.agentManager.subscribe(listener, { agentId: params.agentId, replayState: false }),
      emit: params.emit,
      onEnded: params.onEnded,
      logger: params.logger,
    };
    return new LiveVoiceSession(options);
  };
}
