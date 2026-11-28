/**
 * Vendor seam for full-duplex live voice engines (GPT-Live today, Gemini Live later). The engine
 * only sees PCM16 mono 24 kHz buffers and the normalized events below. The vendor decides when to
 * listen and speak; there is no response lifecycle. Everything vendor-specific (event names,
 * limits, acknowledgement and paraphrase semantics) lives behind this interface.
 */

export const LIVE_AUDIO_SAMPLE_RATE_HZ = 24000;

export interface LiveAudioFormat {
  encoding: "pcm16";
  sampleRateHz: typeof LIVE_AUDIO_SAMPLE_RATE_HZ;
}

export type LiveInitialItem =
  | { role: "developer"; text: string }
  | { role: "user"; text: string }
  | { role: "assistant"; text: string };

export interface LiveDelegationMode {
  /** The application runs the backend work; the vendor only reports that it was requested. */
  type: "client";
  /** 0..800. How long the vendor waits before speaking an automatic acknowledgement. */
  acknowledgementDelayMs?: number;
}

export interface LiveVendorConnectConfig {
  model: string;
  instructions: string;
  voice: string;
  /** Initial history, oldest first. Callers keep it within the vendor limits. */
  initialInput: readonly LiveInitialItem[];
  audioFormat: LiveAudioFormat;
  delegation: LiveDelegationMode;
}

export interface LiveStartedEvent {
  type: "started";
  sessionId: string;
  /** Epoch milliseconds when the vendor will end the session, null when not reported. */
  expiresAt: number | null;
}

export interface LiveAudioEvent {
  type: "audio";
  pcm24k: Buffer;
}

export interface LiveTranscriptEvent {
  type: "userTranscript" | "assistantTranscript";
  delta: string;
  /** Milliseconds on the vendor session timeline. */
  startMs: number;
  endMs: number;
}

export interface LiveDelegationRequestedEvent {
  type: "delegationRequested";
  id: string;
  /** Session-timeline position where the vendor delegated. The task text is NOT included. */
  offsetMs: number;
}

export interface LiveUsageEvent {
  type: "usage";
  /** Cumulative billable seconds. */
  seconds: number;
  contextRatio: number | null;
}

export type LiveAckKind = "say" | "note" | "guide";

export interface LiveAckEvent {
  type: "ack";
  kind: LiveAckKind;
  startMs: number;
  endMs: number;
}

export interface LiveErrorEvent {
  type: "error";
  /** Recoverable errors leave the session open; fatal errors are followed by `closed`. */
  recoverable: boolean;
  code: string;
  message: string;
  /** Kind of client event this error answers, when the vendor correlated it. */
  clientEventType: string | null;
}

export type LiveCloseReason =
  | "close_requested"
  | "expired"
  | "content"
  | "remote_hangup"
  | "connection_lost"
  | "unknown";

export interface LiveClosedEvent {
  type: "closed";
  reason: LiveCloseReason;
  /** Final billable seconds; null when the vendor never confirmed them. */
  usageSeconds: number | null;
  /** True when `close()` was called locally. */
  byClient: boolean;
}

export type LiveVendorEvent =
  | LiveStartedEvent
  | LiveAudioEvent
  | LiveTranscriptEvent
  | LiveDelegationRequestedEvent
  | LiveUsageEvent
  | LiveAckEvent
  | LiveErrorEvent
  | LiveClosedEvent;

export type LiveVendorEventType = LiveVendorEvent["type"];

export type LiveVendorEventListener = (event: LiveVendorEvent) => void;

export interface LiveVendorSession {
  /**
   * Opens the connection and starts the session. Resolves once the vendor reported the session
   * started. Rejects with `LiveVendorError`.
   */
  connect(config: LiveVendorConnectConfig): Promise<void>;
  /** Lossy by design: audio is dropped when the session is not open. Accepts any chunk length. */
  sendAudio(pcm24k: Buffer): void;
  /**
   * Context the model should say aloud in its own words (paraphrased, not verbatim). Text beyond
   * the vendor limit is truncated. `delegationId` null is general session context.
   * Throws `LiveVendorError("not_connected")` when the session is not open.
   */
  say(text: string, delegationId: string | null): void;
  /** Silent context the model may use in later answers. Same limits as `say`. */
  note(text: string, delegationId: string | null): void;
  /** Instructions for the live conversation; may interrupt current speech. Same limits as `say`. */
  guide(text: string): void;
  /**
   * Graceful close. Resolves with the final usage seconds once the vendor confirmed them, or null
   * when the vendor did not answer within the timeout or the connection dropped first. Emits
   * `closed` once. Idempotent.
   */
  close(): Promise<number | null>;
  /** Returns an unsubscribe function. Listeners are called synchronously in registration order. */
  onEvent(listener: LiveVendorEventListener): () => void;
}

export type LiveVendorErrorCode =
  | "connect_failed"
  | "auth_failed"
  | "rate_limited"
  | "quota_exhausted"
  | "connect_timeout"
  | "session_config_rejected"
  | "closed_during_connect"
  | "not_connected"
  | "already_connected";

export interface LiveVendorErrorOptions {
  httpStatus?: number;
  /** Server-requested wait before the next attempt (Retry-After). */
  retryAfterMs?: number;
  cause?: unknown;
}

export class LiveVendorError extends Error {
  readonly code: LiveVendorErrorCode;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;

  constructor(code: LiveVendorErrorCode, message: string, options: LiveVendorErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "LiveVendorError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function isLiveVendorError(error: unknown): error is LiveVendorError {
  return error instanceof LiveVendorError;
}
