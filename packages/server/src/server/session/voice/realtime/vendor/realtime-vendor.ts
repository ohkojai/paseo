/**
 * Vendor seam for realtime speech-to-speech engines. Everything vendor-specific (event names,
 * session schemas, wire encoding) lives behind this interface; the engine only sees PCM16 mono
 * 24 kHz buffers and the normalized events below.
 */

export const REALTIME_AUDIO_SAMPLE_RATE_HZ = 24000;

export interface RealtimeToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the tool arguments. */
  parameters: Readonly<Record<string, unknown>>;
}

export type RealtimeVadConfig =
  | {
      mode: "server_vad";
      /** 0..1 activation threshold. */
      threshold?: number;
      prefixPaddingMs?: number;
      silenceDurationMs?: number;
    }
  | {
      mode: "semantic_vad";
      eagerness?: "low" | "medium" | "high" | "auto";
    };

export interface RealtimeAudioFormat {
  encoding: "pcm16";
  sampleRateHz: typeof REALTIME_AUDIO_SAMPLE_RATE_HZ;
}

export interface RealtimeVendorConnectConfig {
  model: string;
  instructions: string;
  tools: readonly RealtimeToolDefinition[];
  voice: string;
  vad: RealtimeVadConfig;
  audioFormat: RealtimeAudioFormat;
  /** Vendor model used for user-speech transcripts. Vendor default when omitted. */
  inputTranscriptionModel?: string;
}

export type RealtimeConversationItem =
  | { type: "message"; role: "system" | "user" | "assistant"; text: string }
  | { type: "function_call_output"; callId: string; output: string };

export interface RealtimeResponseOptions {
  /** Extra instructions for this response only. */
  instructions?: string;
}

export type RealtimeResponseStatus = "completed" | "cancelled" | "failed" | "incomplete";

export interface RealtimeSpeechStartedEvent {
  type: "speechStarted";
  itemId: string | null;
}

export interface RealtimeSpeechStoppedEvent {
  type: "speechStopped";
  itemId: string | null;
}

export interface RealtimeInputTranscriptEvent {
  type: "inputTranscript";
  itemId: string;
  text: string;
}

export interface RealtimeAudioEvent {
  type: "audio";
  itemId: string;
  responseId: string;
  pcm24k: Buffer;
}

export interface RealtimeOutputTranscriptEvent {
  type: "outputTranscript";
  itemId: string;
  text: string;
}

export interface RealtimeResponseCreatedEvent {
  type: "responseCreated";
  responseId: string;
}

export interface RealtimeResponseDoneEvent {
  type: "responseDone";
  responseId: string;
  status: RealtimeResponseStatus;
}

export interface RealtimeToolCallEvent {
  type: "toolCall";
  callId: string;
  name: string;
  /** Parsed arguments; null when the vendor sent something that is not a JSON object. */
  args: Readonly<Record<string, unknown>> | null;
  rawArgs: string;
}

export interface RealtimeErrorEvent {
  type: "error";
  /** Recoverable errors leave the session open; fatal errors are followed by `closed`. */
  recoverable: boolean;
  code: string;
  message: string;
  /** Kind of client event this error answers, when the vendor correlated it. */
  clientEventType: string | null;
}

export interface RealtimeClosedEvent {
  type: "closed";
  code: number;
  reason: string;
  /** True when `close()` was called locally. */
  byClient: boolean;
}

export type RealtimeVendorEvent =
  | RealtimeSpeechStartedEvent
  | RealtimeSpeechStoppedEvent
  | RealtimeInputTranscriptEvent
  | RealtimeAudioEvent
  | RealtimeOutputTranscriptEvent
  | RealtimeResponseCreatedEvent
  | RealtimeResponseDoneEvent
  | RealtimeToolCallEvent
  | RealtimeErrorEvent
  | RealtimeClosedEvent;

export type RealtimeVendorEventType = RealtimeVendorEvent["type"];

export type RealtimeVendorEventListener = (event: RealtimeVendorEvent) => void;

export interface RealtimeVendorSession {
  /**
   * Opens the connection and applies the session configuration. Resolves once the vendor accepted
   * the configuration. Rejects with `RealtimeVendorError`.
   */
  connect(config: RealtimeVendorConnectConfig): Promise<void>;
  /** Lossy by design: audio is dropped when the session is not open. */
  sendAudio(pcm24k: Buffer): void;
  /** Throws `RealtimeVendorError("not_connected")` when the session is not open. */
  createItem(item: RealtimeConversationItem): void;
  createResponse(options?: RealtimeResponseOptions): void;
  /** Cancels the active response. Call only while a response is active; the vendor reports a recoverable error otherwise. */
  cancelResponse(): void;
  /** Tells the vendor how much of an assistant audio item the user actually heard. */
  truncate(itemId: string, audioEndMs: number): void;
  /** Idempotent. Emits `closed` once. */
  close(): void;
  /** Returns an unsubscribe function. Listeners are called synchronously in registration order. */
  onEvent(listener: RealtimeVendorEventListener): () => void;
}

export type RealtimeVendorErrorCode =
  | "connect_failed"
  | "auth_failed"
  | "rate_limited"
  | "quota_exhausted"
  | "connect_timeout"
  | "session_config_rejected"
  | "closed_during_connect"
  | "not_connected"
  | "already_connected";

export interface RealtimeVendorErrorOptions {
  httpStatus?: number;
  /** Server-requested wait before the next attempt (Retry-After). */
  retryAfterMs?: number;
  cause?: unknown;
}

export class RealtimeVendorError extends Error {
  readonly code: RealtimeVendorErrorCode;
  readonly httpStatus: number | null;
  readonly retryAfterMs: number | null;

  constructor(
    code: RealtimeVendorErrorCode,
    message: string,
    options: RealtimeVendorErrorOptions = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "RealtimeVendorError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? null;
    this.retryAfterMs = options.retryAfterMs ?? null;
  }
}

export function isRealtimeVendorError(error: unknown): error is RealtimeVendorError {
  return error instanceof RealtimeVendorError;
}
