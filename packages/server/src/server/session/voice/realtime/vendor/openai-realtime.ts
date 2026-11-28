import type { Logger } from "pino";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import {
  RealtimeVendorError,
  type RealtimeConversationItem,
  type RealtimeResponseOptions,
  type RealtimeResponseStatus,
  type RealtimeVadConfig,
  type RealtimeVendorConnectConfig,
  type RealtimeVendorEvent,
  type RealtimeVendorEventListener,
  type RealtimeVendorSession,
} from "./realtime-vendor.js";

/**
 * OpenAI classic Realtime API (GA) over WebSocket.
 *
 * Every vendor string lives in this file. Names marked UNVERIFIED come from the docs summary or
 * from memory and have not been observed on the wire; the paid smoke test
 * (`packages/server/scripts/realtime-smoke.ts`) corrects them here. Everything else was observed
 * against `gpt-realtime-2.1-mini` on 2026-11-27.
 */

const DEFAULT_BASE_URL = "wss://api.openai.com/v1/realtime";
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_INPUT_TRANSCRIPTION_MODEL = "gpt-4o-transcribe";
const MAX_TRACKED_CLIENT_EVENTS = 2048;
const NORMAL_CLOSURE_CODE = 1000;

// response.cancel is UNVERIFIED on the wire (documented client event, not in the smoke test).
const CLIENT_EVENT = {
  sessionUpdate: "session.update",
  inputAudioAppend: "input_audio_buffer.append",
  itemCreate: "conversation.item.create",
  responseCreate: "response.create",
  responseCancel: "response.cancel",
  itemTruncate: "conversation.item.truncate",
} as const;

const SERVER_EVENT = {
  sessionUpdated: "session.updated",
  speechStarted: "input_audio_buffer.speech_started",
  speechStopped: "input_audio_buffer.speech_stopped",
  inputTranscriptionCompleted: "conversation.item.input_audio_transcription.completed",
  audioDelta: "response.output_audio.delta",
  outputTranscriptDone: "response.output_audio_transcript.done",
  responseCreated: "response.created",
  responseDone: "response.done",
  error: "error",
} as const;

// Matched against both error.type and error.code. VERIFIED on the wire (2026-11-27): an account
// without credits gets type "insufficient_quota" + code "credit_balance_exhausted" as the first
// frame, then close 1013 "insufficient_quota.credit_balance_exhausted". A bad API key is not an
// HTTP 401 on upgrade: the socket opens, the first frame is type "invalid_request_error" + code
// "invalid_api_key" (error.event_id null), then close 3000 "invalid_request_error.invalid_api_key".
// model_not_found, session_expired and session_not_found are UNVERIFIED.
// Everything else is recoverable; an error answering session.update is always fatal.
const FATAL_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_api_key",
  "insufficient_quota",
  "credit_balance_exhausted",
  "model_not_found",
  "session_expired",
  "session_not_found",
]);

const QUOTA_ERROR_CODES: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
]);

const FUNCTION_CALL_ITEM_TYPE = "function_call";

const stringField = z.string();

const speechEventSchema = z.object({ item_id: stringField.optional() });
const inputTranscriptSchema = z.object({ item_id: stringField, transcript: stringField });
const audioDeltaSchema = z.object({
  response_id: stringField,
  item_id: stringField,
  delta: stringField,
});
const outputTranscriptSchema = z.object({ item_id: stringField, transcript: stringField });
const responseCreatedSchema = z.object({ response: z.object({ id: stringField }) });
const responseDoneSchema = z.object({
  response: z.object({
    id: stringField,
    status: stringField,
    output: z.array(z.looseObject({ type: stringField })).optional(),
  }),
});
const functionCallItemSchema = z.object({
  call_id: stringField,
  name: stringField,
  arguments: stringField.optional(),
  status: stringField.optional(),
});
const errorEventSchema = z.object({
  error: z.object({
    type: stringField.nullish(),
    code: stringField.nullish(),
    message: stringField.nullish(),
    event_id: stringField.nullish(),
  }),
});

export interface OpenAIRealtimeSessionOptions {
  apiKey: string;
  /** WebSocket endpoint without the query string. Defaults to the production endpoint. */
  baseUrl?: string;
  connectTimeoutMs?: number;
  logger: Logger;
}

interface ConnectWaiter {
  resolve: () => void;
  reject: (error: RealtimeVendorError) => void;
  timer: NodeJS.Timeout;
  sessionUpdateEventId: string;
}

function mapVad(vad: RealtimeVadConfig): Record<string, unknown> {
  if (vad.mode === "semantic_vad") {
    return {
      type: "semantic_vad",
      ...(vad.eagerness === undefined ? {} : { eagerness: vad.eagerness }),
      create_response: true,
      interrupt_response: true,
    };
  }
  return {
    type: "server_vad",
    ...(vad.threshold === undefined ? {} : { threshold: vad.threshold }),
    ...(vad.prefixPaddingMs === undefined ? {} : { prefix_padding_ms: vad.prefixPaddingMs }),
    ...(vad.silenceDurationMs === undefined ? {} : { silence_duration_ms: vad.silenceDurationMs }),
    create_response: true,
    interrupt_response: true,
  };
}

function buildSessionConfig(config: RealtimeVendorConnectConfig): Record<string, unknown> {
  const format = { type: "audio/pcm", rate: config.audioFormat.sampleRateHz };
  return {
    type: "realtime",
    model: config.model,
    output_modalities: ["audio"],
    instructions: config.instructions,
    audio: {
      input: {
        format,
        transcription: {
          model: config.inputTranscriptionModel ?? DEFAULT_INPUT_TRANSCRIPTION_MODEL,
        },
        turn_detection: mapVad(config.vad),
      },
      output: { format, voice: config.voice },
    },
    tools: config.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
    tool_choice: "auto",
  };
}

function mapItem(item: RealtimeConversationItem): Record<string, unknown> {
  if (item.type === "function_call_output") {
    return { type: "function_call_output", call_id: item.callId, output: item.output };
  }
  return {
    type: "message",
    role: item.role,
    content: [{ type: item.role === "assistant" ? "output_text" : "input_text", text: item.text }],
  };
}

function mapResponseStatus(status: string): RealtimeResponseStatus {
  switch (status) {
    case "completed":
    case "cancelled":
    case "failed":
      return status;
    default:
      return "incomplete";
  }
}

function parseToolArguments(raw: string): Readonly<Record<string, unknown>> | null {
  if (raw.trim() === "") {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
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

export class OpenAIRealtimeSession implements RealtimeVendorSession {
  private readonly options: OpenAIRealtimeSessionOptions;
  private readonly listeners = new Set<RealtimeVendorEventListener>();
  private readonly sentEventTypes = new Map<string, string>();
  private readonly emittedToolCallIds = new Set<string>();
  private socket: WebSocket | null = null;
  private connectStarted = false;
  private connectWaiter: ConnectWaiter | null = null;
  private ready = false;
  private closeRequested = false;
  private closedEmitted = false;
  private eventCounter = 0;

  constructor(options: OpenAIRealtimeSessionOptions) {
    this.options = options;
  }

  onEvent(listener: RealtimeVendorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  connect(config: RealtimeVendorConnectConfig): Promise<void> {
    if (this.connectStarted) {
      return Promise.reject(
        new RealtimeVendorError("already_connected", "connect() was already called"),
      );
    }
    this.connectStarted = true;
    return new Promise<void>((resolve, reject) => {
      const url = new URL(this.options.baseUrl ?? DEFAULT_BASE_URL);
      url.searchParams.set("model", config.model);
      const socket = new WebSocket(url, {
        headers: { Authorization: `Bearer ${this.options.apiKey}` },
      });
      this.socket = socket;
      let settled = false;
      const fail = (error: RealtimeVendorError): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.clearConnectWaiter();
        reject(error);
        socket.terminate();
      };

      socket.on("unexpected-response", (_request, response) => {
        response.resume();
        const httpStatus = response.statusCode ?? 0;
        const retryAfterMs = parseRetryAfterMs(response.headers["retry-after"]);
        const code = classifyUpgradeFailure(httpStatus);
        fail(
          new RealtimeVendorError(
            code,
            `OpenAI realtime upgrade rejected with HTTP ${httpStatus}`,
            { httpStatus, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
          ),
        );
      });

      socket.on("error", (cause) => {
        if (!settled) {
          fail(
            new RealtimeVendorError(
              "connect_failed",
              `OpenAI realtime connection failed: ${cause.message}`,
              {
                cause,
              },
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

      socket.on("close", (code, reasonBuffer) => {
        if (!settled) {
          fail(
            new RealtimeVendorError(
              "closed_during_connect",
              `OpenAI realtime socket closed before the session was ready (code ${code})`,
            ),
          );
        }
        this.ready = false;
        this.emitClosed(code, reasonBuffer.toString("utf8"));
      });

      socket.on("open", () => {
        const sessionUpdateEventId = this.send(CLIENT_EVENT.sessionUpdate, {
          session: buildSessionConfig(config),
        });
        if (sessionUpdateEventId === null) {
          return;
        }
        const timer = setTimeout(() => {
          fail(
            new RealtimeVendorError(
              "connect_timeout",
              "OpenAI realtime session was not acknowledged in time",
            ),
          );
        }, this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
        this.connectWaiter = {
          timer,
          sessionUpdateEventId,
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
    if (!this.ready) {
      return;
    }
    this.send(CLIENT_EVENT.inputAudioAppend, { audio: pcm24k.toString("base64") });
  }

  createItem(item: RealtimeConversationItem): void {
    this.requireReady();
    this.send(CLIENT_EVENT.itemCreate, { item: mapItem(item) });
  }

  createResponse(options: RealtimeResponseOptions = {}): void {
    this.requireReady();
    this.send(
      CLIENT_EVENT.responseCreate,
      options.instructions === undefined
        ? {}
        : { response: { instructions: options.instructions } },
    );
  }

  cancelResponse(): void {
    this.requireReady();
    this.send(CLIENT_EVENT.responseCancel, {});
  }

  truncate(itemId: string, audioEndMs: number): void {
    this.requireReady();
    this.send(CLIENT_EVENT.itemTruncate, {
      item_id: itemId,
      content_index: 0,
      audio_end_ms: Math.max(0, Math.floor(audioEndMs)),
    });
  }

  close(): void {
    this.closeRequested = true;
    const socket = this.socket;
    if (!socket) {
      return;
    }
    this.ready = false;
    if (socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
      return;
    }
    if (socket.readyState === WebSocket.OPEN) {
      socket.close(NORMAL_CLOSURE_CODE);
    }
  }

  private requireReady(): void {
    if (!this.ready) {
      throw new RealtimeVendorError("not_connected", "OpenAI realtime session is not open");
    }
  }

  private send(type: string, payload: Record<string, unknown>): string | null {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    this.eventCounter += 1;
    const eventId = `evt_${this.eventCounter}`;
    this.sentEventTypes.set(eventId, type);
    if (this.sentEventTypes.size > MAX_TRACKED_CLIENT_EVENTS) {
      const oldest = this.sentEventTypes.keys().next();
      if (!oldest.done) {
        this.sentEventTypes.delete(oldest.value);
      }
    }
    socket.send(JSON.stringify({ type, event_id: eventId, ...payload }));
    return eventId;
  }

  private emit(event: RealtimeVendorEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.options.logger.error({ err: error, eventType: event.type }, "Realtime listener threw");
      }
    }
  }

  private emitClosed(code: number, reason: string): void {
    if (this.closedEmitted) {
      return;
    }
    this.closedEmitted = true;
    this.emit({ type: "closed", code, reason, byClient: this.closeRequested });
  }

  private clearConnectWaiter(): void {
    if (this.connectWaiter) {
      clearTimeout(this.connectWaiter.timer);
      this.connectWaiter = null;
    }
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
    this.dispatch(typeResult.data.type, parsed);
  }

  private dispatch(eventType: string, parsed: unknown): void {
    switch (eventType) {
      case SERVER_EVENT.sessionUpdated:
        this.connectWaiter?.resolve();
        return;
      case SERVER_EVENT.speechStarted:
      case SERVER_EVENT.speechStopped:
        this.handleSpeechBoundary(eventType, parsed);
        return;
      case SERVER_EVENT.inputTranscriptionCompleted:
        this.withPayload(inputTranscriptSchema, parsed, eventType, (data) =>
          this.emit({ type: "inputTranscript", itemId: data.item_id, text: data.transcript }),
        );
        return;
      case SERVER_EVENT.audioDelta:
        this.withPayload(audioDeltaSchema, parsed, eventType, (data) =>
          this.emit({
            type: "audio",
            itemId: data.item_id,
            responseId: data.response_id,
            pcm24k: Buffer.from(data.delta, "base64"),
          }),
        );
        return;
      case SERVER_EVENT.outputTranscriptDone:
        this.withPayload(outputTranscriptSchema, parsed, eventType, (data) =>
          this.emit({ type: "outputTranscript", itemId: data.item_id, text: data.transcript }),
        );
        return;
      case SERVER_EVENT.responseCreated:
        this.withPayload(responseCreatedSchema, parsed, eventType, (data) =>
          this.emit({ type: "responseCreated", responseId: data.response.id }),
        );
        return;
      case SERVER_EVENT.responseDone:
        this.withPayload(responseDoneSchema, parsed, eventType, (data) =>
          this.handleResponseDone(data.response),
        );
        return;
      case SERVER_EVENT.error:
        this.withPayload(errorEventSchema, parsed, eventType, (data) =>
          this.handleError(data.error),
        );
        return;
      default:
        return;
    }
  }

  private handleSpeechBoundary(eventType: string, parsed: unknown): void {
    this.withPayload(speechEventSchema, parsed, eventType, (data) =>
      this.emit({
        type: eventType === SERVER_EVENT.speechStarted ? "speechStarted" : "speechStopped",
        itemId: data.item_id ?? null,
      }),
    );
  }

  private handleResponseDone(response: z.infer<typeof responseDoneSchema>["response"]): void {
    this.emit({
      type: "responseDone",
      responseId: response.id,
      status: mapResponseStatus(response.status),
    });
    for (const item of response.output ?? []) {
      if (item.type !== FUNCTION_CALL_ITEM_TYPE) {
        continue;
      }
      const call = functionCallItemSchema.safeParse(item);
      if (!call.success) {
        this.emitMalformed("response.done function_call item is missing call_id or name");
        continue;
      }
      // Observed status on a finished call: "completed". "incomplete" is assumed for cut-off calls.
      if (call.data.status === "incomplete" || this.emittedToolCallIds.has(call.data.call_id)) {
        continue;
      }
      this.emittedToolCallIds.add(call.data.call_id);
      const rawArgs = call.data.arguments ?? "";
      this.emit({
        type: "toolCall",
        callId: call.data.call_id,
        name: call.data.name,
        args: parseToolArguments(rawArgs),
        rawArgs,
      });
    }
  }

  private handleError(error: z.infer<typeof errorEventSchema>["error"]): void {
    const correlatedEventId = error.event_id ?? null;
    const clientEventType =
      correlatedEventId === null ? null : (this.sentEventTypes.get(correlatedEventId) ?? null);
    const code = error.code ?? error.type ?? "unknown_error";
    const message = error.message ?? "OpenAI realtime reported an error";

    const waiter = this.connectWaiter;
    if (waiter && correlatedEventId === waiter.sessionUpdateEventId) {
      waiter.reject(
        new RealtimeVendorError("session_config_rejected", `session.update rejected: ${message}`),
      );
      return;
    }

    const fatalCode = [error.code, error.type].some(
      (value) => value && FATAL_ERROR_CODES.has(value),
    );
    if (waiter && correlatedEventId === null && fatalCode) {
      const quota = [error.code, error.type].some((value) => value && QUOTA_ERROR_CODES.has(value));
      waiter.reject(
        new RealtimeVendorError(
          quota ? "quota_exhausted" : "auth_failed",
          `OpenAI realtime refused the session: ${message}`,
        ),
      );
      return;
    }

    const recoverable = clientEventType !== CLIENT_EVENT.sessionUpdate && !fatalCode;
    this.emit({ type: "error", recoverable, code, message, clientEventType });
    if (!recoverable) {
      this.close();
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
