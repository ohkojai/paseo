/**
 * Engine controller for ONE voice-enabled agent on GPT-Live (full duplex, no response lifecycle).
 * It owns the vendor session(s) and wires the building blocks together; every decision lives in
 * those blocks, this file only routes events between them:
 *
 *   mic 16 kHz -> LocalSpeechDetector (16 kHz) -> upsample 24 kHz -> vendor (continuous: silence
 *     frames fill a stalled mic)
 *   vendor audio -> OutputSpeechGate -> (squelch) -> OutputPacer -> `audio_output`
 *   detector onset/stop + user transcript deltas -> BargeInController (hold, release or drop)
 *   user/assistant transcript + delegation hint -> DelegationRouter -> host (steer), permission
 *     answers, `say`/`note`
 *   agent events -> LiveEventBridge -> `say` / `guide` / `note` once the model and user are quiet
 *
 * A vendor session is replaced on reconnect and on rotation; the router (its transcript offsets and
 * delegation ids are session-scoped) is recreated with it, everything else lives for the engine.
 * Speech never touches the agent; only the stop button drops playback and queued speech.
 */
import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { AgentManagerEvent } from "../../../agent/agent-manager.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { parsePcmRateFromFormat } from "../../../speech/audio.js";
import {
  createAgentEventMapperState,
  mapAgentStreamEventToBridgeEvents,
  type RealtimeBridgeEvent,
} from "./agent-event-mapper.js";
import { Pcm16Upsampler16To24 } from "./audio-resample.js";
import { BargeInController } from "./barge-in-controller.js";
import { chatMessageKey, formatChatContext, type AcceptedChatContext } from "./chat-context.js";
import { DelegationRouter, type PendingApproval } from "./delegation-router.js";
import {
  DelegationRateGuard,
  ErrorBurstGuard,
  IdleGuard,
  ReconnectBackoff,
  ResponseRateCap,
  SessionCapGuard,
  systemGuardClock,
  type GuardClock,
  type GuardTimerHandle,
} from "./guards.js";
import { LiveEventBridge } from "./live-event-bridge.js";
import {
  AGENT_CONTEXT_ITEM_MAX_CHARS,
  buildLiveInstructions,
  buildLiveStartInput,
} from "./live-instructions.js";
import { LocalSpeechDetector, LOCAL_SPEECH_SAMPLE_RATE_HZ } from "./local-speech-detector.js";
import { OUTPUT_BYTES_PER_MS, OutputPacer, type PacedAudioChunk } from "./output-pacer.js";
import { OUTPUT_GATE_FRAME_BYTES, OutputSpeechGate } from "./output-speech-gate.js";
import type { ResolvedRealtimeVoiceConfig } from "./realtime-config.js";
import type { RealtimeAgentContextSource } from "./realtime-agent-host.js";
import type { RealtimeAgentHost } from "./realtime-agent-types.js";
import { TranscriptLog, type RealtimeUtterance } from "./transcript-log.js";
import {
  LIVE_AUDIO_SAMPLE_RATE_HZ,
  LiveVendorError,
  isLiveVendorError,
  type LiveClosedEvent,
  type LiveVendorEvent,
  type LiveVendorSession,
} from "./vendor/live-vendor.js";
import { unwrapVoiceRequest, wrapVoiceRequest } from "./voice-request.js";

export const LIVE_ROTATION_MARGIN_MS = 2 * 60 * 1000;
export const LIVE_ROTATION_FALLBACK_MS = 55 * 60 * 1000;
export const LIVE_ROTATION_QUIET_WAIT_MS = 2 * 60 * 1000;
export const LIVE_ROTATION_POLL_MS = 500;
/** The vendor wants a continuous stream: a mic quiet this long is filled with silence frames. */
export const LIVE_MIC_STALL_MS = 250;
export const LIVE_SILENCE_FRAME_MS = 100;
/** Silence filler stops after this long without real mic audio, until the mic resumes. */
export const LIVE_SILENCE_FILL_MAX_MS = 10 * 60 * 1000;
/** A user turn is written to the transcript this long after its last transcript delta. */
export const LIVE_USER_TURN_QUIET_MS = 1000;
/** An assistant speech burst ends when no output transcript delta arrived for this long. */
export const LIVE_ASSISTANT_BURST_GAP_MS = 1500;
export const LIVE_USER_DELTA_SPEAKING_MS = 700;
export const LIVE_ACK_PENDING_MS = 1500;
export const LIVE_BRIDGE_MODEL_QUIET_MS = 300;
export const LIVE_ABORT_QUIET_MS = 250;
export const LIVE_ABORT_POLL_MS = 50;
export const LIVE_ABORT_SQUELCH_CEILING_MS = 10_000;
export const LIVE_STOP_GUIDE_TEXT = "Stop talking and wait for the user.";

const CHAT_CONTEXT_MAX_ITEMS = 24;
const MIC_INPUT_RATE_HZ = LOCAL_SPEECH_SAMPLE_RATE_HZ;
const SILENCE_FRAME_BYTES = (MIC_INPUT_RATE_HZ * 2 * LIVE_SILENCE_FRAME_MS) / 1000;

export type LiveVoiceEndCode =
  | "idle"
  | "session_cap"
  | "auth_failed"
  | "quota_exhausted"
  | "session_config_rejected"
  | "reconnect_failed"
  | "error_burst"
  | "delegation_rate"
  | "content_blocked";

export interface LiveVoiceEndReason {
  code: LiveVoiceEndCode;
  /** Suitable to show the user. */
  message: string;
}

export interface LiveVoiceSessionOptions {
  agentId: string;
  config: ResolvedRealtimeVoiceConfig;
  /** Called once per vendor connection, including reconnects and rotations. */
  createVendorSession: () => LiveVendorSession;
  /** Only `sendVoiceRequest` and `respondToPermission` are used; speech never interrupts the agent. */
  host: RealtimeAgentHost;
  contextSource: RealtimeAgentContextSource;
  /** Events of the bound agent only. Returns the unsubscribe function. */
  subscribeAgentEvents: (listener: (event: AgentManagerEvent) => void) => () => void;
  emit: (message: SessionOutboundMessage) => void;
  /** The engine ended itself and has already released everything; the owner must end voice mode. */
  onEnded: (reason: LiveVoiceEndReason) => void;
  logger: Logger;
  clock?: GuardClock;
  random?: () => number;
  createId?: () => string;
}

type Lifecycle = "created" | "connecting" | "live" | "reconnecting" | "stopped";
type SessionKind = "initial" | "reconnect" | "rotate";
type Opening = "none" | "reconnect" | "rotate";
type TimerName =
  | "mic"
  | "reconnect"
  | "rotation"
  | "rotationForce"
  | "rotationPoll"
  | "rotationRetry"
  | "userTurn"
  | "assistantBurst"
  | "abortSquelch";

const END_MESSAGES: Record<LiveVoiceEndCode, string> = {
  idle: "Voice mode ended after a period of inactivity.",
  session_cap: "Voice mode reached its maximum session length.",
  auth_failed: "The realtime voice service rejected the API key.",
  quota_exhausted: "The realtime voice account has no remaining credit.",
  session_config_rejected: "The realtime voice service rejected the session configuration.",
  reconnect_failed: "Lost the realtime voice connection and could not restore it.",
  error_burst: "The realtime voice service reported too many errors.",
  delegation_rate: "The realtime voice model delegated too many requests in a row.",
  content_blocked: "The realtime voice service ended the conversation.",
};

function endReason(code: LiveVoiceEndCode): LiveVoiceEndReason {
  return { code, message: END_MESSAGES[code] };
}

function terminalCodeFor(error: unknown): LiveVoiceEndCode | null {
  if (!isLiveVendorError(error)) {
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
  return isLiveVendorError(error) ? error.code : "unexpected";
}

function normalizeSpeech(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** One vendor connection. Its listener is attached before `connect()` so `started` is seen. */
interface VendorSlot {
  vendor: LiveVendorSession;
  chatToken: symbol;
  seededChatKeys: ReadonlySet<string>;
  expiresAt: number | null;
  unsubscribe: () => void;
  closedBeforeAdopted: boolean;
}

interface RecentChatEntry {
  text: string;
  deliveredTo: symbol | null;
}

interface TurnBuffer {
  text: string;
  startedAt: number;
}

export class LiveVoiceSession {
  private readonly options: LiveVoiceSessionOptions;
  private readonly logger: Logger;
  private readonly clock: GuardClock;
  private readonly createId: () => string;
  private readonly transcriptLog = new TranscriptLog();
  private readonly upsampler = new Pcm16Upsampler16To24();
  private readonly mapperState = createAgentEventMapperState();
  private readonly idleGuard: IdleGuard;
  private readonly capGuard: SessionCapGuard;
  private readonly backoff: ReconnectBackoff;
  private readonly errorBurst: ErrorBurstGuard;
  private readonly rateCap: ResponseRateCap;
  private readonly delegationGuard: DelegationRateGuard;
  private readonly gate: OutputSpeechGate;
  private readonly pacer: OutputPacer;
  private readonly detector: LocalSpeechDetector;
  private readonly bargeIn: BargeInController;
  private readonly timers = new Map<TimerName, GuardTimerHandle>();
  private readonly recentChat = new Map<string, RecentChatEntry>();

  private router: DelegationRouter;
  private bridge: LiveEventBridge | null = null;
  private lifecycle: Lifecycle = "created";
  private current: VendorSlot | null = null;
  private opening: Opening = "none";

  private pendingApproval: PendingApproval | null = null;
  private lastSentDelegationId: string | null = null;
  private delegationCreatedAt = Number.NEGATIVE_INFINITY;
  private lastUserDeltaAt = Number.NEGATIVE_INFINITY;
  private bargeSquelch = false;
  private abortSquelch = false;
  /** `gate.droppedMs` as of the last forwarded or squelched frame. */
  private gateDroppedMsSeen = 0;
  private abortSquelchStartedAt = 0;
  private lastMicAt = 0;
  private silenceFilledMs = 0;
  private warnedUnsupportedFormat = false;
  private warnedSilenceFillStopped = false;
  private rotationPending = false;
  private userBuffer: TurnBuffer | null = null;
  private assistantBuffer: TurnBuffer | null = null;

  constructor(options: LiveVoiceSessionOptions) {
    this.options = options;
    this.logger = options.logger;
    this.clock = options.clock ?? systemGuardClock;
    this.createId = options.createId ?? randomUUID;
    const now = (): number => this.clock.now();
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
    this.delegationGuard = new DelegationRateGuard({ now });
    this.gate = new OutputSpeechGate({ clock: this.clock });
    this.pacer = new OutputPacer({
      clock: this.clock,
      createGroupId: this.createId,
      sink: (chunk) => this.emitAudioChunk(chunk),
    });
    this.detector = new LocalSpeechDetector({
      onSpeechStarted: () => this.onUserSpeechStarted(),
      onSpeechStopped: () => this.onUserSpeechStopped(),
    });
    this.bargeIn = new BargeInController({
      clock: this.clock,
      hold: () => this.pacer.hold(),
      release: () => this.pacer.release(),
      dropAndSquelch: () => {
        this.bargeSquelch = true;
        this.pacer.dropBacklog();
        this.pacer.release();
      },
      endSquelch: () => {
        this.bargeSquelch = false;
        this.bridge?.flush();
      },
      isModelSpeaking: (withinMs) => this.isModelSpeaking(withinMs),
      isApprovalPending: () => this.pendingApproval !== null,
    });
    this.router = this.createRouter();
  }

  /** Utterances captured so far, oldest first, including a turn still being transcribed. */
  get transcript(): RealtimeUtterance[] {
    const pending: Array<RealtimeUtterance & { startedAt: number }> = [];
    if (this.userBuffer) {
      const text = normalizeSpeech(this.userBuffer.text);
      if (text.length > 0) {
        pending.push({
          role: "user",
          text,
          at: this.clock.now(),
          startedAt: this.userBuffer.startedAt,
        });
      }
    }
    if (this.assistantBuffer) {
      const text = normalizeSpeech(this.assistantBuffer.text);
      if (text.length > 0) {
        pending.push({
          role: "assistant",
          text,
          at: this.clock.now(),
          startedAt: this.assistantBuffer.startedAt,
        });
      }
    }
    pending.sort((a, b) => a.startedAt - b.startedAt);
    return [
      ...this.transcriptLog.utterances,
      ...pending.map(({ role, text, at }) => ({ role, text, at })),
    ];
  }

  /**
   * Opens the first vendor connection. Rejects (after releasing everything) when it cannot be
   * opened; the error is the vendor's `LiveVendorError` and the owner shows it. Later failures are
   * retried or reported through `onEnded`.
   */
  async start(): Promise<void> {
    if (this.lifecycle !== "created") {
      throw new Error("LiveVoiceSession was already started");
    }
    this.lifecycle = "connecting";
    this.bridge = this.createBridge();
    this.idleGuard.start();
    this.capGuard.start();
    try {
      const slot = await this.openSession("initial");
      if (slot === null) {
        return;
      }
      this.adoptSession(slot, "initial");
    } catch (error) {
      this.logger.warn({ kind: errorKind(error) }, "Live voice start failed");
      this.teardown();
      throw error;
    }
  }

  /** Only the owning session's confirmed, unsourced chat sends call this method. */
  addAcceptedChatContext(input: AcceptedChatContext): void {
    if (
      this.isStopped() ||
      this.lifecycle === "created" ||
      input.agentId !== this.options.agentId ||
      !input.messageId ||
      unwrapVoiceRequest(input.text).wasVoice
    ) {
      return;
    }
    const key = chatMessageKey(input.messageId);
    if (this.recentChat.has(key)) return;
    const text = formatChatContext(input, AGENT_CONTEXT_ITEM_MAX_CHARS);
    if (text === null) return;
    this.recentChat.set(key, { text, deliveredTo: null });
    if (this.recentChat.size > CHAT_CONTEXT_MAX_ITEMS) {
      const first = this.recentChat.keys().next();
      if (!first.done) this.recentChat.delete(first.value);
    }
    if (this.current !== null) this.flushChatContext(this.current);
  }

  private flushChatContext(slot: VendorSlot): void {
    for (const [key, entry] of this.recentChat) {
      if (this.current !== slot) return;
      if (entry.deliveredTo === slot.chatToken || slot.seededChatKeys.has(key)) continue;
      if (!this.safely("chat context note", () => slot.vendor.note(entry.text, null))) return;
      entry.deliveredTo = slot.chatToken;
    }
  }

  /** 16 kHz PCM16 mono from the app (`voice_audio_chunk`). Dropped while there is no live session. */
  handleAudioChunk(audioBase64: string, format: string): void {
    if (this.lifecycle !== "live" || this.current === null) {
      return;
    }
    const pcm = Buffer.from(audioBase64, "base64");
    if (pcm.length === 0) {
      return;
    }
    if (
      parsePcmRateFromFormat(format, MIC_INPUT_RATE_HZ) !== MIC_INPUT_RATE_HZ ||
      !format.toLowerCase().includes("pcm")
    ) {
      this.warnUnsupportedFormatOnce(format);
      return;
    }
    this.lastMicAt = this.clock.now();
    this.silenceFilledMs = 0;
    this.warnedSilenceFillStopped = false;
    if (!this.timers.has("mic")) {
      this.setTimer("mic", LIVE_MIC_STALL_MS, () => this.onMicWatchdog());
    }
    this.feedMic(pcm);
  }

  /**
   * The user pressed stop: silence the assistant and what it had queued to say. The agent keeps
   * working; only `cancel_agent_run` interrupts it.
   */
  handleAbort(): void {
    const slot = this.current;
    if (this.lifecycle !== "live" || slot === null) {
      return;
    }
    this.idleGuard.touch();
    this.pacer.dropBacklog();
    if (this.gate.msSinceLastLoud() < LIVE_ABORT_QUIET_MS) {
      this.abortSquelch = true;
      this.abortSquelchStartedAt = this.clock.now();
      this.setTimer("abortSquelch", LIVE_ABORT_POLL_MS, () => this.pollAbortSquelch());
    }
    this.bridge?.dropPendingSpeech();
    // The one guide sent while the model speaks: the local drop above does the real work.
    this.safely("stop guide", () => slot.vendor.guide(LIVE_STOP_GUIDE_TEXT));
  }

  /** The client played audio chunk `id` (`audio_played`). */
  handleAudioPlayed(id: string): void {
    const expectedEndAt = this.pacer.expectedEndAt(id);
    if (this.options.config.audioDebug && expectedEndAt !== null) {
      // Positive: the app finished later than real-time playback would have; it grows by every
      // gap the app leaves between chunks.
      this.logger.info({ id, lagMs: this.clock.now() - expectedEndAt }, "Live voice audio played");
    }
    if (!this.pacer.onAck(id)) {
      this.logger.debug("Ignored audio_played for an untracked chunk");
      return;
    }
    if (!this.isModelSpeaking(LIVE_BRIDGE_MODEL_QUIET_MS)) {
      this.bridge?.flush();
    }
  }

  /** The owner ended voice mode. Releases everything; `onEnded` is not called. */
  stop(reason: string): void {
    if (this.lifecycle === "stopped") {
      return;
    }
    this.logger.info({ reason }, "Live voice stopped");
    this.teardown();
  }

  /** Idempotent. Closes the vendor session and leaves no timers or subscriptions behind. */
  cleanup(): void {
    this.teardown();
  }

  // ---------------------------------------------------------------- wiring

  private createBridge(): LiveEventBridge {
    return new LiveEventBridge({
      clock: this.clock,
      sink: {
        say: ({ text, delegationId }) => this.requireVendor().say(text, delegationId),
        guide: (text) => this.requireVendor().guide(text),
        note: ({ text, delegationId }) => this.requireVendor().note(text, delegationId),
      },
      gate: {
        isModelSpeaking: () =>
          this.lifecycle !== "live" || this.isModelSpeaking(LIVE_BRIDGE_MODEL_QUIET_MS),
        isUserSpeaking: () => this.isUserSpeaking(),
        ackPending: () => this.clock.now() - this.delegationCreatedAt < LIVE_ACK_PENDING_MS,
        tryAcquireSpoken: () => this.rateCap.tryAcquire(),
        delegationIdFor: (runKey) =>
          (runKey === undefined ? null : this.router.delegationForRun(runKey)) ??
          this.router.lastDelegationId(),
      },
      onPermissionAnnounced: ({ requestId, summary }) => this.setApproval({ requestId, summary }),
      subscribe: (listener) =>
        this.options.subscribeAgentEvents((event) => {
          this.idleGuard.touch();
          const mapped = mapAgentStreamEventToBridgeEvents(event, {
            agentId: this.options.agentId,
            state: this.mapperState,
            now: () => this.clock.now(),
          });
          for (const bridgeEvent of mapped) {
            this.prepareBridgeEvent(bridgeEvent);
            listener(bridgeEvent);
          }
          this.bridge?.flush();
        }),
    });
  }

  private prepareBridgeEvent(event: RealtimeBridgeEvent): void {
    if (event.type === "permission_resolved") {
      if (this.pendingApproval?.requestId === event.requestId) {
        this.setApproval(null);
      }
      return;
    }
    if (
      (event.type === "turn_finished" || event.type === "run_error") &&
      this.lastSentDelegationId !== null
    ) {
      this.router.bindRun(event.eventId, this.lastSentDelegationId);
    }
  }

  private createRouter(): DelegationRouter {
    return new DelegationRouter({
      clock: this.clock,
      sendToAgent: (input) => this.sendToAgent(input),
      decidePermission: (input) => this.decidePermission(input),
      say: ({ text, delegationId }) => this.routerSay(text, delegationId),
      note: ({ text, delegationId }) =>
        this.safely("router note", () => this.requireVendor().note(text, delegationId)),
    });
  }

  private setApproval(approval: PendingApproval | null): void {
    this.pendingApproval = approval;
    this.router.setPendingApproval(approval);
  }

  private sendToAgent(input: { text: string; delegationId: string | null }): void {
    this.idleGuard.touch();
    if (input.delegationId !== null) {
      this.lastSentDelegationId = input.delegationId;
    }
    void this.deliverToAgent(input.text);
  }

  private async deliverToAgent(text: string): Promise<void> {
    try {
      await this.options.host.sendVoiceRequest(this.options.agentId, wrapVoiceRequest(text), {
        clientMessageId: this.createId(),
      });
    } catch (error) {
      this.logger.warn({ kind: errorKind(error) }, "Live voice request was not delivered");
      this.safely("delivery failure note", () =>
        this.requireVendor().note("I couldn't confirm that the last request was sent.", null),
      );
    }
  }

  private decidePermission(input: { requestId: string; allow: boolean }): void {
    this.idleGuard.touch();
    this.pendingApproval = null;
    void this.answerPermission(input);
  }

  private async answerPermission(input: { requestId: string; allow: boolean }): Promise<void> {
    try {
      await this.options.host.respondToPermission(
        this.options.agentId,
        input.requestId,
        input.allow,
      );
    } catch (error) {
      this.logger.warn({ kind: errorKind(error) }, "Live voice permission answer failed");
      this.bridge?.pushSpokenInfo("I couldn't confirm your answer.");
      return;
    }
    this.bridge?.pushPermissionDecision(input);
    this.setApproval(null);
  }

  private routerSay(text: string, delegationId: string | null): void {
    if (delegationId === null) {
      this.bridge?.pushSpokenInfo(text);
      return;
    }
    this.safely("router say", () => this.requireVendor().say(text, delegationId));
  }

  private requireVendor(): LiveVendorSession {
    if (this.lifecycle !== "live" || this.current === null) {
      throw new LiveVendorError("not_connected", "No live voice session");
    }
    return this.current.vendor;
  }

  // ---------------------------------------------------------------- sessions

  private isStopped(): boolean {
    return this.lifecycle === "stopped";
  }

  /**
   * Connects a fresh vendor session seeded with the agent's state and, after the first session,
   * the transcript tail. Returns null when the engine was stopped meanwhile. The caller adopts the
   * returned slot.
   */
  private async openSession(kind: SessionKind): Promise<VendorSlot | null> {
    const context = await this.options.contextSource.getContext();
    if (this.isStopped()) {
      return null;
    }
    if (kind !== "initial") {
      this.flushTurnBuffers();
    }
    const seed = buildLiveStartInput({
      context,
      transcriptTail: this.transcriptLog.utterances,
      recentChat: this.recentChat,
    });
    const { config } = this.options;
    const vendor = this.options.createVendorSession();
    const slot: VendorSlot = {
      vendor,
      chatToken: Symbol(),
      seededChatKeys: seed.seededChatKeys,
      expiresAt: null,
      unsubscribe: () => undefined,
      closedBeforeAdopted: false,
    };
    slot.unsubscribe = vendor.onEvent((event) => this.handleVendorEvent(event, slot));
    try {
      await vendor.connect({
        model: config.model,
        voice: config.voice,
        instructions: buildLiveInstructions({
          agentTitle: context.title,
          cwd: context.cwd,
          provider: context.provider,
          model: context.model,
        }),
        initialInput: seed.input,
        audioFormat: { encoding: "pcm16", sampleRateHz: LIVE_AUDIO_SAMPLE_RATE_HZ },
        delegation: { type: "client" },
      });
      if (this.isStopped()) {
        this.discardSlot(slot);
        return null;
      }
      if (slot.closedBeforeAdopted) {
        throw new LiveVendorError("closed_during_connect", "Live session closed while starting");
      }
    } catch (error) {
      this.discardSlot(slot);
      throw error;
    }
    return slot;
  }

  private discardSlot(slot: VendorSlot): void {
    slot.unsubscribe();
    this.closeVendor(slot.vendor);
  }

  private adoptSession(slot: VendorSlot, kind: SessionKind): void {
    const previous = this.current;
    if (previous !== null) {
      previous.unsubscribe();
      this.closeVendor(previous.vendor);
    }
    this.current = slot;
    this.lifecycle = "live";
    this.clearTimer("reconnect");
    this.resetConversationState();
    this.router.dispose();
    this.router = this.createRouter();
    this.router.setPendingApproval(this.pendingApproval);
    this.lastSentDelegationId = null;
    this.delegationCreatedAt = Number.NEGATIVE_INFINITY;
    this.errorBurst.reset();
    this.backoff.markConnected();
    this.lastMicAt = this.clock.now();
    this.silenceFilledMs = 0;
    this.warnedSilenceFillStopped = false;
    this.setTimer("mic", LIVE_MIC_STALL_MS, () => this.onMicWatchdog());
    this.armRotation(slot.expiresAt);
    this.flushChatContext(slot);
    if (kind !== "initial") {
      this.bridge?.resetForNewSession();
    }
    this.bridge?.flush();
    this.logger.info({ kind }, "Live voice session live");
  }

  /** Everything that belongs to one vendor session's audio and speech; never the transcript. */
  private resetConversationState(): void {
    this.flushTurnBuffers();
    this.clearTimer("abortSquelch");
    this.bargeSquelch = false;
    this.abortSquelch = false;
    this.gate.reset();
    this.gateDroppedMsSeen = 0;
    this.pacer.dropBacklog();
    this.pacer.release();
    this.upsampler.reset();
    this.resetUserSpeech();
    this.lastUserDeltaAt = Number.NEGATIVE_INFINITY;
    this.clearTimer("rotation");
    this.clearTimer("rotationForce");
    this.clearTimer("rotationPoll");
    this.clearTimer("rotationRetry");
    this.rotationPending = false;
  }

  /** `detector.reset()` does not report a stop, so the overlay and barge-in are told here. */
  private resetUserSpeech(): void {
    const wasSpeaking = this.detector.isSpeaking;
    this.detector.reset();
    if (wasSpeaking) {
      this.onUserSpeechStopped();
    }
  }

  private closeVendor(vendor: LiveVendorSession): void {
    try {
      void vendor.close().then(
        (seconds) => this.logFinalUsage(seconds),
        (error: unknown) => this.logger.debug({ kind: errorKind(error) }, "Live close failed"),
      );
    } catch (error) {
      this.logger.debug({ kind: errorKind(error) }, "Live close failed");
    }
  }

  private logFinalUsage(seconds: number | null): void {
    if (seconds === null) {
      this.logger.info({ usageUnconfirmed: true }, "Live voice usage unconfirmed");
      return;
    }
    this.logger.info({ usageSeconds: seconds }, "Live voice session usage");
  }

  // ---------------------------------------------------------------- vendor events

  private handleVendorEvent(event: LiveVendorEvent, slot: VendorSlot): void {
    if (event.type === "started") {
      slot.expiresAt = event.expiresAt;
    }
    if (slot !== this.current || this.lifecycle === "stopped") {
      if (event.type === "closed") {
        slot.closedBeforeAdopted = true;
      }
      return;
    }
    switch (event.type) {
      case "started":
      case "ack":
        return;
      case "audio":
        this.onModelAudio(event.pcm24k);
        return;
      case "userTranscript":
        this.onUserTranscript(event);
        return;
      case "assistantTranscript":
        this.onAssistantTranscript(event);
        return;
      case "delegationRequested":
        this.onDelegationRequested(event);
        return;
      case "usage":
        this.logger.debug(
          { seconds: event.seconds, contextRatio: event.contextRatio },
          "Live voice usage",
        );
        return;
      case "error":
        this.onVendorError(event);
        return;
      case "closed":
        this.onVendorClosed(event);
        return;
    }
  }

  private onModelAudio(pcm24k: Buffer): void {
    const wasSpeaking = this.gate.isSpeaking;
    const squelched = this.isSquelching();
    // One gate frame at a time, so dropped silence is put back in front of the frame it preceded.
    for (let offset = 0; offset < pcm24k.length; offset += OUTPUT_GATE_FRAME_BYTES) {
      const frames = this.gate.process(pcm24k.subarray(offset, offset + OUTPUT_GATE_FRAME_BYTES));
      if (frames.length === 0 && !squelched) {
        continue;
      }
      const droppedMs = this.gate.droppedMs - this.gateDroppedMsSeen;
      this.gateDroppedMsSeen = this.gate.droppedMs;
      if (squelched) {
        continue;
      }
      this.pacer.pushSilence(droppedMs);
      for (const frame of frames) {
        this.pacer.push(frame);
      }
    }
    const speaking = this.gate.isSpeaking;
    if (speaking) {
      this.idleGuard.touch();
    }
    if (!wasSpeaking && speaking && !squelched) {
      this.bridge?.onModelSpeechStarted();
    } else if (wasSpeaking && !speaking) {
      this.bridge?.flush();
    }
  }

  private onUserTranscript(event: { delta: string; startMs: number; endMs: number }): void {
    this.idleGuard.touch();
    this.lastUserDeltaAt = this.clock.now();
    this.router.onUserTranscript({
      delta: event.delta,
      startMs: event.startMs,
      endMs: event.endMs,
    });
    this.bargeIn.onUserTranscriptDelta(event.delta);
    this.bufferUserText(event.delta);
  }

  private onAssistantTranscript(event: { delta: string; startMs: number; endMs: number }): void {
    this.router.onAssistantTranscript({
      delta: event.delta,
      startMs: event.startMs,
      endMs: event.endMs,
    });
    this.bufferAssistantText(event.delta);
  }

  private onDelegationRequested(event: { id: string; offsetMs: number }): void {
    this.idleGuard.touch();
    this.delegationCreatedAt = this.clock.now();
    if (this.delegationGuard.record()) {
      this.logger.warn("Live delegation rate limit hit");
      this.terminate("delegation_rate");
      return;
    }
    this.router.onDelegationRequested({ id: event.id, offsetMs: event.offsetMs });
  }

  private onVendorError(event: Extract<LiveVendorEvent, { type: "error" }>): void {
    this.logger.warn(
      {
        code: event.code,
        recoverable: event.recoverable,
        clientEventType: event.clientEventType,
      },
      "Live vendor error",
    );
    if (!event.recoverable) {
      return;
    }
    if (this.errorBurst.record()) {
      this.terminate("error_burst");
    }
  }

  private onVendorClosed(event: LiveClosedEvent): void {
    if (event.byClient) {
      return;
    }
    if (event.usageSeconds === null) {
      this.logger.warn(
        { reason: event.reason, usageUnconfirmed: true },
        "Live voice usage unconfirmed",
      );
    } else {
      this.logger.info(
        { reason: event.reason, usageSeconds: event.usageSeconds },
        "Live voice session closed by the vendor",
      );
    }
    const slot = this.current;
    slot?.unsubscribe();
    this.current = null;
    this.resetConversationState();
    if (event.reason === "content") {
      this.terminate("content_blocked");
      return;
    }
    this.lifecycle = "reconnecting";
    if (event.reason === "expired") {
      void this.reconnect();
      return;
    }
    this.scheduleReconnect();
  }

  // ---------------------------------------------------------------- reconnect and rotation

  private scheduleReconnect(retryAfterMs?: number): void {
    const decision = this.backoff.nextDelayOrExhausted(
      retryAfterMs === undefined ? {} : { retryAfterMs },
    );
    if (decision.kind === "exhausted") {
      this.terminate("reconnect_failed");
      return;
    }
    this.logger.info({ attempt: decision.attempt, delayMs: decision.delayMs }, "Live reconnect");
    this.setTimer("reconnect", decision.delayMs, () => void this.reconnect());
  }

  private async reconnect(): Promise<void> {
    if (this.lifecycle !== "reconnecting" || this.opening !== "none") {
      return;
    }
    this.opening = "reconnect";
    try {
      const slot = await this.openSession("reconnect");
      if (slot !== null) {
        this.adoptSession(slot, "reconnect");
      }
    } catch (error) {
      this.opening = "none";
      this.onSessionOpenFailed(error);
      return;
    }
    this.opening = "none";
  }

  private onSessionOpenFailed(error: unknown): void {
    this.logger.warn({ kind: errorKind(error) }, "Live session could not be opened");
    if (this.isStopped()) {
      return;
    }
    const terminalCode = terminalCodeFor(error);
    if (terminalCode !== null) {
      this.terminate(terminalCode);
      return;
    }
    const retryAfterMs = (isLiveVendorError(error) ? error.retryAfterMs : null) ?? undefined;
    if (this.lifecycle === "reconnecting") {
      this.scheduleReconnect(retryAfterMs);
      return;
    }
    this.scheduleRotationRetry(retryAfterMs);
  }

  private armRotation(expiresAt: number | null): void {
    const delayMs =
      expiresAt === null
        ? LIVE_ROTATION_FALLBACK_MS
        : Math.max(0, expiresAt - this.clock.now() - LIVE_ROTATION_MARGIN_MS);
    this.setTimer("rotation", delayMs, () => {
      this.rotationPending = true;
      this.setTimer("rotationForce", LIVE_ROTATION_QUIET_WAIT_MS, () => this.rotateNow());
      this.pollRotation();
    });
  }

  private pollRotation(): void {
    if (!this.rotationPending) {
      return;
    }
    if (this.isQuietForRotation()) {
      this.rotateNow();
      return;
    }
    this.setTimer("rotationPoll", LIVE_ROTATION_POLL_MS, () => this.pollRotation());
  }

  private isQuietForRotation(): boolean {
    return (
      this.lifecycle === "live" &&
      !this.isModelSpeaking(LIVE_BRIDGE_MODEL_QUIET_MS) &&
      !this.isUserSpeaking() &&
      this.clock.now() - this.delegationCreatedAt >= LIVE_ACK_PENDING_MS &&
      !this.router.hasOpenDelegation
    );
  }

  private scheduleRotationRetry(retryAfterMs?: number): void {
    const decision = this.backoff.nextDelayOrExhausted(
      retryAfterMs === undefined ? {} : { retryAfterMs },
    );
    if (decision.kind === "exhausted") {
      this.terminate("reconnect_failed");
      return;
    }
    this.setTimer("rotationRetry", decision.delayMs, () => this.rotateNow());
  }

  private rotateNow(): void {
    this.clearTimer("rotationForce");
    this.clearTimer("rotationPoll");
    this.rotationPending = false;
    if (this.opening !== "none" || this.lifecycle !== "live") {
      return;
    }
    this.opening = "rotate";
    void this.rotate();
  }

  /** The new session is connected and seeded before the old one is closed; a failure keeps the old. */
  private async rotate(): Promise<void> {
    try {
      const slot = await this.openSession("rotate");
      if (slot !== null) {
        this.adoptSession(slot, "rotate");
      }
    } catch (error) {
      this.opening = "none";
      this.onSessionOpenFailed(error);
      return;
    }
    this.opening = "none";
  }

  // ---------------------------------------------------------------- audio in

  private feedMic(pcm16k: Buffer): void {
    this.detector.push(pcm16k);
    const upsampled = this.upsampler.push(pcm16k);
    if (upsampled.length > 0) {
      this.current?.vendor.sendAudio(upsampled);
    }
  }

  private onMicWatchdog(): void {
    if (this.lifecycle !== "live" || this.current === null) {
      return;
    }
    const sinceMicMs = this.clock.now() - this.lastMicAt;
    if (sinceMicMs < LIVE_MIC_STALL_MS) {
      this.setTimer("mic", LIVE_MIC_STALL_MS - sinceMicMs, () => this.onMicWatchdog());
      return;
    }
    if (this.silenceFilledMs >= LIVE_SILENCE_FILL_MAX_MS) {
      if (!this.warnedSilenceFillStopped) {
        this.warnedSilenceFillStopped = true;
        this.logger.warn("Live voice mic silent for too long; stopped sending silence");
      }
      return;
    }
    this.feedMic(Buffer.alloc(SILENCE_FRAME_BYTES));
    this.silenceFilledMs += LIVE_SILENCE_FRAME_MS;
    this.setTimer("mic", LIVE_SILENCE_FRAME_MS, () => this.onMicWatchdog());
  }

  private warnUnsupportedFormatOnce(format: string): void {
    if (this.warnedUnsupportedFormat) {
      return;
    }
    this.warnedUnsupportedFormat = true;
    this.logger.warn({ format }, "Dropping mic audio in an unsupported format");
  }

  // ---------------------------------------------------------------- speech state

  private onUserSpeechStarted(): void {
    this.idleGuard.touch();
    this.emitVoiceInputState(true);
    this.bargeIn.onUserSpeechStarted();
  }

  private onUserSpeechStopped(): void {
    this.emitVoiceInputState(false);
    this.bargeIn.onUserSpeechStopped();
    this.bridge?.flush();
  }

  private isUserSpeaking(): boolean {
    return (
      this.detector.isSpeaking ||
      this.clock.now() - this.lastUserDeltaAt < LIVE_USER_DELTA_SPEAKING_MS
    );
  }

  private isModelSpeaking(withinMs: number): boolean {
    return (
      this.gate.msSinceLastLoud() < withinMs ||
      this.pacer.pendingMs > 0 ||
      this.pacer.unackedChunks > 0
    );
  }

  private isSquelching(): boolean {
    return this.bargeSquelch || this.abortSquelch;
  }

  private pollAbortSquelch(): void {
    const elapsedMs = this.clock.now() - this.abortSquelchStartedAt;
    if (
      this.gate.msSinceLastLoud() >= LIVE_ABORT_QUIET_MS ||
      elapsedMs >= LIVE_ABORT_SQUELCH_CEILING_MS
    ) {
      this.abortSquelch = false;
      this.bridge?.flush();
      return;
    }
    this.setTimer("abortSquelch", LIVE_ABORT_POLL_MS, () => this.pollAbortSquelch());
  }

  // ---------------------------------------------------------------- transcript and overlay

  private bufferUserText(delta: string): void {
    if (this.userBuffer === null) {
      if (delta.trim().length === 0) {
        return;
      }
      this.flushAssistantTurn();
      this.userBuffer = { text: "", startedAt: this.clock.now() };
    }
    this.userBuffer.text += delta;
    this.setTimer("userTurn", LIVE_USER_TURN_QUIET_MS, () => this.flushUserTurn());
  }

  private bufferAssistantText(delta: string): void {
    if (this.assistantBuffer === null) {
      if (delta.trim().length === 0) {
        return;
      }
      this.assistantBuffer = { text: "", startedAt: this.clock.now() };
    }
    this.assistantBuffer.text += delta;
    this.setTimer("assistantBurst", LIVE_ASSISTANT_BURST_GAP_MS, () => this.flushAssistantTurn());
  }

  private flushUserTurn(): void {
    this.clearTimer("userTurn");
    const buffer = this.userBuffer;
    this.userBuffer = null;
    const text = normalizeSpeech(buffer?.text ?? "");
    if (text.length === 0) {
      return;
    }
    this.transcriptLog.completeUser(this.createId(), text, this.clock.now());
    this.emitActivityLog("transcript", text);
  }

  private flushAssistantTurn(): void {
    this.clearTimer("assistantBurst");
    const buffer = this.assistantBuffer;
    this.assistantBuffer = null;
    const text = normalizeSpeech(buffer?.text ?? "");
    if (text.length === 0) {
      return;
    }
    this.transcriptLog.addAssistant(this.createId(), text, this.clock.now());
    this.emitActivityLog("assistant", text);
  }

  /** Writes both open turns in the order they started. */
  private flushTurnBuffers(): void {
    const userFirst =
      (this.userBuffer?.startedAt ?? Number.POSITIVE_INFINITY) <=
      (this.assistantBuffer?.startedAt ?? Number.POSITIVE_INFINITY);
    if (userFirst) {
      this.flushUserTurn();
      this.flushAssistantTurn();
    } else {
      this.flushAssistantTurn();
      this.flushUserTurn();
    }
  }

  private emitAudioChunk(chunk: PacedAudioChunk): void {
    if (this.options.config.audioDebug) {
      this.logger.info(
        {
          id: chunk.id,
          chunkMs: chunk.pcm.length / OUTPUT_BYTES_PER_MS,
          leadMs: chunk.leadMs,
          isLast: chunk.isLast,
          pendingMs: this.pacer.pendingMs,
        },
        "Live voice audio chunk",
      );
    }
    this.options.emit({
      type: "audio_output",
      payload: {
        audio: chunk.pcm.toString("base64"),
        format: "pcm",
        id: chunk.id,
        groupId: chunk.groupId,
        chunkIndex: chunk.chunkIndex,
        isLastChunk: chunk.isLast,
        isVoiceMode: true,
      },
    });
  }

  private emitVoiceInputState(isSpeaking: boolean): void {
    this.options.emit({ type: "voice_input_state", payload: { isSpeaking } });
  }

  private emitActivityLog(type: "transcript" | "assistant", content: string): void {
    this.options.emit({
      type: "activity_log",
      payload: { id: this.createId(), timestamp: new Date(this.clock.now()), type, content },
    });
  }

  // ---------------------------------------------------------------- lifecycle

  /** Vendor calls fail with `not_connected` when the socket died; the close event drives recovery. */
  private safely(action: string, run: () => void): boolean {
    try {
      run();
      return true;
    } catch (error) {
      this.logger.warn({ action, kind: errorKind(error) }, "Live vendor call failed");
      return false;
    }
  }

  private setTimer(name: TimerName, delayMs: number, callback: () => void): void {
    this.clearTimer(name);
    const handle = this.clock.setTimeout(() => {
      if (this.timers.get(name) === handle) {
        this.timers.delete(name);
      }
      callback();
    }, delayMs);
    this.timers.set(name, handle);
  }

  private clearTimer(name: TimerName): void {
    const handle = this.timers.get(name);
    if (handle !== undefined) {
      this.clock.clearTimeout(handle);
      this.timers.delete(name);
    }
  }

  private terminate(code: LiveVoiceEndCode): void {
    if (this.isStopped()) {
      return;
    }
    this.logger.info({ code }, "Live voice ended");
    this.teardown();
    this.options.onEnded(endReason(code));
  }

  private teardown(): void {
    if (this.isStopped()) {
      return;
    }
    this.flushTurnBuffers();
    this.lifecycle = "stopped";
    for (const name of this.timers.keys()) {
      this.clearTimer(name);
    }
    this.idleGuard.stop();
    this.capGuard.stop();
    this.recentChat.clear();
    this.bridge?.dispose();
    this.bridge = null;
    this.router.dispose();
    this.bargeIn.dispose();
    this.pacer.dispose();
    const slot = this.current;
    this.current = null;
    if (slot !== null) {
      slot.unsubscribe();
      this.closeVendor(slot.vendor);
    }
  }
}
