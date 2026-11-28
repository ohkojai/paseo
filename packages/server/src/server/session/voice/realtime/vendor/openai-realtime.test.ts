import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import {
  startFakeOpenAIRealtimeServer,
  type FakeRealtimeServer,
  type FakeRealtimeServerOptions,
} from "../test-utils/fake-openai-realtime-server.js";
import { OpenAIRealtimeSession } from "./openai-realtime.js";
import {
  RealtimeVendorError,
  type RealtimeVendorConnectConfig,
  type RealtimeVendorEvent,
} from "./realtime-vendor.js";

const logger = pino({ level: "silent" });

const CONNECT_CONFIG: RealtimeVendorConnectConfig = {
  model: "gpt-realtime-2.1-mini",
  instructions: "You are the voice of the user's coding agent.",
  tools: [
    {
      name: "ask_agent",
      description: "Delegate a request to the coding agent.",
      parameters: {
        type: "object",
        properties: { request: { type: "string" } },
        required: ["request"],
      },
    },
  ],
  voice: "marin",
  vad: { mode: "server_vad" },
  audioFormat: { encoding: "pcm16", sampleRateHz: 24000 },
};

interface Harness {
  server: FakeRealtimeServer;
  session: OpenAIRealtimeSession;
  events: RealtimeVendorEvent[];
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function createHarness(
  serverOptions: FakeRealtimeServerOptions = {},
  sessionOptions: { connectTimeoutMs?: number } = {},
): Promise<Harness> {
  const server = await startFakeOpenAIRealtimeServer(serverOptions);
  cleanups.push(() => server.close());
  const session = new OpenAIRealtimeSession({
    apiKey: "sk-test-key",
    baseUrl: server.baseUrl,
    logger,
    ...sessionOptions,
  });
  cleanups.push(() => session.close());
  const events: RealtimeVendorEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { server, session, events };
}

async function connectedHarness(config: RealtimeVendorConnectConfig = CONNECT_CONFIG) {
  const harness = await createHarness();
  await harness.session.connect(config);
  return harness;
}

function waitForEvent<T extends RealtimeVendorEvent["type"]>(
  session: OpenAIRealtimeSession,
  type: T,
): Promise<Extract<RealtimeVendorEvent, { type: T }>> {
  return new Promise((resolve) => {
    const unsubscribe = session.onEvent((event) => {
      if (event.type === type) {
        unsubscribe();
        resolve(event as Extract<RealtimeVendorEvent, { type: T }>);
      }
    });
  });
}

function waitForResponseDone(session: OpenAIRealtimeSession, responseId: string): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = session.onEvent((event) => {
      if (event.type === "responseDone" && event.responseId === responseId) {
        unsubscribe();
        resolve();
      }
    });
  });
}

describe("OpenAIRealtimeSession connect", () => {
  it("connects with a bearer header, no beta header, and the model in the query", async () => {
    const { server, session } = await createHarness();

    await session.connect(CONNECT_CONFIG);

    expect(server.upgradeRequests).toHaveLength(1);
    const [request] = server.upgradeRequests;
    expect(request.url).toBe("/v1/realtime?model=gpt-realtime-2.1-mini");
    expect(request.headers.authorization).toBe("Bearer sk-test-key");
    expect(request.headers["openai-beta"]).toBeUndefined();
  });

  it("sends a GA session.update carrying the full session configuration", async () => {
    const { server, session } = await createHarness();

    await session.connect({
      ...CONNECT_CONFIG,
      inputTranscriptionModel: "gpt-live-transcribe",
      vad: { mode: "semantic_vad", eagerness: "high" },
    });

    const update = await server.nextClientEvent("session.update");
    expect(update).toEqual({
      type: "session.update",
      event_id: expect.stringMatching(/^evt_\d+$/),
      session: {
        type: "realtime",
        model: "gpt-realtime-2.1-mini",
        output_modalities: ["audio"],
        instructions: "You are the voice of the user's coding agent.",
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24000 },
            transcription: { model: "gpt-live-transcribe" },
            turn_detection: {
              type: "semantic_vad",
              eagerness: "high",
              create_response: true,
              interrupt_response: true,
            },
          },
          output: { format: { type: "audio/pcm", rate: 24000 }, voice: "marin" },
        },
        tools: [
          {
            type: "function",
            name: "ask_agent",
            description: "Delegate a request to the coding agent.",
            parameters: {
              type: "object",
              properties: { request: { type: "string" } },
              required: ["request"],
            },
          },
        ],
        tool_choice: "auto",
      },
    });
  });

  it("defaults to gpt-4o-transcribe and server_vad with tuning fields", async () => {
    const { server, session } = await createHarness();

    await session.connect({
      ...CONNECT_CONFIG,
      vad: {
        mode: "server_vad",
        threshold: 0.6,
        prefixPaddingMs: 200,
        silenceDurationMs: 700,
      },
    });

    const update = await server.nextClientEvent("session.update");
    expect(update.session).toMatchObject({
      audio: {
        input: {
          transcription: { model: "gpt-4o-transcribe" },
          turn_detection: {
            type: "server_vad",
            threshold: 0.6,
            prefix_padding_ms: 200,
            silence_duration_ms: 700,
            create_response: true,
            interrupt_response: true,
          },
        },
      },
    });
  });

  it("rejects with auth_failed on HTTP 401", async () => {
    const { session } = await createHarness({
      rejectUpgrade: { status: 401, message: "Unauthorized" },
    });

    const error = await session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RealtimeVendorError);
    expect(error).toMatchObject({ code: "auth_failed", httpStatus: 401 });
  });

  it("rejects with rate_limited and the Retry-After hint on HTTP 429", async () => {
    const { session } = await createHarness({
      rejectUpgrade: { status: 429, message: "Too Many Requests", headers: { "Retry-After": "7" } },
    });

    const error = await session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "rate_limited", httpStatus: 429, retryAfterMs: 7000 });
  });

  it("rejects with quota_exhausted when the first frame is a credit-balance error", async () => {
    const { server, session } = await createHarness({ acknowledgeSessionUpdate: false });
    const connecting = session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);
    await server.nextClientEvent("session.update");

    server.sendEvent({
      type: "error",
      event_id: "event_srv",
      error: {
        type: "insufficient_quota",
        code: "credit_balance_exhausted",
        message: "You have no credits remaining.",
        param: null,
        event_id: null,
      },
    });

    expect(await connecting).toMatchObject({
      code: "quota_exhausted",
      message: expect.stringContaining("no credits remaining"),
    });
  });

  it("rejects with auth_failed when the upgrade succeeds and the key is refused in-band", async () => {
    const { server, session } = await createHarness({ acknowledgeSessionUpdate: false });
    const connecting = session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);
    await server.nextClientEvent("session.update");

    server.sendEvent({
      type: "error",
      event_id: "event_srv",
      error: {
        type: "invalid_request_error",
        code: "invalid_api_key",
        message: "Incorrect API key provided.",
        param: null,
        event_id: null,
      },
    });

    expect(await connecting).toMatchObject({
      code: "auth_failed",
      message: expect.stringContaining("Incorrect API key"),
    });
  });

  it("rejects with connect_failed when nothing is listening", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    const { baseUrl } = server;
    await server.close();
    const session = new OpenAIRealtimeSession({ apiKey: "sk", baseUrl, logger });

    const error = await session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "connect_failed" });
  });

  it("rejects with connect_timeout when the server never acknowledges the session", async () => {
    const { session } = await createHarness(
      { acknowledgeSessionUpdate: false },
      { connectTimeoutMs: 50 },
    );

    const error = await session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "connect_timeout" });
  });

  it("rejects with session_config_rejected when the server errors on session.update", async () => {
    const { server, session } = await createHarness({ acknowledgeSessionUpdate: false });
    const connecting = session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    const update = await server.nextClientEvent("session.update");
    server.sendEvent({
      type: "error",
      event_id: "srv_2",
      error: {
        type: "invalid_request_error",
        code: "invalid_value",
        message: "Unknown voice",
        param: "session.audio.output.voice",
        event_id: update.event_id,
      },
    });

    expect(await connecting).toMatchObject({
      code: "session_config_rejected",
      message: expect.stringContaining("Unknown voice"),
    });
  });

  it("rejects connect() when the socket closes before the session is acknowledged", async () => {
    const { server, session } = await createHarness({ acknowledgeSessionUpdate: false });
    const connecting = session.connect(CONNECT_CONFIG).catch((caught: unknown) => caught);

    await server.nextClientEvent("session.update");
    server.closeClient(1011, "boom");

    expect(await connecting).toMatchObject({ code: "closed_during_connect" });
  });

  it("refuses a second connect()", async () => {
    const { session } = await connectedHarness();

    await expect(session.connect(CONNECT_CONFIG)).rejects.toMatchObject({
      code: "already_connected",
    });
  });
});

describe("OpenAIRealtimeSession client events", () => {
  it("appends audio as base64 PCM16", async () => {
    const { server, session } = await connectedHarness();
    const pcm = Buffer.from([1, 0, 2, 0, 255, 127]);

    session.sendAudio(pcm);

    const append = await server.nextClientEvent("input_audio_buffer.append");
    expect(append.audio).toBe(pcm.toString("base64"));
  });

  it("creates system, assistant and function_call_output items", async () => {
    const { server, session } = await connectedHarness();

    session.createItem({ type: "message", role: "system", text: "Agent finished." });
    session.createItem({ type: "message", role: "assistant", text: "Working on it." });
    session.createItem({ type: "function_call_output", callId: "call_1", output: '{"ok":true}' });

    const items = [
      (await server.nextClientEvent("conversation.item.create")).item,
      (await server.nextClientEvent("conversation.item.create")).item,
      (await server.nextClientEvent("conversation.item.create")).item,
    ];
    expect(items).toEqual([
      {
        type: "message",
        role: "system",
        content: [{ type: "input_text", text: "Agent finished." }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Working on it." }],
      },
      { type: "function_call_output", call_id: "call_1", output: '{"ok":true}' },
    ]);
  });

  it("creates responses with and without per-response instructions", async () => {
    const { server, session } = await connectedHarness();

    session.createResponse();
    session.createResponse({ instructions: "Announce the permission request." });

    const bare = await server.nextClientEvent("response.create");
    const withInstructions = await server.nextClientEvent("response.create");
    expect(bare.response).toBeUndefined();
    expect(withInstructions.response).toEqual({ instructions: "Announce the permission request." });
  });

  it("cancels the active response", async () => {
    const { server, session } = await connectedHarness();

    session.cancelResponse();

    const cancel = await server.nextClientEvent("response.cancel");
    expect(cancel.event_id).toMatch(/^evt_\d+$/);
  });

  it("truncates an item at the acked audio position", async () => {
    const { server, session } = await connectedHarness();

    session.truncate("item_9", 1234.8);

    const truncate = await server.nextClientEvent("conversation.item.truncate");
    expect(truncate).toMatchObject({ item_id: "item_9", content_index: 0, audio_end_ms: 1234 });
  });

  it("gives every client event a distinct event_id", async () => {
    const { server, session } = await connectedHarness();

    session.sendAudio(Buffer.alloc(4));
    session.createResponse();
    session.truncate("item_1", 0);

    const ids = [
      (await server.nextClientEvent("input_audio_buffer.append")).event_id,
      (await server.nextClientEvent("response.create")).event_id,
      (await server.nextClientEvent("conversation.item.truncate")).event_id,
      (await server.nextClientEvent("session.update")).event_id,
    ];
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) {
      expect(id).toMatch(/^evt_\d+$/);
    }
  });

  it("throws not_connected for control events before connect and after close", async () => {
    const { session } = await createHarness();
    expect(() => session.createResponse()).toThrowError(
      expect.objectContaining({ code: "not_connected" }),
    );

    const connected = await connectedHarness();
    const closed = waitForEvent(connected.session, "closed");
    connected.session.close();
    await closed;

    expect(() => connected.session.truncate("item_1", 10)).toThrowError(
      expect.objectContaining({ code: "not_connected" }),
    );
    expect(() => connected.session.cancelResponse()).toThrowError(
      expect.objectContaining({ code: "not_connected" }),
    );
    expect(() => connected.session.sendAudio(Buffer.alloc(2))).not.toThrow();
  });
});

describe("OpenAIRealtimeSession server events", () => {
  it("maps speech boundaries and transcripts", async () => {
    const { server, session, events } = await connectedHarness();
    const transcript = waitForEvent(session, "outputTranscript");

    server.sendEvent({
      type: "input_audio_buffer.speech_started",
      event_id: "s1",
      item_id: "u1",
      audio_start_ms: 10,
    });
    server.sendEvent({
      type: "input_audio_buffer.speech_stopped",
      event_id: "s2",
      item_id: "u1",
      audio_end_ms: 900,
    });
    server.sendEvent({
      type: "conversation.item.input_audio_transcription.completed",
      event_id: "s3",
      item_id: "u1",
      content_index: 0,
      transcript: "run the tests",
    });
    server.sendEvent({
      type: "response.output_audio_transcript.done",
      event_id: "s4",
      response_id: "r1",
      item_id: "a1",
      output_index: 0,
      content_index: 0,
      transcript: "Running them now.",
    });
    await transcript;

    expect(events).toEqual([
      { type: "speechStarted", itemId: "u1" },
      { type: "speechStopped", itemId: "u1" },
      { type: "inputTranscript", itemId: "u1", text: "run the tests" },
      { type: "outputTranscript", itemId: "a1", text: "Running them now." },
    ]);
  });

  it("decodes audio deltas into PCM16 buffers", async () => {
    const { server, session } = await connectedHarness();
    const audio = waitForEvent(session, "audio");
    const pcm = Buffer.from([0, 1, 2, 3, 4, 5]);

    server.sendEvent({
      type: "response.output_audio.delta",
      event_id: "s1",
      response_id: "r1",
      item_id: "a1",
      output_index: 0,
      content_index: 0,
      delta: pcm.toString("base64"),
    });

    expect(await audio).toEqual({ type: "audio", itemId: "a1", responseId: "r1", pcm24k: pcm });
  });

  it("maps response.created and each response.done status", async () => {
    const { server, session, events } = await connectedHarness();
    const lastDone = new Promise<void>((resolve) => {
      let seen = 0;
      session.onEvent((event) => {
        if (event.type === "responseDone" && ++seen === 4) {
          resolve();
        }
      });
    });

    server.sendEvent({
      type: "response.created",
      event_id: "s0",
      response: { id: "r1", status: "in_progress" },
    });
    for (const [id, status] of [
      ["r1", "completed"],
      ["r2", "cancelled"],
      ["r3", "failed"],
      ["r4", "incomplete"],
    ]) {
      server.sendEvent({
        type: "response.done",
        event_id: `d_${id}`,
        response: { id, status, output: [] },
      });
    }
    await lastDone;

    expect(events).toEqual([
      { type: "responseCreated", responseId: "r1" },
      { type: "responseDone", responseId: "r1", status: "completed" },
      { type: "responseDone", responseId: "r2", status: "cancelled" },
      { type: "responseDone", responseId: "r3", status: "failed" },
      { type: "responseDone", responseId: "r4", status: "incomplete" },
    ]);
  });

  it("emits each function call once, after responseDone, even if response.done repeats", async () => {
    const { server, session, events } = await connectedHarness();
    const doneWithCall = {
      type: "response.done",
      event_id: "d1",
      response: {
        id: "r1",
        status: "completed",
        output: [
          { type: "message", id: "m1", content: [] },
          {
            type: "function_call",
            id: "fc1",
            call_id: "call_1",
            name: "ask_agent",
            arguments: '{"request":"run the tests"}',
            status: "completed",
          },
          {
            type: "function_call",
            id: "fc2",
            call_id: "call_2",
            name: "wait_for_user",
            arguments: "",
          },
        ],
      },
    };
    const sentinelDone = waitForResponseDone(session, "r_sentinel");

    server.sendEvent(doneWithCall);
    server.sendEvent({ ...doneWithCall, event_id: "d2" });
    server.sendEvent({
      type: "response.done",
      event_id: "d3",
      response: { id: "r_sentinel", status: "completed", output: [] },
    });
    await sentinelDone;

    const toolCalls = events.filter((event) => event.type === "toolCall");
    expect(toolCalls).toEqual([
      {
        type: "toolCall",
        callId: "call_1",
        name: "ask_agent",
        args: { request: "run the tests" },
        rawArgs: '{"request":"run the tests"}',
      },
      { type: "toolCall", callId: "call_2", name: "wait_for_user", args: {}, rawArgs: "" },
    ]);
    expect(events.map((event) => event.type)).toEqual([
      "responseDone",
      "toolCall",
      "toolCall",
      "responseDone",
      "responseDone",
    ]);
  });

  it("reports unparseable tool arguments as null args with the raw text", async () => {
    const { server, session } = await connectedHarness();
    const toolCall = waitForEvent(session, "toolCall");

    server.sendEvent({
      type: "response.done",
      event_id: "d1",
      response: {
        id: "r1",
        status: "completed",
        output: [
          { type: "function_call", call_id: "call_1", name: "ask_agent", arguments: "{oops" },
        ],
      },
    });

    expect(await toolCall).toMatchObject({ args: null, rawArgs: "{oops" });
  });
});

describe("OpenAIRealtimeSession errors and close", () => {
  it("keeps the session open after a recoverable error and correlates it by event_id", async () => {
    const { server, session } = await connectedHarness();
    const error = waitForEvent(session, "error");
    session.truncate("item_gone", 100);
    const truncate = await server.nextClientEvent("conversation.item.truncate");

    server.sendEvent({
      type: "error",
      event_id: "s1",
      error: {
        type: "invalid_request_error",
        code: "item_truncate_invalid_item_id",
        message: "Item not found",
        param: null,
        event_id: truncate.event_id,
      },
    });

    expect(await error).toEqual({
      type: "error",
      recoverable: true,
      code: "item_truncate_invalid_item_id",
      message: "Item not found",
      clientEventType: "conversation.item.truncate",
    });
    session.sendAudio(Buffer.alloc(4));
    await server.nextClientEvent("input_audio_buffer.append");
  });

  it("treats response.create during an active response as a recoverable error", async () => {
    const { server, session } = await connectedHarness();
    const error = waitForEvent(session, "error");
    session.createResponse();
    const create = await server.nextClientEvent("response.create");

    server.sendEvent({
      type: "error",
      event_id: "s1",
      error: {
        type: "invalid_request_error",
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: resp_1.",
        param: null,
        event_id: create.event_id,
      },
    });

    expect(await error).toMatchObject({
      recoverable: true,
      code: "conversation_already_has_active_response",
      clientEventType: "response.create",
    });
  });

  it("reports an uncorrelated error with a null clientEventType", async () => {
    const { server, session } = await connectedHarness();
    const error = waitForEvent(session, "error");

    server.sendEvent({
      type: "error",
      event_id: "s1",
      error: { type: "server_error", code: null, message: "hiccup", event_id: null },
    });

    expect(await error).toMatchObject({
      recoverable: true,
      code: "server_error",
      clientEventType: null,
    });
  });

  it("treats a fatal error code as non-recoverable and closes the socket", async () => {
    const { server, session, events } = await connectedHarness();
    const closed = waitForEvent(session, "closed");

    server.sendEvent({
      type: "error",
      event_id: "s1",
      error: { type: "insufficient_quota", code: "credit_balance_exhausted", message: "No quota" },
    });
    await closed;

    expect(events.map((event) => event.type)).toEqual(["error", "closed"]);
    expect(events[0]).toMatchObject({ recoverable: false, code: "credit_balance_exhausted" });
  });

  it("treats a later session.update failure as fatal", async () => {
    const { server, session } = await connectedHarness();
    const error = waitForEvent(session, "error");
    const closed = waitForEvent(session, "closed");
    // The connect-time session.update is evt_1 and already acknowledged; a second one is not
    // part of the seam, so correlate against the tracked id directly.
    const update = server.received.find((event) => event.type === "session.update");

    server.sendEvent({
      type: "error",
      event_id: "s1",
      error: {
        type: "invalid_request_error",
        code: "invalid_value",
        message: "bad",
        event_id: update?.event_id,
      },
    });

    expect(await error).toMatchObject({ recoverable: false, clientEventType: "session.update" });
    await closed;
  });

  it("reports malformed frames as recoverable errors", async () => {
    const { server, session } = await connectedHarness();
    const error = waitForEvent(session, "error");

    server.sendEvent({ type: "response.output_audio.delta", event_id: "s1", delta: 5 });

    expect(await error).toMatchObject({ recoverable: true, code: "malformed_vendor_event" });
  });

  it("emits closed once with the server's close code", async () => {
    const { server, session, events } = await connectedHarness();
    const closed = waitForEvent(session, "closed");

    server.closeClient(4001, "session cap");
    await closed;
    session.close();

    expect(events).toEqual([
      { type: "closed", code: 4001, reason: "session cap", byClient: false },
    ]);
  });

  it("marks a local close() as byClient and is idempotent", async () => {
    const { session, events } = await connectedHarness();
    const closed = waitForEvent(session, "closed");

    session.close();
    session.close();
    await closed;

    expect(events).toEqual([{ type: "closed", code: 1000, reason: "", byClient: true }]);
  });

  it("isolates a throwing listener from other listeners", async () => {
    const { server, session } = await connectedHarness();
    session.onEvent(() => {
      throw new Error("listener bug");
    });
    const started = waitForEvent(session, "speechStarted");

    server.sendEvent({ type: "input_audio_buffer.speech_started", event_id: "s1", item_id: "u1" });

    expect(await started).toEqual({ type: "speechStarted", itemId: "u1" });
  });
});
