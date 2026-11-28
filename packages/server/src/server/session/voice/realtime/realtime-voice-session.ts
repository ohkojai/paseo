import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { AgentManagerEvent } from "../../../agent/agent-manager.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { parsePcmRateFromFormat } from "../../../speech/audio.js";
import { Pcm16Upsampler16To24 } from "./audio-resample.js";
import { AssistantPlayback, type AssistantAudioChunk } from "./assistant-playback.js";
import {
  createAgentEventMapperState,
  mapAgentStreamEventToBridgeEvents,
} from "./agent-event-mapper.js";
import {
  buildAgentContextItem,
  buildRealtimeInstructions,
  buildTranscriptTailItems,
  type AgentContextInput,
} from "./context-seed.js";
import {
  createDelegationTools,
  type RealtimeAgentHost,
  type RealtimeDelegationTools,
} from "./delegation-tools.js";
import { RealtimeEventBridge } from "./event-bridge.js";
import {
  ErrorBurstGuard,
  IdleGuard,
  ReconnectBackoff,
  ResponseRateCap,
  SessionCapGuard,
  ToolChainGuard,
  systemGuardClock,
  type GuardClock,
  type GuardTimerHandle,
} from "./guards.js";
import type { ResolvedRealtimeVoiceConfig } from "./realtime-config.js";
import { TranscriptLog, type RealtimeUtterance } from "./transcript-log.js";
import {
  REALTIME_AUDIO_SAMPLE_RATE_HZ,
  isRealtimeVendorError,
  type RealtimeToolCallEvent,
  type RealtimeVadConfig,
  type RealtimeVendorConnectConfig,
  type RealtimeVendorEvent,
  type RealtimeVendorSession,
} from "./vendor/realtime-vendor.js";

export const ROTATION_AFTER_MS = 55 * 60 * 1000;
export const ROTATION_QUIET_WAIT_MS = 2 * 60 * 1000;
export const BRIDGE_FLUSH_TICK_MS = 3000;
/** How long after the user stops speaking the vendor is expected to start its own response. */
export const VAD_RESPONSE_GRACE_MS = 1500;

const MIC_INPUT_RATE_HZ = 16000;
const WAIT_FOR_USER_TOOL = "wait_for_user";
// The vendor's name for the client event whose failure means "the response we asked for never began".
const RESPONSE_CREATE_CLIENT_EVENT = "response.create";

/** What the engine needs to know about the bound agent, fetched on every (re)connect. */
export interface RealtimeAgentContextSource {
  getContext(): Promise<AgentContextInput>;
}

export type RealtimeVoiceEndCode =
  | "idle"
  | "session_cap"
  | "auth_failed"
  | "quota_exhausted"
  | "session_config_rejected"
  | "reconnect_failed"
  | "error_burst"
  | "tool_chain_limit";

export interface RealtimeVoiceEndReason {
  code: RealtimeVoiceEndCode;
  /** Suitable to show the user. */
  message: string;
}

export interface RealtimeVoiceSessionOptions {
  agentId: string;
  config: ResolvedRealtimeVoiceConfig;
  /** Called once per vendor connection, including reconnects and rotations. */
  createVendorSession: () => RealtimeVendorSession;
  host: RealtimeAgentHost;
  contextSource: RealtimeAgentContextSource;
  /** Events of the bound agent only. Returns the unsubscribe function. */
  subscribeAgentEvents: (listener: (event: AgentManagerEvent) => void) => () => void;
  emit: (message: SessionOutboundMessage) => void;
  /** The engine ended itself and has already released everything; the owner must end voice mode. */
  onEnded: (reason: RealtimeVoiceEndReason) => void;
  logger: Logger;
  clock?: GuardClock;
  random?: () => number;
  createId?: () => string;
}

type Lifecycle = "created" | "connecting" | "live" | "reconnecting" | "stopped";
type ResponseOrigin = "bridge" | "tool" | "vad";
type SessionKind = "initial" | "reconnect" | "rotate";

interface ActiveResponse {
  /** Null between asking for a response and the vendor confirming it. */
  id: string | null;
  origin: ResponseOrigin;
  stoppedByUser: boolean;
}

const END_MESSAGES: Record<RealtimeVoiceEndCode, string> = {
  idle: "Voice mode ended after a period of inactivity.",
  session_cap: "Voice mode reached its maximum session length.",
  auth_failed: "The realtime voice service rejected the API key.",
  quota_exhausted: "The realtime voice account has no remaining credit.",
  session_config_rejected: "The realtime voice service rejected the session configuration.",
  reconnect_failed: "Lost the realtime voice connection and could not restore it.",
  error_burst: "The realtime voice service reported too many errors.",
  tool_chain_limit: "The realtime voice model made too many tool calls in a row.",
};

function endReason(code: RealtimeVoiceEndCode): RealtimeVoiceEndReason {
  return { code, message: END_MESSAGES[code] };
}

function terminalCodeFor(error: unknown): RealtimeVoiceEndCode | null {
  if (!isRealtimeVendorError(error)) {
    return null;
  }
  switch (error.code) {
    case "auth_failed":
    case "quota_exhausted":
    case "session_config_rejected":
      return error.code;
    default:
      return null;
  }
}

function errorKind(error: unknown): string {
  return isRealtimeVendorError(error) ? error.code : "unexpected";
}

export class RealtimeVoiceSession {
  private readonly options: RealtimeVoiceSessionOptions;
  private readonly logger: Logger;
  private readonly clock: GuardClock;
  private readonly createId: () => string;
  private readonly tools: RealtimeDelegationTools;
  private readonly playback: AssistantPlayback;
  private readonly transcriptLog = new TranscriptLog();
  private readonly upsampler = new Pcm16Upsampler16To24();
  private readonly idleGuard: IdleGuard;
  private readonly capGuard: SessionCapGuard;
  private readonly backoff: ReconnectBackoff;
  private readonly errorBurst: ErrorBurstGuard;
  private readonly rateCap: ResponseRateCap;
  private readonly toolChain = new ToolChainGuard();
  private readonly mapperState = createAgentEventMapperState();
  private readonly suppressedResponseIds = new Set<string>();

  private bridge: RealtimeEventBridge | null = null;
  private lifecycle: Lifecycle = "created";
  private vendor: RealtimeVendorSession | null = null;
  private unsubscribeVendor: (() => void) | null = null;
  private generation = 0;

  private response: ActiveResponse | null = null;
  private suppressNextCreatedResponse = false;
  private userSpeaking = false;
  private awaitingVadResponse = false;
  private turnPhaseOpen = false;
  private toolResponseWanted = false;
  private toolCallsInFlight = 0;
  private warnedUnsupportedFormat = false;

  private flushTimer: GuardTimerHandle | null = null;
  private graceTimer: GuardTimerHandle | null = null;
  private reconnectTimer: GuardTimerHandle | null = null;
  private rotationTimer: GuardTimerHandle | null = null;
  private rotationForceTimer: GuardTimerHandle | null = null;
  private rotationRetryTimer: GuardTimerHandle | null = null;
  private rotationPending = false;
  private rotating = false;

  constructor(options: RealtimeVoiceSessionOptions) {
    this.options = options;
    this.logger = options.logger;
    this.clock = options.clock ?? systemGuardClock;
    this.createId = options.createId ?? randomUUID;
    const now = (): number => this.clock.now();
    this.tools = createDelegationTools({ agentId: options.agentId, host: options.host });
    this.playback = new AssistantPlayback({
      emitChunk: (chunk) => this.emitAudioChunk(chunk),
      createGroupId: this.createId,
    });
    this.idleGuard = new IdleGuard({
      clock: this.clock,
      ...(options.config.idleTimeoutMs === undefined
        ? {}
        : { idleTimeoutMs: options.config.idleTimeoutMs }),
      onIdle: () => this.terminate("idle"),
    });
    this.capGuard = new SessionCapGuard({
      clock: this.clock,
      ...(options.config.maxSessionMs === undefined
        ? {}
        : { maxSessionMs: options.config.maxSessionMs }),
      onCap: () => this.terminate("session_cap"),
    });
    this.backoff = new ReconnectBackoff({
      now,
      ...(options.random === undefined ? {} : { random: options.random }),
    });
    this.errorBurst = new ErrorBurstGuard({ now });
    this.rateCap = new ResponseRateCap({ now });
  }

  /** Utterances captured so far, oldest first. For the Phase 2 transcript store. */
  get transcript(): RealtimeUtterance[] {
    return this.transcriptLog.utterances;
  }

  /**
   * Opens the first vendor connection. Rejects (after releasing everything) when it cannot be
   * opened; the error is the vendor's `RealtimeVendorError` and the owner shows it. Later failures
   * are retried or reported through `onEnded`.
   */
  async start(): Promise<void> {
    if (this.lifecycle !== "created") {
      throw new Error("RealtimeVoiceSession was already started");
    }
    this.lifecycle = "connecting";
    this.bridge = this.createBridge();
    this.idleGuard.start();
    this.capGuard.start();
    try {
      const vendor = await this.openSession("initial");
      if (vendor === null) {
        return;
      }
      this.adoptSession(vendor, "initial");
    } catch (error) {
      this.logger.warn({ kind: errorKind(error) }, "Realtime voice start failed");
      this.teardown();
      throw error;
    }
  }

  /** 16 kHz PCM16 mono from the app (`voice_audio_chunk`). Dropped while there is no live session. */
  handleAudioChunk(audioBase64: string, format: string): void {
    const vendor = this.vendor;
    if (this.lifecycle !== "live" || vendor === null) {
      return;
    }
    const pcm = Buffer.from(audioBase64, "base64");
    if (pcm.length === 0) {
      return;
    }
    const sampleRateHz = parsePcmRateFromFormat(format, MIC_INPUT_RATE_HZ);
    if (sampleRateHz === REALTIME_AUDIO_SAMPLE_RATE_HZ) {
      vendor.sendAudio(pcm);
      return;
    }
    if (sampleRateHz !== MIC_INPUT_RATE_HZ || !format.toLowerCase().includes("pcm")) {
      this.warnUnsupportedFormatOnce(format);
      return;
    }
    const upsampled = this.upsampler.push(pcm);
    if (upsampled.length > 0) {
      vendor.sendAudio(upsampled);
    }
  }

  /**
   * The user pressed stop: silence the assistant and what it had queued to say. The agent keeps
   * working; only `cancel_agent_run` interrupts it.
   */
  handleAbort(): void {
    const vendor = this.vendor;
    if (this.lifecycle !== "live" || vendor === null) {
      return;
    }
    this.bridge?.dropPendingSpeech();
    this.toolResponseWanted = false;
    if (this.response) {
      this.response.stoppedByUser = true;
      this.safely("cancel response", () => vendor.cancelResponse());
    }
    this.interruptAssistant();
  }

  /** The client played audio chunk `id` (`audio_played`). */
  handleAudioPlayed(id: string): void {
    if (!this.playback.acknowledge(id)) {
      this.logger.debug("Ignored audio_played for an untracked chunk");
      return;
    }
    this.maybeRotate();
  }

  /** The owner ended voice mode. Releases everything; `onEnded` is not called. */
  stop(reason: string): void {
    if (this.lifecycle === "stopped") {
      return;
    }
    this.logger.info({ reason }, "Realtime voice stopped");
    this.teardown();
  }

  /** Idempotent. Closes the vendor session and leaves no timers or subscriptions behind. */
  cleanup(): void {
    this.teardown();
  }

  private createBridge(): RealtimeEventBridge {
    return new RealtimeEventBridge({
      clock: this.clock,
      sink: {
        createItem: (item) => this.requireVendor().createItem(item),
        createResponse: (responseOptions) => this.requestResponse("bridge", responseOptions),
      },
      gate: {
        isResponseActive: () => this.lifecycle !== "live" || this.response !== null,
        isUserSpeaking: () => this.userSpeaking || this.awaitingVadResponse,
        tryAcquireResponse: () => this.rateCap.tryAcquire(),
      },
      subscribe: (listener) =>
        this.options.subscribeAgentEvents((event) => {
          this.idleGuard.touch();
          this.toolChain.reset();
          const mapped = mapAgentStreamEventToBridgeEvents(event, {
            agentId: this.options.agentId,
            state: this.mapperState,
            now: () => this.clock.now(),
          });
          for (const bridgeEvent of mapped) {
            listener(bridgeEvent);
          }
        }),
    });
  }

  // A method, so narrowing from an earlier check does not hide a stop() that happened during an await.
  private isStopped(): boolean {
    return this.lifecycle === "stopped";
  }

  private requireVendor(): RealtimeVendorSession {
    if (this.vendor === null) {
      throw new Error("No live realtime session");
    }
    return this.vendor;
  }

  private buildConnectConfig(
    instructions: string,
    tools: RealtimeVendorConnectConfig["tools"],
  ): RealtimeVendorConnectConfig {
    const { config } = this.options;
    return {
      model: config.model,
      voice: config.voice,
      instructions,
      tools,
      vad: this.buildVad(),
      audioFormat: { encoding: "pcm16", sampleRateHz: REALTIME_AUDIO_SAMPLE_RATE_HZ },
    };
  }

  private buildVad(): RealtimeVadConfig {
    const overrides = this.options.config.turnDetection;
    return {
      mode: "server_vad",
      ...(overrides?.threshold === undefined ? {} : { threshold: overrides.threshold }),
      ...(overrides?.prefixPaddingMs === undefined
        ? {}
        : { prefixPaddingMs: overrides.prefixPaddingMs }),
      ...(overrides?.silenceDurationMs === undefined
        ? {}
        : { silenceDurationMs: overrides.silenceDurationMs }),
    };
  }

  /**
   * Connects a fresh vendor session and seeds it. Returns null when the engine was stopped while
   * connecting. The caller adopts the returned session.
   */
  private async openSession(kind: SessionKind): Promise<RealtimeVendorSession | null> {
    const context = await this.options.contextSource.getContext();
    if (this.isStopped()) {
      return null;
    }
    const vendor = this.options.createVendorSession();
    try {
      await vendor.connect(
        this.buildConnectConfig(
          buildRealtimeInstructions({
            agentTitle: context.title,
            cwd: context.cwd,
            provider: context.provider,
            model: context.model,
          }),
          this.tools.definitions,
        ),
      );
      if (this.isStopped()) {
        vendor.close();
        return null;
      }
      vendor.createItem(buildAgentContextItem(context));
      if (kind !== "initial") {
        for (const item of buildTranscriptTailItems(this.transcriptLog.utterances)) {
          vendor.createItem(item);
        }
      }
    } catch (error) {
      vendor.close();
      throw error;
    }
    return vendor;
  }

  private adoptSession(vendor: RealtimeVendorSession, kind: SessionKind): void {
    const previous = this.vendor;
    this.detachVendor();
    previous?.close();
    this.generation += 1;
    const { generation } = this;
    this.vendor = vendor;
    this.unsubscribeVendor = vendor.onEvent((event) => this.handleVendorEvent(event, generation));
    this.lifecycle = "live";
    this.clearTimer("reconnectTimer");
    this.resetConversationState();
    this.errorBurst.reset();
    this.upsampler.reset();
    this.backoff.markConnected();
    this.armRotation();
    this.armFlushTick();
    if (kind !== "initial") {
      this.bridge?.resetForNewSession();
    }
    this.bridge?.flush();
    this.logger.info({ kind, generation }, "Realtime voice session live");
  }

  private detachVendor(): void {
    this.unsubscribeVendor?.();
    this.unsubscribeVendor = null;
    this.vendor = null;
  }

  private resetConversationState(): void {
    this.response = null;
    this.suppressedResponseIds.clear();
    this.suppressNextCreatedResponse = false;
    this.toolResponseWanted = false;
    this.toolCallsInFlight = 0;
    this.awaitingVadResponse = false;
    this.clearTimer("graceTimer");
    this.playback.reset();
    this.closeTurnPhase();
    if (this.userSpeaking) {
      this.userSpeaking = false;
      this.emitVoiceInputState(false);
    }
  }

  private handleVendorEvent(event: RealtimeVendorEvent, generation: number): void {
    if (generation !== this.generation || this.lifecycle === "stopped") {
      return;
    }
    switch (event.type) {
      case "speechStarted":
        this.onSpeechStarted();
        return;
      case "speechStopped":
        this.onSpeechStopped(event.itemId);
        return;
      case "inputTranscript":
        this.onInputTranscript(event.itemId, event.text);
        return;
      case "audio":
        this.onAudio(event.itemId, event.responseId, event.pcm24k);
        return;
      case "outputTranscript":
        this.onOutputTranscript(event.itemId, event.text);
        return;
      case "responseCreated":
        this.onResponseCreated(event.responseId);
        return;
      case "responseDone":
        this.onResponseDone(event.responseId, event.status);
        return;
      case "toolCall":
        this.onToolCall(event);
        return;
      case "error":
        this.onVendorError(event);
        return;
      case "closed":
        this.onVendorClosed(event.byClient, event.code);
        return;
    }
  }

  private onSpeechStarted(): void {
    this.userSpeaking = true;
    this.awaitingVadResponse = false;
    this.clearTimer("graceTimer");
    this.idleGuard.touch();
    this.toolChain.reset();
    this.closeTurnPhase();
    this.emitVoiceInputState(true);
    // The vendor cancels its own response on speech; this only settles our side of it. The agent run
    // is never touched by speech.
    this.interruptAssistant();
  }

  private onSpeechStopped(itemId: string | null): void {
    this.userSpeaking = false;
    this.idleGuard.touch();
    if (itemId !== null) {
      this.transcriptLog.reserveUser(itemId, this.clock.now());
    }
    this.emitVoiceInputState(false);
    if (this.response === null) {
      this.awaitingVadResponse = true;
      this.clearTimer("graceTimer");
      this.graceTimer = this.clock.setTimeout(() => {
        this.graceTimer = null;
        this.awaitingVadResponse = false;
        this.closeTurnPhase();
        this.afterResponseSettled();
      }, VAD_RESPONSE_GRACE_MS);
      return;
    }
    this.afterResponseSettled();
  }

  private onInputTranscript(itemId: string, text: string): void {
    this.idleGuard.touch();
    this.transcriptLog.completeUser(itemId, text, this.clock.now());
    const spoken = text.trim();
    if (spoken.length === 0) {
      return;
    }
    this.emitActivityLog("transcript", spoken);
    // The vendor delivers this after it started answering. A non-empty transcription_result makes
    // the client phase "waiting" (and play the thinking tone), so it is sent only while nothing is
    // being said; closeTurnPhase() then clears it before audio or the response ends.
    if (this.response === null && !this.playback.hasOutstandingAudio) {
      this.turnPhaseOpen = true;
      this.emitTranscriptionResult(spoken);
    }
  }

  private onAudio(itemId: string, responseId: string, pcm24k: Buffer): void {
    if (this.suppressedResponseIds.has(responseId)) {
      const truncation = this.playback.truncationForLateAudio(itemId);
      if (truncation) {
        this.truncateItem(truncation.itemId, truncation.audioEndMs);
      }
      return;
    }
    this.playback.push(itemId, pcm24k);
  }

  private onOutputTranscript(itemId: string, text: string): void {
    this.playback.endItem(itemId);
    this.transcriptLog.addAssistant(itemId, text, this.clock.now());
    const spoken = text.trim();
    if (spoken.length > 0) {
      this.emitActivityLog("assistant", spoken);
    }
  }

  private onResponseCreated(responseId: string): void {
    this.awaitingVadResponse = false;
    this.clearTimer("graceTimer");
    this.toolResponseWanted = false;
    const origin = this.response?.id === null ? this.response.origin : "vad";
    this.response = { id: responseId, origin, stoppedByUser: false };
    if (this.suppressNextCreatedResponse) {
      this.suppressNextCreatedResponse = false;
      this.suppressedResponseIds.add(responseId);
    }
  }

  private onResponseDone(responseId: string, status: string): void {
    this.suppressedResponseIds.delete(responseId);
    const finished = this.response;
    if (finished !== null && finished.id !== null && finished.id !== responseId) {
      return;
    }
    this.response = null;
    this.playback.endAll();
    this.closeTurnPhase();
    if (status === "cancelled" && finished?.origin === "bridge" && !finished.stoppedByUser) {
      const spokenEventId = this.bridge?.lastSpokenEventId ?? null;
      if (spokenEventId !== null) {
        this.bridge?.onResponseCancelled(spokenEventId);
      }
    }
    this.afterResponseSettled();
  }

  private afterResponseSettled(): void {
    this.bridge?.flush();
    this.respondToToolOutputs();
    this.maybeRotate();
  }

  private onToolCall(event: RealtimeToolCallEvent): void {
    this.idleGuard.touch();
    if (this.toolChain.recordToolCall()) {
      this.logger.warn(
        { chainLength: this.toolChain.chainLength },
        "Realtime tool chain limit hit",
      );
      this.terminate("tool_chain_limit");
      return;
    }
    this.toolCallsInFlight += 1;
    this.logger.debug({ tool: event.name }, "Realtime tool call");
    void this.answerToolCall(event, this.generation);
  }

  private async answerToolCall(event: RealtimeToolCallEvent, generation: number): Promise<void> {
    const output = await this.tools.handle({
      callId: event.callId,
      name: event.name,
      args: event.args,
    });
    if (generation !== this.generation || this.vendor === null) {
      return;
    }
    this.toolCallsInFlight -= 1;
    this.safely("send tool output", () =>
      this.requireVendor().createItem({
        type: "function_call_output",
        callId: event.callId,
        output,
      }),
    );
    if (event.name !== WAIT_FOR_USER_TOOL) {
      this.toolResponseWanted = true;
    }
    this.respondToToolOutputs();
  }

  /**
   * Model-initiated: not counted by the rate cap. Waits for every call of the batch to be answered,
   * and for a quiet moment; a user turn that starts first answers with the outputs in context.
   */
  private respondToToolOutputs(): void {
    if (
      !this.toolResponseWanted ||
      this.toolCallsInFlight > 0 ||
      this.lifecycle !== "live" ||
      this.response !== null ||
      this.userSpeaking ||
      this.awaitingVadResponse
    ) {
      return;
    }
    this.toolResponseWanted = false;
    this.safely("create tool response", () => this.requestResponse("tool"));
  }

  private requestResponse(
    origin: ResponseOrigin,
    responseOptions?: { instructions?: string },
  ): void {
    this.requireVendor().createResponse(responseOptions);
    this.response = { id: null, origin, stoppedByUser: false };
  }

  private onVendorError(event: Extract<RealtimeVendorEvent, { type: "error" }>): void {
    this.logger.warn(
      {
        code: event.code,
        recoverable: event.recoverable,
        clientEventType: event.clientEventType,
      },
      "Realtime vendor error",
    );
    if (!event.recoverable) {
      return;
    }
    if (event.clientEventType === RESPONSE_CREATE_CLIENT_EVENT && this.response?.id === null) {
      this.response = null;
    }
    if (this.errorBurst.record()) {
      this.terminate("error_burst");
    }
  }

  private onVendorClosed(byClient: boolean, code: number): void {
    if (byClient) {
      return;
    }
    this.logger.warn({ code }, "Realtime vendor connection closed unexpectedly");
    this.detachVendor();
    this.resetConversationState();
    this.lifecycle = "reconnecting";
    this.scheduleReconnect();
  }

  private scheduleReconnect(retryAfterMs?: number): void {
    const decision = this.backoff.nextDelayOrExhausted(
      retryAfterMs === undefined ? {} : { retryAfterMs },
    );
    if (decision.kind === "exhausted") {
      this.terminate("reconnect_failed");
      return;
    }
    this.logger.info(
      { attempt: decision.attempt, delayMs: decision.delayMs },
      "Realtime reconnect",
    );
    this.clearTimer("reconnectTimer");
    this.reconnectTimer = this.clock.setTimeout(() => {
      this.reconnectTimer = null;
      void this.reconnect();
    }, decision.delayMs);
  }

  private async reconnect(): Promise<void> {
    if (this.lifecycle !== "reconnecting" || this.rotating) {
      return;
    }
    try {
      const vendor = await this.openSession("reconnect");
      if (vendor !== null) {
        this.adoptSession(vendor, "reconnect");
      }
    } catch (error) {
      this.onSessionOpenFailed(error);
    }
  }

  private onSessionOpenFailed(error: unknown): void {
    this.logger.warn({ kind: errorKind(error) }, "Realtime session could not be opened");
    if (this.lifecycle === "stopped") {
      return;
    }
    const terminalCode = terminalCodeFor(error);
    if (terminalCode !== null) {
      this.terminate(terminalCode);
      return;
    }
    const retryAfterMs = (isRealtimeVendorError(error) ? error.retryAfterMs : null) ?? undefined;
    if (this.lifecycle === "reconnecting") {
      this.scheduleReconnect(retryAfterMs);
      return;
    }
    this.scheduleRotationRetry(retryAfterMs);
  }

  private armRotation(): void {
    this.clearTimer("rotationTimer");
    this.clearTimer("rotationForceTimer");
    this.clearTimer("rotationRetryTimer");
    this.rotationPending = false;
    this.rotationTimer = this.clock.setTimeout(() => {
      this.rotationTimer = null;
      this.rotationPending = true;
      this.rotationForceTimer = this.clock.setTimeout(() => {
        this.rotationForceTimer = null;
        this.rotateNow();
      }, ROTATION_QUIET_WAIT_MS);
      this.maybeRotate();
    }, ROTATION_AFTER_MS);
  }

  private isQuiet(): boolean {
    return (
      this.lifecycle === "live" &&
      this.response === null &&
      !this.userSpeaking &&
      !this.awaitingVadResponse &&
      this.toolCallsInFlight === 0 &&
      !this.playback.hasOutstandingAudio
    );
  }

  private maybeRotate(): void {
    if (this.rotationPending && !this.rotating && this.isQuiet()) {
      this.rotateNow();
    }
  }

  private scheduleRotationRetry(retryAfterMs?: number): void {
    const decision = this.backoff.nextDelayOrExhausted(
      retryAfterMs === undefined ? {} : { retryAfterMs },
    );
    if (decision.kind === "exhausted") {
      this.terminate("reconnect_failed");
      return;
    }
    this.clearTimer("rotationRetryTimer");
    this.rotationRetryTimer = this.clock.setTimeout(() => {
      this.rotationRetryTimer = null;
      this.rotateNow();
    }, decision.delayMs);
  }

  private rotateNow(): void {
    this.clearTimer("rotationForceTimer");
    this.rotationPending = false;
    if (this.rotating || this.lifecycle === "stopped") {
      return;
    }
    this.rotating = true;
    void this.rotate();
  }

  private async rotate(): Promise<void> {
    try {
      const vendor = await this.openSession("rotate");
      if (vendor !== null) {
        this.adoptSession(vendor, "rotate");
      }
    } catch (error) {
      this.rotating = false;
      this.onSessionOpenFailed(error);
      return;
    }
    this.rotating = false;
  }

  private armFlushTick(): void {
    if (this.flushTimer !== null) {
      return;
    }
    const tick = (): void => {
      this.flushTimer = this.clock.setTimeout(tick, BRIDGE_FLUSH_TICK_MS);
      this.bridge?.flush();
    };
    this.flushTimer = this.clock.setTimeout(tick, BRIDGE_FLUSH_TICK_MS);
  }

  /**
   * Barge-in or stop button: the user heard only what the client acknowledged, so the vendor is told
   * to forget the rest, and audio still waiting to be sent is dropped.
   */
  private interruptAssistant(): void {
    for (const truncation of this.playback.interrupt()) {
      this.truncateItem(truncation.itemId, truncation.audioEndMs);
    }
    if (this.response === null) {
      return;
    }
    if (this.response.id === null) {
      this.suppressNextCreatedResponse = true;
    } else {
      this.suppressedResponseIds.add(this.response.id);
    }
  }

  private truncateItem(itemId: string, audioEndMs: number): void {
    this.safely("truncate", () => this.requireVendor().truncate(itemId, audioEndMs));
  }

  private closeTurnPhase(): void {
    if (!this.turnPhaseOpen) {
      return;
    }
    this.turnPhaseOpen = false;
    this.emitTranscriptionResult("");
  }

  private emitAudioChunk(chunk: AssistantAudioChunk): void {
    this.closeTurnPhase();
    this.options.emit({
      type: "audio_output",
      payload: {
        audio: chunk.pcm24k.toString("base64"),
        format: "pcm",
        id: chunk.id,
        groupId: chunk.groupId,
        chunkIndex: chunk.chunkIndex,
        isLastChunk: chunk.isLastChunk,
        isVoiceMode: true,
      },
    });
  }

  private emitVoiceInputState(isSpeaking: boolean): void {
    this.options.emit({ type: "voice_input_state", payload: { isSpeaking } });
  }

  private emitTranscriptionResult(text: string): void {
    this.options.emit({
      type: "transcription_result",
      payload: { text, requestId: this.createId() },
    });
  }

  private emitActivityLog(type: "transcript" | "assistant", content: string): void {
    this.options.emit({
      type: "activity_log",
      payload: { id: this.createId(), timestamp: new Date(this.clock.now()), type, content },
    });
  }

  private warnUnsupportedFormatOnce(format: string): void {
    if (this.warnedUnsupportedFormat) {
      return;
    }
    this.warnedUnsupportedFormat = true;
    this.logger.warn({ format }, "Dropping mic audio in an unsupported format");
  }

  /** Vendor calls fail with `not_connected` when the socket died; the close event drives recovery. */
  private safely(action: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.logger.warn({ action, kind: errorKind(error) }, "Realtime vendor call failed");
    }
  }

  private clearTimer(
    name:
      | "flushTimer"
      | "graceTimer"
      | "reconnectTimer"
      | "rotationTimer"
      | "rotationForceTimer"
      | "rotationRetryTimer",
  ): void {
    const handle = this[name];
    if (handle !== null) {
      this.clock.clearTimeout(handle);
      this[name] = null;
    }
  }

  private terminate(code: RealtimeVoiceEndCode): void {
    if (this.lifecycle === "stopped") {
      return;
    }
    this.logger.info({ code }, "Realtime voice ended");
    this.teardown();
    this.options.onEnded(endReason(code));
  }

  private teardown(): void {
    if (this.lifecycle === "stopped") {
      return;
    }
    this.lifecycle = "stopped";
    this.generation += 1;
    this.clearTimer("flushTimer");
    this.clearTimer("graceTimer");
    this.clearTimer("reconnectTimer");
    this.clearTimer("rotationTimer");
    this.clearTimer("rotationForceTimer");
    this.clearTimer("rotationRetryTimer");
    this.idleGuard.stop();
    this.capGuard.stop();
    this.bridge?.dispose();
    this.bridge = null;
    const vendor = this.vendor;
    this.detachVendor();
    this.playback.reset();
    this.safely("close", () => vendor?.close());
  }
}
