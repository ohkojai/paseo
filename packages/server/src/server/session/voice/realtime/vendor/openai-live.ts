import type { Logger } from "pino";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import {
  LiveVendorError,
  type LiveAckKind,
  type LiveCloseReason,
  type LiveInitialItem,
  type LiveVendorConnectConfig,
  type LiveVendorEvent,
  type LiveVendorEventListener,
  type LiveVendorSession,
} from "./live-vendor.js";

/**
 * OpenAI GPT-Live over the primary WebSocket, client delegation.
 *
 * Every vendor string lives in this file. Names marked UNVERIFIED come from the docs and have not
 * been observed on the wire; the paid probe script (`packages/server/scripts/live-smoke.ts`)
 * corrects them here.
 */

const DEFAULT_BASE_URL = "wss://api.openai.com/v1/live/sessions";
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
// The docs wait up to 15 seconds for session.closed.
const DEFAULT_CLOSE_TIMEOUT_MS = 15_000;
const MAX_TRACKED_CLIENT_EVENTS = 2048;
const NORMAL_CLOSURE_CODE = 1000;

// Appends are limited to 500 tokens, which cannot be measured here. VERIFIED 2026-11-27: 1,800
// characters of prose pass, 1,800 characters of dense identifiers (paths, ids, hex) are rejected
// with invalid_request_error / invalid_value "must not exceed 500 tokens". Truncation therefore
// uses a pessimistic token estimate (about 1.3x too high for prose) plus a plain character cap.
export const LIVE_MAX_APPEND_CHARS = 1800;
export const LIVE_MAX_APPEND_ESTIMATED_TOKENS = 450;
const TRUNCATION_ELLIPSIS = "…";
// Letter runs cost one token per 4 letters, digit runs one per 2 digits, every symbol one.
const TOKEN_PIECE = /[A-Za-z]+|\d+|[^\sA-Za-z\d]/g;

// Documented session.start.input limit: 128 messages and 8,192 rendered tokens. Only the count is
// enforced here; the token budget is the caller's job.
export const LIVE_MAX_INITIAL_ITEMS = 128;

const AUDIO_FORMAT_TYPE = "audio/pcm";
const DELEGATION_TYPE_CLIENT = "client";

const CLIENT_EVENT = {
  sessionStart: "session.start",
  inputAudioAppend: "session.input_audio.append",
  commentaryAppend: "session.commentary.append",
  thinkingAppend: "session.thinking.append",
  instructionsAppend: "session.instructions.append",
  sessionClose: "session.close",
} as const;

const SERVER_EVENT = {
  started: "session.started",
  outputAudioDelta: "session.output_audio.delta",
  inputTranscriptDelta: "session.input_transcript.delta",
  outputTranscriptDelta: "session.output_transcript.delta",
  delegationCreated: "session.delegation.created",
  commentaryAppended: "session.commentary.appended",
  thinkingAppended: "session.thinking.appended",
  instructionsAppended: "session.instructions.appended",
  usageUpdated: "session.usage.updated",
  closed: "session.closed",
  error: "error",
} as const;

const APPEND_ACK_KIND: Readonly<Record<string, LiveAckKind>> = {
  [SERVER_EVENT.commentaryAppended]: "say",
  [SERVER_EVENT.thinkingAppended]: "note",
  [SERVER_EVENT.instructionsAppended]: "guide",
};

const CLOSE_REASONS: ReadonlySet<string> = new Set([
  "close_requested",
  "expired",
  "content",
  "remote_hangup",
  "connection_lost",
]);

// Matched against both error.type and error.code. VERIFIED 2026-11-27: an invalid key is an HTTP
// 401 on the upgrade (no in-band error), handled by classifyUpgradeFailure. The in-band codes below
// are UNVERIFIED for GPT-Live (they come from the classic Realtime API, where a bad key and an
// empty balance both arrived as an in-band error before the first event); an account without
// credit cannot be reproduced on demand. Everything else after session.started is recoverable.
const AUTH_ERROR_CODES: ReadonlySet<string> = new Set(["invalid_api_key", "authentication_error"]);
const QUOTA_ERROR_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
]);
const OTHER_FATAL_ERROR_CODES: ReadonlySet<string> = new Set([
  "model_not_found",
  "session_expired",
  "session_not_found",
]);

// session.started.expires_at is an epoch in seconds. VERIFIED 2026-11-27: 7199 s ahead at start.
const EPOCH_SECONDS_CEILING = 1e11;

const stringField = z.string();

const startedSchema = z.object({
  session: z.object({
    id: stringField,
    expires_at: z.number().nullish(),
  }),
});
const audioDeltaSchema = z.object({ delta: stringField });
const transcriptDeltaSchema = z.object({
  delta: stringField,
  start_ms: z.number(),
  end_ms: z.number(),
});
const delegationCreatedSchema = z.object({
  offset_ms: z.number(),
  delegation: z.object({ id: stringField, target: stringField.optional() }),
});
const appendedSchema = z.object({ start_ms: z.number(), end_ms: z.number() });
const usageSchema = z.object({
  usage: z.object({ seconds: z.number() }),
  context_window: z.object({ usage_ratio: z.number() }).nullish(),
});
const closedSchema = z.object({
  reason: stringField,
  usage: z.object({ seconds: z.number() }).nullish(),
});
const errorEventSchema = z.object({
  error: z.object({
    type: stringField.nullish(),
    code: stringField.nullish(),
    message: stringField.nullish(),
    param: stringField.nullish(),
    client_event_id: stringField.nullish(),
  }),
  client_event_id: stringField.nullish(),
});

export interface LiveWireObservation {
  direction: "in" | "out";
  type: string;
  payload: Readonly<Record<string, unknown>>;
}

export interface OpenAILiveSessionOptions {
  apiKey: string;
  /** WebSocket endpoint without a query string. Defaults to the production endpoint. */
  baseUrl?: string;
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
  logger: Logger;
  /** Probe tooling only: sees every frame, including audio, after parsing. */
  wireObserver?: (observation: LiveWireObservation) => void;
  /** Probe tooling only: rewrites the `session` object of `session.start` before it is sent. */
  startSessionTransform?: (session: Record<string, unknown>) => Record<string, unknown>;
}

interface ConnectWaiter {
  resolve: () => void;
  reject: (error: LiveVendorError) => void;
  timer: NodeJS.Timeout;
  startEventId: string;
}

interface CloseWaiter {
  resolve: (seconds: number | null) => void;
  timer: NodeJS.Timeout;
}

function pieceTokens(piece: string): number {
  if (/^[A-Za-z]/.test(piece)) {
    return Math.ceil(piece.length / 4);
  }
  return /^\d/.test(piece) ? Math.ceil(piece.length / 2) : 1;
}

export function estimateAppendTokens(text: string): number {
  let tokens = 0;
  for (const match of text.matchAll(TOKEN_PIECE)) {
    tokens += pieceTokens(match[0]);
  }
  return tokens;
}

export function truncateForAppend(text: string): string {
  if (
    text.length <= LIVE_MAX_APPEND_CHARS &&
    estimateAppendTokens(text) <= LIVE_MAX_APPEND_ESTIMATED_TOKENS
  ) {
    return text;
  }
  let tokens = 0;
  let cut = 0;
  for (const match of text.matchAll(TOKEN_PIECE)) {
    const end = match.index + match[0].length;
    tokens += pieceTokens(match[0]);
    if (tokens > LIVE_MAX_APPEND_ESTIMATED_TOKENS - 1 || end > LIVE_MAX_APPEND_CHARS - 1) {
      break;
    }
    cut = end;
  }
  return `${text.slice(0, cut).trimEnd()}${TRUNCATION_ELLIPSIS}`;
}

function mapInitialItem(item: LiveInitialItem): Record<string, unknown> {
  return {
    type: "message",
    role: item.role,
    content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.text }],
  };
}

function buildSessionConfig(config: LiveVendorConnectConfig): Record<string, unknown> {
  return {
    model: config.model,
    instructions: config.instructions,
    ...(config.initialInput.length > 0 ? { input: config.initialInput.map(mapInitialItem) } : {}),
    audio: {
      format: { type: AUDIO_FORMAT_TYPE, rate: config.audioFormat.sampleRateHz },
      output: { voice: config.voice },
    },
    delegation: {
      type: DELEGATION_TYPE_CLIENT,
      ...(config.delegation.acknowledgementDelayMs === undefined
        ? {}
        : { acknowledgement_delay_ms: config.delegation.acknowledgementDelayMs }),
    },
  };
}

function classifyUpgradeFailure(
  httpStatus: number,
): "auth_failed" | "rate_limited" | "connect_failed" {
  if (httpStatus === 401 || httpStatus === 403) {
    return "auth_failed";
  }
  return httpStatus === 429 ? "rate_limited" : "connect_failed";
}

function parseRetryAfterMs(header: string | string[] | undefined): number | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) {
    return undefined;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(value);
  return Number.isNaN(dateMs) ? undefined : Math.max(0, dateMs - Date.now());
}

function rawDataToString(data: RawData): string {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

function normalizeExpiresAt(value: number | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value < EPOCH_SECONDS_CEILING ? value * 1000 : value;
}

function mapCloseReason(reason: string): LiveCloseReason {
  return CLOSE_REASONS.has(reason) ? (reason as LiveCloseReason) : "unknown";
}

function matchesAny(set: ReadonlySet<string>, values: ReadonlyArray<string | null | undefined>) {
  return values.some((value) => value !== null && value !== undefined && set.has(value));
}

export class OpenAILiveSession implements LiveVendorSession {
  private readonly options: OpenAILiveSessionOptions;
  private readonly listeners = new Set<LiveVendorEventListener>();
  private readonly sentEventTypes = new Map<string, string>();
  private socket: WebSocket | null = null;
  private connectStarted = false;
  private connectWaiter: ConnectWaiter | null = null;
  private closeWaiter: CloseWaiter | null = null;
  private ready = false;
  private closeRequested = false;
  private closedEmitted = false;
  private connectFailed = false;
  private eventCounter = 0;
  private pendingInputByte: number | null = null;
  private pendingOutputByte: number | null = null;

  constructor(options: OpenAILiveSessionOptions) {
    this.options = options;
  }

  onEvent(listener: LiveVendorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  connect(config: LiveVendorConnectConfig): Promise<void> {
    if (this.connectStarted) {
      return Promise.reject(
        new LiveVendorError("already_connected", "connect() was already called"),
      );
    }
    if (config.initialInput.length > LIVE_MAX_INITIAL_ITEMS) {
      return Promise.reject(
        new LiveVendorError(
          "session_config_rejected",
          `Initial input has ${config.initialInput.length} items; the limit is ${LIVE_MAX_INITIAL_ITEMS}`,
        ),
      );
    }
    this.connectStarted = true;
    return new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(new URL(this.options.baseUrl ?? DEFAULT_BASE_URL), {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
      });
      this.socket = socket;
      let settled = false;
      const fail = (error: LiveVendorError): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.connectFailed = true;
        this.clearConnectWaiter();
        reject(error);
        socket.terminate();
      };

      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        const httpStatus = response.statusCode ?? 0;
        const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"]);
        fail(
          new LiveVendorError(
            classifyUpgradeFailure(httpStatus),
            `OpenAI live upgrade rejected with HTTP ${httpStatus}`,
            { httpStatus, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
          ),
        );
      });

      socket.on("error", (cause) => {
        if (!settled) {
          fail(
            new LiveVendorError(
              "connect_failed",
              `OpenAI live connection failed: ${cause.message}`,
              { cause },
            ),
          );
          return;
        }
        this.emit({
          type: "error",
          recoverable: false,
          code: "transport_error",
          message: cause.message,
          clientEventType: null,
        });
      });

      socket.on("message", (data) => {
        this.handleMessage(rawDataToString(data));
      });

      socket.on("close", () => {
        if (!settled) {
          fail(
            new LiveVendorError(
              "closed_during_connect",
              "OpenAI live socket closed before the session started",
            ),
          );
        }
        this.ready = false;
        this.clearConnectWaiter();
        this.finishCloseWaiter(null);
        this.emitClosed({ reason: "connection_lost", usageSeconds: null });
      });

      socket.on("open", () => {
        const sessionConfig = buildSessionConfig(config);
        const startEventId = this.send(CLIENT_EVENT.sessionStart, {
          session: this.options.startSessionTransform
            ? this.options.startSessionTransform(sessionConfig)
            : sessionConfig,
        });
        if (startEventId === null) {
          return;
        }
        const timer = setTimeout(() => {
          fail(new LiveVendorError("connect_timeout", "OpenAI live session did not start in time"));
        }, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
        this.connectWaiter = {
          timer,
          startEventId,
          resolve: () => {
            if (settled) {
              return;
            }
            settled = true;
            this.clearConnectWaiter();
            this.ready = true;
            resolve();
          },
          reject: fail,
        };
      });
    });
  }

  sendAudio(pcm24k: Buffer): void {
    if (!this.ready || this.closeRequested) {
      return;
    }
    let bytes = pcm24k;
    if (this.pendingInputByte !== null) {
      bytes = Buffer.concat([Buffer.from([this.pendingInputByte]), pcm24k]);
      this.pendingInputByte = null;
    }
    const completeLength = bytes.length - (bytes.length % 2);
    if (completeLength !== bytes.length) {
      this.pendingInputByte = bytes[bytes.length - 1];
    }
    if (completeLength === 0) {
      return;
    }
    this.send(
      CLIENT_EVENT.inputAudioAppend,
      { audio: bytes.subarray(0, completeLength).toString("base64") },
      { trackEventId: false },
    );
  }

  say(text: string, delegationId: string | null): void {
    this.sendAppend(CLIENT_EVENT.commentaryAppend, text, delegationId);
  }

  note(text: string, delegationId: string | null): void {
    this.sendAppend(CLIENT_EVENT.thinkingAppend, text, delegationId);
  }

  guide(text: string): void {
    this.sendAppend(CLIENT_EVENT.instructionsAppend, text, null);
  }

  /** Probe tooling only: sends a client event as-is, skipping every local guard. */
  sendRaw(type: string, payload: Record<string, unknown>): string | null {
    return this.send(type, payload);
  }

  close(): Promise<number | null> {
    const socket = this.socket;
    if (this.closeRequested || !socket) {
      this.closeRequested = true;
      return Promise.resolve(null);
    }
    this.closeRequested = true;
    this.ready = false;
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
      return Promise.resolve(null);
    }
    if (socket.readyState !== WebSocket.OPEN) {
      return Promise.resolve(null);
    }
    return new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => {
        this.finishCloseWaiter(null);
        this.emitClosed({ reason: "close_requested", usageSeconds: null });
        socket.terminate();
      }, this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS);
      this.closeWaiter = { resolve, timer };
      this.send(CLIENT_EVENT.sessionClose, {});
    });
  }

  private sendAppend(
    type:
      | typeof CLIENT_EVENT.commentaryAppend
      | typeof CLIENT_EVENT.thinkingAppend
      | typeof CLIENT_EVENT.instructionsAppend,
    text: string,
    delegationId: string | null,
  ): void {
    if (!this.ready || this.closeRequested) {
      throw new LiveVendorError("not_connected", "OpenAI live session is not open");
    }
    this.send(type, { delegation_id: delegationId, content: truncateForAppend(text) });
  }

  private send(
    type: string,
    payload: Record<string, unknown>,
    options: { trackEventId?: boolean } = {},
  ): string | null {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const trackEventId = options.trackEventId ?? true;
    let eventId: string | null = null;
    let event: Record<string, unknown> = { type, ...payload };
    if (trackEventId) {
      this.eventCounter += 1;
      eventId = `evt_${this.eventCounter}`;
      this.sentEventTypes.set(eventId, type);
      if (this.sentEventTypes.size > MAX_TRACKED_CLIENT_EVENTS) {
        const oldest = this.sentEventTypes.keys().next();
        if (!oldest.done) {
          this.sentEventTypes.delete(oldest.value);
        }
      }
      event = { type, event_id: eventId, ...payload };
    }
    this.options.wireObserver?.({ direction: "out", type, payload: event });
    socket.send(JSON.stringify(event));
    return eventId ?? "";
  }

  private emit(event: LiveVendorEvent): void {
    if (this.connectFailed) {
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.options.logger.error({ err: error, eventType: event.type }, "Live listener threw");
      }
    }
  }

  private emitClosed(params: { reason: LiveCloseReason; usageSeconds: number | null }): void {
    if (this.closedEmitted) {
      return;
    }
    this.closedEmitted = true;
    this.ready = false;
    this.emit({
      type: "closed",
      reason: params.reason,
      usageSeconds: params.usageSeconds,
      byClient: this.closeRequested,
    });
  }

  private clearConnectWaiter(): void {
    if (this.connectWaiter) {
      clearTimeout(this.connectWaiter.timer);
      this.connectWaiter = null;
    }
  }

  private finishCloseWaiter(seconds: number | null): void {
    const waiter = this.closeWaiter;
    if (!waiter) {
      return;
    }
    this.closeWaiter = null;
    clearTimeout(waiter.timer);
    waiter.resolve(seconds);
  }

  private handleMessage(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.emitMalformed("Frame is not valid JSON");
      return;
    }
    const typeResult = z.looseObject({ type: stringField }).safeParse(parsed);
    if (!typeResult.success) {
      this.emitMalformed("Frame has no event type");
      return;
    }
    this.options.wireObserver?.({
      direction: "in",
      type: typeResult.data.type,
      payload: typeResult.data,
    });
    this.dispatch(typeResult.data.type, parsed);
  }

  private dispatch(eventType: string, parsed: unknown): void {
    switch (eventType) {
      case SERVER_EVENT.started:
        this.withPayload(startedSchema, parsed, eventType, (data) => this.handleStarted(data));
        return;
      case SERVER_EVENT.outputAudioDelta:
        this.withPayload(audioDeltaSchema, parsed, eventType, (data) =>
          this.handleOutputAudio(data.delta),
        );
        return;
      case SERVER_EVENT.inputTranscriptDelta:
      case SERVER_EVENT.outputTranscriptDelta:
        this.withPayload(transcriptDeltaSchema, parsed, eventType, (data) =>
          this.emit({
            type:
              eventType === SERVER_EVENT.inputTranscriptDelta
                ? "userTranscript"
                : "assistantTranscript",
            delta: data.delta,
            startMs: data.start_ms,
            endMs: data.end_ms,
          }),
        );
        return;
      case SERVER_EVENT.delegationCreated:
        this.withPayload(delegationCreatedSchema, parsed, eventType, (data) =>
          this.emit({
            type: "delegationRequested",
            id: data.delegation.id,
            offsetMs: data.offset_ms,
          }),
        );
        return;
      case SERVER_EVENT.commentaryAppended:
      case SERVER_EVENT.thinkingAppended:
      case SERVER_EVENT.instructionsAppended:
        this.withPayload(appendedSchema, parsed, eventType, (data) =>
          this.emit({
            type: "ack",
            kind: APPEND_ACK_KIND[eventType],
            startMs: data.start_ms,
            endMs: data.end_ms,
          }),
        );
        return;
      case SERVER_EVENT.usageUpdated:
        this.withPayload(usageSchema, parsed, eventType, (data) =>
          this.emit({
            type: "usage",
            seconds: data.usage.seconds,
            contextRatio: data.context_window?.usage_ratio ?? null,
          }),
        );
        return;
      case SERVER_EVENT.closed:
        this.withPayload(closedSchema, parsed, eventType, (data) => this.handleClosed(data));
        return;
      case SERVER_EVENT.error:
        this.withPayload(errorEventSchema, parsed, eventType, (data) => this.handleError(data));
        return;
      default:
        // Unknown and informational events (info, transport.*, mute acks) are tolerated.
        return;
    }
  }

  private handleStarted(data: z.infer<typeof startedSchema>): void {
    this.emit({
      type: "started",
      sessionId: data.session.id,
      expiresAt: normalizeExpiresAt(data.session.expires_at),
    });
    this.connectWaiter?.resolve();
  }

  private handleOutputAudio(base64: string): void {
    let bytes = Buffer.from(base64, "base64");
    if (this.pendingOutputByte !== null) {
      bytes = Buffer.concat([Buffer.from([this.pendingOutputByte]), bytes]);
      this.pendingOutputByte = null;
    }
    const completeLength = bytes.length - (bytes.length % 2);
    if (completeLength !== bytes.length) {
      this.pendingOutputByte = bytes[bytes.length - 1];
    }
    if (completeLength === 0) {
      return;
    }
    this.emit({ type: "audio", pcm24k: bytes.subarray(0, completeLength) });
  }

  private handleClosed(data: z.infer<typeof closedSchema>): void {
    const usageSeconds = data.usage?.seconds ?? null;
    this.ready = false;
    this.emitClosed({ reason: mapCloseReason(data.reason), usageSeconds });
    this.finishCloseWaiter(usageSeconds);
    const socket = this.socket;
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.close(NORMAL_CLOSURE_CODE);
    }
  }

  private handleError(data: z.infer<typeof errorEventSchema>): void {
    const error = data.error;
    const correlatedEventId = error.client_event_id ?? data.client_event_id ?? null;
    const clientEventType =
      correlatedEventId === null ? null : (this.sentEventTypes.get(correlatedEventId) ?? null);
    const code = error.code ?? error.type ?? "unknown_error";
    const message = error.message ?? "OpenAI live reported an error";
    const identifiers = [error.code, error.type];
    const auth = matchesAny(AUTH_ERROR_CODES, identifiers);
    const quota = matchesAny(QUOTA_ERROR_CODES, identifiers);
    const fatalCode = auth || quota || matchesAny(OTHER_FATAL_ERROR_CODES, identifiers);

    // Before session.started every error ends the attempt. VERIFIED 2026-11-27: start rejections
    // (unknown parameter, invalid voice) can arrive WITHOUT a client_event_id, after which the
    // server closes the socket about two seconds later.
    const waiter = this.connectWaiter;
    if (waiter) {
      if (auth || quota) {
        waiter.reject(
          new LiveVendorError(
            quota ? "quota_exhausted" : "auth_failed",
            `OpenAI live refused the session: ${message}`,
          ),
        );
        return;
      }
      waiter.reject(
        new LiveVendorError("session_config_rejected", `session.start rejected: ${message}`),
      );
      return;
    }

    const recoverable = clientEventType !== CLIENT_EVENT.sessionStart && !fatalCode;
    this.emit({ type: "error", recoverable, code, message, clientEventType });
    if (!recoverable) {
      this.ready = false;
      this.socket?.close(NORMAL_CLOSURE_CODE);
    }
  }

  private withPayload<T>(
    schema: z.ZodType<T>,
    value: unknown,
    eventType: string,
    handle: (data: T) => void,
  ): void {
    const result = schema.safeParse(value);
    if (result.success) {
      handle(result.data);
      return;
    }
    this.emitMalformed(`${eventType} payload does not match the expected shape`);
  }

  private emitMalformed(message: string): void {
    this.emit({
      type: "error",
      recoverable: true,
      code: "malformed_vendor_event",
      message,
      clientEventType: null,
    });
  }
}
