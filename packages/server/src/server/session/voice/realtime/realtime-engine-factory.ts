import type { Logger } from "pino";
import type { AgentManager } from "../../../agent/agent-manager.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import type { RealtimeAgentHost } from "./delegation-tools.js";
import { createRealtimeAgentContextSource } from "./realtime-agent-host.js";
import type { ResolvedRealtimeVoiceConfig } from "./realtime-config.js";
import {
  RealtimeVoiceSession,
  type RealtimeVoiceEndReason,
  type RealtimeVoiceSessionOptions,
} from "./realtime-voice-session.js";
import { OpenAIRealtimeSession } from "./vendor/openai-realtime.js";
import type { RealtimeVendorSession } from "./vendor/realtime-vendor.js";

export interface CreateRealtimeEngineParams {
  agentId: string;
  config: ResolvedRealtimeVoiceConfig;
  emit: (message: SessionOutboundMessage) => void;
  onEnded: (reason: RealtimeVoiceEndReason) => void;
  logger: Logger;
}

export interface RealtimeEngineFactoryDeps {
  agentManager: AgentManager;
  host: RealtimeAgentHost;
  /** Injected by tests that script the vendor connection. */
  createVendorSession?: (
    config: ResolvedRealtimeVoiceConfig,
    logger: Logger,
  ) => RealtimeVendorSession;
}

export function createRealtimeVendorSession(
  config: ResolvedRealtimeVoiceConfig,
  logger: Logger,
): RealtimeVendorSession {
  if (config.vendor !== "openai") {
    throw new Error(`Realtime voice vendor "${config.vendor}" is not supported`);
  }
  if (!config.apiKey) {
    throw new Error("Realtime voice has no API key");
  }
  return new OpenAIRealtimeSession({
    apiKey: config.apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    logger,
  });
}

export function createRealtimeEngineFactory(
  deps: RealtimeEngineFactoryDeps,
): (params: CreateRealtimeEngineParams) => RealtimeVoiceSession {
  const createVendor = deps.createVendorSession ?? createRealtimeVendorSession;
  return (params) => {
    const options: RealtimeVoiceSessionOptions = {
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
    return new RealtimeVoiceSession(options);
  };
}
