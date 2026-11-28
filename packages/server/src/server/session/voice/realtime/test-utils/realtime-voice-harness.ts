import pino from "pino";
import type { AgentManagerEvent } from "../../../../agent/agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../../messages.js";
import type { AgentContextInput } from "../context-seed.js";
import type { RealtimeAgentHost, RealtimeAgentStatus } from "../delegation-tools.js";
import type { ResolvedRealtimeVoiceConfig } from "../realtime-config.js";
import {
  RealtimeVoiceSession,
  type RealtimeVoiceEndReason,
  type RealtimeVoiceSessionOptions,
} from "../realtime-voice-session.js";
import type { RealtimeVendorEvent, RealtimeVendorSession } from "../vendor/realtime-vendor.js";
import { FakeRealtimeVendorSession } from "./fake-vendor-session.js";
import { ManualClock } from "./manual-clock.js";

export const AGENT_ID = "agent-1";
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;

export interface HostCall {
  method: string;
  args: unknown[];
}

export class FakeHost implements RealtimeAgentHost {
  readonly calls: HostCall[] = [];
  status: RealtimeAgentStatus = { lifecycle: "idle", lastError: null };
  timeline: AgentTimelineItem[] = [];
  permissions: AgentPermissionRequest[] = [];

  callsTo(method: string): HostCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  async sendVoiceRequest(agentId: string, text: string, options: { clientMessageId: string }) {
    this.calls.push({ method: "sendVoiceRequest", args: [agentId, text, options] });
  }

  async getStatus(agentId: string) {
    this.calls.push({ method: "getStatus", args: [agentId] });
    return this.status;
  }

  async getRecentTimelineItems(agentId: string, max: number) {
    this.calls.push({ method: "getRecentTimelineItems", args: [agentId, max] });
    return this.timeline.slice(-max);
  }

  async getPendingPermissions(agentId: string) {
    this.calls.push({ method: "getPendingPermissions", args: [agentId] });
    return this.permissions;
  }

  async respondToPermission(agentId: string, requestId: string, allow: boolean) {
    this.calls.push({ method: "respondToPermission", args: [agentId, requestId, allow] });
  }

  async interruptAgent(agentId: string) {
    this.calls.push({ method: "interruptAgent", args: [agentId] });
  }
}

export function baseConfig(
  overrides: Partial<ResolvedRealtimeVoiceConfig> = {},
): ResolvedRealtimeVoiceConfig {
  return {
    engine: "realtime",
    voiceModeEnabled: true,
    enabled: true,
    vendor: "openai",
    model: "gpt-test",
    voice: "marin",
    // Far beyond every scenario so only the guard tests reach them.
    idleTimeoutMs: 24 * 60 * MINUTE,
    maxSessionMs: 48 * 60 * MINUTE,
    ...overrides,
  };
}

export interface Harness {
  engine: RealtimeVoiceSession;
  clock: ManualClock;
  host: FakeHost;
  context: AgentContextInput;
  sessions: FakeRealtimeVendorSession[];
  emitted: SessionOutboundMessage[];
  ended: RealtimeVoiceEndReason[];
  agentSubscriberCount(): number;
  /** The next `createVendorSession()` call returns this session instead of a fresh one. */
  queueSession(session: FakeRealtimeVendorSession): void;
  /** The newest vendor session. */
  vendor(): FakeRealtimeVendorSession;
  start(): Promise<void>;
  agentEvent(event: AgentStreamEvent): void;
  vendorEvent(event: RealtimeVendorEvent): void;
  settle(): Promise<void>;
}

export interface HarnessOptions {
  config?: Partial<ResolvedRealtimeVoiceConfig>;
  createVendorSession?: () => RealtimeVendorSession;
  overrides?: Partial<RealtimeVoiceSessionOptions>;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const clock = new ManualClock();
  const host = new FakeHost();
  const sessions: FakeRealtimeVendorSession[] = [];
  const queued: FakeRealtimeVendorSession[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const ended: RealtimeVoiceEndReason[] = [];
  const agentListeners = new Set<(event: AgentManagerEvent) => void>();
  const context: AgentContextInput = {
    title: "Fix parser",
    cwd: "/work/parser",
    provider: "claude",
    model: "sonnet",
    status: { lifecycle: "idle", lastError: null },
    pendingPermissions: [],
    recentItems: [{ type: "user_message", text: "make the parser faster" }],
  };
  let idCounter = 0;

  const engine = new RealtimeVoiceSession({
    agentId: AGENT_ID,
    config: baseConfig(options.config),
    createVendorSession:
      options.createVendorSession ??
      (() => {
        const session = queued.shift() ?? new FakeRealtimeVendorSession();
        sessions.push(session);
        return session;
      }),
    host,
    contextSource: { getContext: async () => structuredClone(context) },
    subscribeAgentEvents: (listener) => {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    },
    emit: (message) => {
      emitted.push(message);
    },
    onEnded: (reason) => {
      ended.push(reason);
    },
    logger: pino({ level: "silent" }),
    clock,
    random: () => 0.5,
    createId: () => {
      idCounter += 1;
      return `id-${idCounter}`;
    },
    ...options.overrides,
  });

  async function settle(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return {
    engine,
    clock,
    host,
    context,
    sessions,
    emitted,
    ended,
    agentSubscriberCount: () => agentListeners.size,
    queueSession: (session) => {
      queued.push(session);
    },
    vendor: () => sessions[sessions.length - 1],
    start: () => engine.start(),
    agentEvent(event) {
      const managerEvent: AgentManagerEvent = {
        type: "agent_stream",
        agentId: AGENT_ID,
        event,
        seq: 1,
        epoch: "e1",
      };
      for (const listener of agentListeners) {
        listener(managerEvent);
      }
    },
    vendorEvent(event) {
      sessions[sessions.length - 1].emit(event);
    },
    settle,
  };
}

export function base64Audio(ms: number, rateHz: number): string {
  return Buffer.alloc((ms * rateHz * 2) / 1000, 1).toString("base64");
}

export const speechStarted = (itemId: string | null = "u1"): RealtimeVendorEvent => ({
  type: "speechStarted",
  itemId,
});
export const speechStopped = (itemId: string | null = "u1"): RealtimeVendorEvent => ({
  type: "speechStopped",
  itemId,
});
export const inputTranscript = (itemId: string, text: string): RealtimeVendorEvent => ({
  type: "inputTranscript",
  itemId,
  text,
});
export const outputTranscript = (itemId: string, text: string): RealtimeVendorEvent => ({
  type: "outputTranscript",
  itemId,
  text,
});
export const responseCreated = (responseId: string): RealtimeVendorEvent => ({
  type: "responseCreated",
  responseId,
});
export const responseDone = (
  responseId: string,
  status: "completed" | "cancelled" | "failed" | "incomplete" = "completed",
): RealtimeVendorEvent => ({ type: "responseDone", responseId, status });
export const audioDelta = (
  itemId: string,
  responseId: string,
  ms: number,
): RealtimeVendorEvent => ({
  type: "audio",
  itemId,
  responseId,
  pcm24k: Buffer.alloc(ms * 48, 1),
});
export const toolCall = (
  callId: string,
  name: string,
  args: Record<string, unknown> = {},
): RealtimeVendorEvent => ({ type: "toolCall", callId, name, args, rawArgs: JSON.stringify(args) });
export const vendorError = (
  code: string,
  clientEventType: string | null = null,
): RealtimeVendorEvent => ({
  type: "error",
  recoverable: true,
  code,
  message: "boom",
  clientEventType,
});

export function turnCompleted(turnId = "t1", text = "All done."): AgentStreamEvent[] {
  return [
    { type: "turn_started", provider: "claude", turnId },
    {
      type: "timeline",
      provider: "claude",
      turnId,
      item: { type: "assistant_message", text },
    },
    { type: "turn_completed", provider: "claude", turnId },
  ];
}

export function permissionRequested(requestId = "req-1"): AgentStreamEvent {
  return {
    type: "permission_requested",
    provider: "claude",
    request: {
      id: requestId,
      provider: "claude",
      name: "Bash",
      kind: "tool",
      title: "Run command",
      description: "rm -rf build",
    },
  };
}

type OutboundOf<T extends SessionOutboundMessage["type"]> = Extract<
  SessionOutboundMessage,
  { type: T }
>;

export function audioOutputs(emitted: SessionOutboundMessage[]) {
  return emitted
    .filter((message): message is OutboundOf<"audio_output"> => message.type === "audio_output")
    .map((message) => message.payload);
}

export function voiceStates(emitted: SessionOutboundMessage[]): boolean[] {
  return emitted
    .filter(
      (message): message is OutboundOf<"voice_input_state"> => message.type === "voice_input_state",
    )
    .map((message) => message.payload.isSpeaking);
}

export function transcriptionResults(emitted: SessionOutboundMessage[]): string[] {
  return emitted
    .filter(
      (message): message is OutboundOf<"transcription_result"> =>
        message.type === "transcription_result",
    )
    .map((message) => message.payload.text);
}

export function activityLogs(emitted: SessionOutboundMessage[]) {
  return emitted
    .filter((message): message is OutboundOf<"activity_log"> => message.type === "activity_log")
    .map((message) => ({ type: message.payload.type, content: message.payload.content }));
}

/** Plays one complete spoken reply: created, audio, transcript, done. */
export function speakReply(
  h: Harness,
  params: { responseId: string; itemId: string; text: string; deltas?: number },
): void {
  h.vendorEvent(responseCreated(params.responseId));
  for (let delta = 0; delta < (params.deltas ?? 2); delta += 1) {
    h.vendorEvent(audioDelta(params.itemId, params.responseId, 300));
  }
  h.vendorEvent(outputTranscript(params.itemId, params.text));
  h.vendorEvent(responseDone(params.responseId));
}
