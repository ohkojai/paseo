import pino, { type Logger } from "pino";
import type { AgentManagerEvent } from "../../../../agent/agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentStreamEvent,
  AgentTimelineItem,
} from "../../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../../messages.js";
import type { AgentContextInput } from "../live-instructions.js";
import type { RealtimeAgentHost, RealtimeAgentStatus } from "../realtime-agent-types.js";
import {
  LiveVoiceSession,
  type LiveVoiceEndReason,
  type LiveVoiceSessionOptions,
} from "../live-voice-session.js";
import type { ResolvedRealtimeVoiceConfig } from "../realtime-config.js";
import type { LiveVendorEvent, LiveVendorSession } from "../vendor/live-vendor.js";
import {
  FakeLiveVendorSession,
  type FakeLiveVendorSessionOptions,
} from "./fake-live-vendor-session.js";
import { ManualClock } from "./manual-clock.js";
import { sineBurst, silence, toPcm16 } from "./synthetic-audio.js";

export const AGENT_ID = "agent-1";
export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const MIC_FORMAT = "audio/pcm;rate=16000";

export interface HostCall {
  method: string;
  args: unknown[];
}

export class FakeHost implements RealtimeAgentHost {
  readonly calls: HostCall[] = [];
  status: RealtimeAgentStatus = { lifecycle: "idle", lastError: null };
  timeline: AgentTimelineItem[] = [];
  permissions: AgentPermissionRequest[] = [];
  failSendVoiceRequest = false;
  failRespondToPermission = false;

  callsTo(method: string): HostCall[] {
    return this.calls.filter((call) => call.method === method);
  }

  async sendVoiceRequest(agentId: string, text: string, options: { clientMessageId: string }) {
    this.calls.push({ method: "sendVoiceRequest", args: [agentId, text, options] });
    if (this.failSendVoiceRequest) {
      throw new Error("agent unavailable");
    }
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
    if (this.failRespondToPermission) {
      throw new Error("permission already resolved");
    }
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
    model: "gpt-live-test",
    voice: "marin",
    // Far beyond every scenario so only the guard tests reach them.
    idleTimeoutMs: 24 * 60 * MINUTE,
    maxSessionMs: 48 * 60 * MINUTE,
    ...overrides,
  };
}

export interface LogLine {
  level: number;
  msg: string;
  [key: string]: unknown;
}

/** A pino logger that keeps every record, for asserting what is logged (and what is not). */
export function createCapturingLogger(): { logger: Logger; lines: LogLine[] } {
  const lines: LogLine[] = [];
  const logger = pino(
    { level: "debug" },
    {
      write(chunk: string) {
        lines.push(JSON.parse(chunk) as LogLine);
      },
    },
  );
  return { logger, lines };
}

export interface LiveHarness {
  engine: LiveVoiceSession;
  clock: ManualClock;
  host: FakeHost;
  context: AgentContextInput;
  sessions: FakeLiveVendorSession[];
  emitted: SessionOutboundMessage[];
  ended: LiveVoiceEndReason[];
  logs: LogLine[];
  agentSubscriberCount(): number;
  /** The next `createVendorSession()` call returns this session instead of a fresh one. */
  queueSession(session: FakeLiveVendorSession): void;
  /** The newest vendor session. */
  vendor(): FakeLiveVendorSession;
  start(): Promise<void>;
  agentEvent(event: AgentStreamEvent): void;
  vendorEvent(event: LiveVendorEvent): void;
  settle(): Promise<void>;
  /** Advances time, then lets pending connection attempts finish. */
  elapse(ms: number): Promise<void>;
  /** Feeds 16 kHz mic audio to the engine in 100 ms chunks, without moving the clock. */
  mic(signal: ArrayLike<number>): void;
  /** Model audio in real time: 100 ms events, the clock advancing with each. */
  streamModel(ms: number, level?: "loud" | "quiet"): void;
  /** Acknowledges every audio chunk emitted so far. */
  acknowledgeAll(): void;
  /** The model speaks for `ms`, goes quiet, and the client plays everything. */
  modelSpeaks(ms: number): void;
}

export interface LiveHarnessOptions {
  config?: Partial<ResolvedRealtimeVoiceConfig>;
  createVendorSession?: () => LiveVendorSession;
  overrides?: Partial<LiveVoiceSessionOptions>;
  vendorOptions?: FakeLiveVendorSessionOptions;
  capturingLogger?: boolean;
}

const MIC_RATE = 16000;
const MODEL_RATE = 24000;

export function micSilence(ms: number): Float64Array {
  return silence(ms, MIC_RATE);
}

export function micSpeech(ms: number): Float64Array {
  return sineBurst(3000, 220, ms, MIC_RATE);
}

export function modelFrames(ms: number, level: "loud" | "quiet"): Buffer {
  const samples = (ms * MODEL_RATE) / 1000;
  const pcm = Buffer.alloc(samples * 2);
  if (level === "loud") {
    for (let index = 0; index < samples; index += 1) {
      pcm.writeInt16LE(index % 2 === 0 ? 2000 : -2000, index * 2);
    }
  }
  return pcm;
}

export function createLiveHarness(options: LiveHarnessOptions = {}): LiveHarness {
  const clock = new ManualClock();
  const host = new FakeHost();
  const sessions: FakeLiveVendorSession[] = [];
  const queued: FakeLiveVendorSession[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const ended: LiveVoiceEndReason[] = [];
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
  const capture = options.capturingLogger ? createCapturingLogger() : null;
  const logger = capture?.logger ?? pino({ level: "silent" });
  let idCounter = 0;

  const engine = new LiveVoiceSession({
    agentId: AGENT_ID,
    config: baseConfig(options.config),
    createVendorSession:
      options.createVendorSession ??
      (() => {
        const session = queued.shift() ?? new FakeLiveVendorSession(options.vendorOptions);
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
    logger,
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

  const harness: LiveHarness = {
    engine,
    clock,
    host,
    context,
    sessions,
    emitted,
    ended,
    logs: capture?.lines ?? [],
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
    async elapse(ms) {
      clock.advance(ms);
      await settle();
    },
    mic(signal) {
      const pcm = toPcm16(signal);
      const chunkBytes = (MIC_RATE * 2 * 100) / 1000;
      for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
        engine.handleAudioChunk(
          pcm.subarray(offset, offset + chunkBytes).toString("base64"),
          MIC_FORMAT,
        );
      }
    },
    streamModel(ms, level = "loud") {
      for (let elapsed = 0; elapsed < ms; elapsed += 100) {
        harness.vendorEvent({ type: "audio", pcm24k: modelFrames(100, level) });
        clock.advance(100);
      }
    },
    acknowledgeAll() {
      for (const chunk of audioOutputs(emitted)) {
        engine.handleAudioPlayed(chunk.id);
      }
    },
    modelSpeaks(ms) {
      harness.streamModel(ms, "loud");
      harness.streamModel(1000, "quiet");
      harness.acknowledgeAll();
    },
  };
  return harness;
}

export const userDelta = (delta: string, startMs = 0, endMs = 200): LiveVendorEvent => ({
  type: "userTranscript",
  delta,
  startMs,
  endMs,
});

export const assistantDelta = (delta: string, startMs = 0, endMs = 200): LiveVendorEvent => ({
  type: "assistantTranscript",
  delta,
  startMs,
  endMs,
});

export const delegation = (id: string, offsetMs = 1000): LiveVendorEvent => ({
  type: "delegationRequested",
  id,
  offsetMs,
});

export const vendorError = (
  code: string,
  options: { recoverable?: boolean; clientEventType?: string | null } = {},
): LiveVendorEvent => ({
  type: "error",
  recoverable: options.recoverable ?? true,
  code,
  message: "boom",
  clientEventType: options.clientEventType ?? null,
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

export function shellStarted(callId: string, command: string): AgentStreamEvent {
  return {
    type: "timeline",
    provider: "claude",
    item: {
      type: "tool_call",
      callId,
      name: "Bash",
      status: "running",
      error: null,
      detail: { type: "shell", command },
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

export function activityLogs(emitted: SessionOutboundMessage[]) {
  return emitted
    .filter((message): message is OutboundOf<"activity_log"> => message.type === "activity_log")
    .map((message) => ({ type: message.payload.type, content: message.payload.content }));
}
