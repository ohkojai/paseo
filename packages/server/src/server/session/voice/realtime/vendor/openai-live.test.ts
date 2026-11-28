import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import {
  startFakeOpenAILiveServer,
  type FakeLiveServer,
  type FakeLiveServerOptions,
} from "../test-utils/fake-openai-live-server.js";
import {
  LIVE_MAX_APPEND_CHARS,
  LIVE_MAX_APPEND_ESTIMATED_TOKENS,
  LIVE_MAX_INITIAL_ITEMS,
  estimateAppendTokens,
  OpenAILiveSession,
  type OpenAILiveSessionOptions,
} from "./openai-live.js";
import {
  LiveVendorError,
  type LiveVendorConnectConfig,
  type LiveVendorEvent,
} from "./live-vendor.js";

const logger = pino({ level: "silent" });

const CONNECT_CONFIG: LiveVendorConnectConfig = {
  model: "gpt-live-1.1",
  instructions: "You are the voice of the user's coding agent.",
  voice: "marin",
  initialInput: [],
  audioFormat: { encoding: "pcm16", sampleRateHz: 24000 },
  delegation: { type: "client" },
};

interface Harness {
  server: FakeLiveServer;
  session: OpenAILiveSession;
  events: LiveVendorEvent[];
}

const cleanups: Array<() => Promise<unknown> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function createHarness(
  serverOptions: FakeLiveServerOptions = {},
  sessionOptions: Partial<OpenAILiveSessionOptions> = {},
): Promise<Harness> {
  const server = await startFakeOpenAILiveServer(serverOptions);
  cleanups.push(() => server.close());
  const session = new OpenAILiveSession({
    apiKey: "sk-test-key",
    baseUrl: server.baseUrl,
    logger,
    ...sessionOptions,
  });
  cleanups.push(() => session.close());
  const events: LiveVendorEvent[] = [];
  session.onEvent((event) => events.push(event));
  return { server, session, events };
}

async function connectedHarness(config: LiveVendorConnectConfig = CONNECT_CONFIG) {
  const harness = await createHarness();
  await harness.session.connect(config);
  return harness;
}

function waitForEvent<T extends LiveVendorEvent["type"]>(
  session: OpenAILiveSession,
  type: T,
): Promise<Extract<LiveVendorEvent, { type: T }>> {
  return new Promise((resolve) => {
    const unsubscribe = session.onEvent((event) => {
      if (event.type === type) {
        unsubscribe();
        resolve(event as Extract<LiveVendorEvent, { type: T }>);
      }
    });
  });
}

function untilCount(harness: Harness, type: LiveVendorEvent["type"], count: number): Promise<void> {
  return new Promise((resolve) => {
    const check = (): boolean => {
      if (harness.events.filter((event) => event.type === type).length >= count) {
        resolve();
        return true;
      }
      return false;
    };
    if (!check()) {
      const unsubscribe = harness.session.onEvent(() => {
        if (check()) {
          unsubscribe();
        }
      });
    }
  });
}

async function rejection(promise: Promise<unknown>): Promise<LiveVendorError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof LiveVendorError) {
      return error;
    }
    throw error;
  }
  throw new Error("Expected the promise to reject");
}

function pcm(bytes: number): Buffer {
  return Buffer.from(Array.from({ length: bytes }, (_, index) => index % 251));
}

describe("OpenAILiveSession connect", () => {
  it("sends session.start with Bearer auth and no query string, and resolves on session.started", async () => {
    const { server, session, events } = await createHarness();
    await session.connect({
      ...CONNECT_CONFIG,
      delegation: { type: "client", acknowledgementDelayMs: 800 },
    });

    expect(server.upgradeRequests).toHaveLength(1);
    expect(server.upgradeRequests[0].url).toBe("/v1/live/sessions");
    expect(server.upgradeRequests[0].headers.authorization).toBe("Bearer sk-test-key");
    const start = await server.nextClientEvent("session.start");
    expect(start.session).toEqual({
      model: "gpt-live-1.1",
      instructions: CONNECT_CONFIG.instructions,
      audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
      delegation: { type: "client", acknowledgement_delay_ms: 800 },
    });
    expect(typeof start.event_id).toBe("string");
    expect(events).toEqual([
      { type: "started", sessionId: "live_fake_1", expiresAt: 1788307200 * 1000 },
    ]);
  });

  it("converts initial items to message items with the right text part types", async () => {
    const { server, session } = await createHarness();
    await session.connect({
      ...CONNECT_CONFIG,
      initialInput: [
        { role: "developer", text: "Agent is idle." },
        { role: "user", text: "Run the tests." },
        { role: "assistant", text: "Running them." },
      ],
    });
    const start = await server.nextClientEvent("session.start");
    const input = (start.session as { input: unknown }).input;
    expect(input).toEqual([
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "Agent is idle." }],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Run the tests." }] },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Running them." }],
      },
    ]);
  });

  it("rejects more initial items than the vendor accepts without opening a socket", async () => {
    const { server, session } = await createHarness();
    const initialInput = Array.from({ length: LIVE_MAX_INITIAL_ITEMS + 1 }, () => ({
      role: "user" as const,
      text: "hi",
    }));
    const error = await rejection(session.connect({ ...CONNECT_CONFIG, initialInput }));
    expect(error.code).toBe("session_config_rejected");
    expect(server.upgradeRequests).toHaveLength(0);
  });

  it("accepts exactly the maximum number of initial items", async () => {
    const { server, session } = await createHarness();
    const initialInput = Array.from({ length: LIVE_MAX_INITIAL_ITEMS }, () => ({
      role: "user" as const,
      text: "hi",
    }));
    await session.connect({ ...CONNECT_CONFIG, initialInput });
    const start = await server.nextClientEvent("session.start");
    expect((start.session as { input: unknown[] }).input).toHaveLength(LIVE_MAX_INITIAL_ITEMS);
  });

  it("rejects a second connect call", async () => {
    const { session } = await connectedHarness();
    const error = await rejection(session.connect(CONNECT_CONFIG));
    expect(error.code).toBe("already_connected");
  });

  it("rejects with connect_timeout when session.started never arrives", async () => {
    const { session } = await createHarness({ autoStart: false }, { connectTimeoutMs: 30 });
    const error = await rejection(session.connect(CONNECT_CONFIG));
    expect(error.code).toBe("connect_timeout");
  });

  it("rejects with session_config_rejected when an error answers session.start", async () => {
    const { server, session } = await createHarness({ autoStart: false });
    const connecting = rejection(session.connect(CONNECT_CONFIG));
    const start = await server.nextClientEvent("session.start");
    server.sendError({
      type: "invalid_request_error",
      code: "unknown_parameter",
      message: "Unknown parameter",
      clientEventId: start.event_id,
    });
    const error = await connecting;
    expect(error.code).toBe("session_config_rejected");
    expect(error.message).toContain("Unknown parameter");
  });

  it("rejects with session_config_rejected for an uncorrelated error before session.started", async () => {
    const { server, session } = await createHarness({ autoStart: false });
    const connecting = rejection(session.connect(CONNECT_CONFIG));
    await server.nextClientEvent("session.start");
    server.sendError({
      type: "invalid_request_error",
      code: "unknown_parameter",
      message: "Unknown parameter: 'session.tools'.",
    });
    const error = await connecting;
    expect(error.code).toBe("session_config_rejected");
    expect(error.message).toContain("session.tools");
  });

  it("rejects with auth_failed on an in-band invalid key error before session.started", async () => {
    const { server, session } = await createHarness({ autoStart: false });
    const connecting = rejection(session.connect(CONNECT_CONFIG));
    await server.nextClientEvent("session.start");
    server.sendError({
      type: "invalid_request_error",
      code: "invalid_api_key",
      message: "Incorrect API key provided",
    });
    expect((await connecting).code).toBe("auth_failed");
  });

  it("rejects with quota_exhausted on an in-band quota error before session.started", async () => {
    const { server, session } = await createHarness({ autoStart: false });
    const connecting = rejection(session.connect(CONNECT_CONFIG));
    await server.nextClientEvent("session.start");
    server.sendError({
      type: "insufficient_quota",
      code: "credit_balance_exhausted",
      message: "You exceeded your current quota",
    });
    expect((await connecting).code).toBe("quota_exhausted");
  });

  it("classifies upgrade failures by HTTP status", async () => {
    const unauthorized = await createHarness({ rejectUpgrade: { status: 401 } });
    const authError = await rejection(unauthorized.session.connect(CONNECT_CONFIG));
    expect(authError.code).toBe("auth_failed");
    expect(authError.httpStatus).toBe(401);
    expect(unauthorized.events).toEqual([]);

    const limited = await createHarness({
      rejectUpgrade: { status: 429, headers: { "Retry-After": "7" } },
    });
    const limitedError = await rejection(limited.session.connect(CONNECT_CONFIG));
    expect(limitedError.code).toBe("rate_limited");
    expect(limitedError.retryAfterMs).toBe(7000);
  });

  it("rejects with closed_during_connect when the socket closes before session.started", async () => {
    const { server, session } = await createHarness({ autoStart: false });
    const connecting = rejection(session.connect(CONNECT_CONFIG));
    await server.nextClientEvent("session.start");
    server.closeClient(1013, "try again later");
    expect((await connecting).code).toBe("closed_during_connect");
  });
});

describe("OpenAILiveSession audio", () => {
  it("sends audio as base64 append events without waiting for an acknowledgement", async () => {
    const { server, session } = await connectedHarness();
    const chunk = pcm(4800);
    session.sendAudio(chunk);
    const append = await server.nextClientEvent("session.input_audio.append");
    expect(Buffer.from(append.audio as string, "base64").equals(chunk)).toBe(true);
    expect(append.event_id).toBeUndefined();
  });

  it("carries an odd trailing byte into the next chunk so every append has whole samples", async () => {
    const { server, session } = await connectedHarness();
    session.sendAudio(Buffer.from([1, 2, 3]));
    session.sendAudio(Buffer.from([4, 5, 6, 7]));
    const first = await server.nextClientEvent("session.input_audio.append");
    const second = await server.nextClientEvent("session.input_audio.append");
    expect(Buffer.from(first.audio as string, "base64")).toEqual(Buffer.from([1, 2]));
    expect(Buffer.from(second.audio as string, "base64")).toEqual(Buffer.from([3, 4, 5, 6]));
  });

  it("does not send an empty append for a lone byte", async () => {
    const { server, session } = await connectedHarness();
    session.sendAudio(Buffer.from([9]));
    session.sendAudio(Buffer.from([8]));
    const only = await server.nextClientEvent("session.input_audio.append");
    expect(Buffer.from(only.audio as string, "base64")).toEqual(Buffer.from([9, 8]));
    expect(
      server.received.filter((event) => event.type === "session.input_audio.append"),
    ).toHaveLength(1);
  });

  it("drops audio before the session started and after close was requested", async () => {
    const { server, session } = await createHarness();
    session.sendAudio(pcm(100));
    await session.connect(CONNECT_CONFIG);
    await session.close();
    session.sendAudio(pcm(100));
    expect(server.received.filter((event) => event.type === "session.input_audio.append")).toEqual(
      [],
    );
  });

  it("emits output audio as PCM buffers in delivery order", async () => {
    const harness = await connectedHarness();
    const first = pcm(960);
    harness.server.sendOutputAudio(first);
    harness.server.sendOutputAudio(pcm(480));
    await untilCount(harness, "audio", 2);
    const audio = harness.events.filter((event) => event.type === "audio");
    expect(audio.map((event) => event.pcm24k.length)).toEqual([960, 480]);
    expect(audio[0].pcm24k.equals(first)).toBe(true);
  });

  it("carries an odd trailing output byte into the next delta", async () => {
    const harness = await connectedHarness();
    harness.server.sendOutputAudio(Buffer.from([1, 2, 3]));
    harness.server.sendOutputAudio(Buffer.from([4, 5]));
    await untilCount(harness, "audio", 2);
    const audio = harness.events.filter((event) => event.type === "audio");
    expect(audio.map((event) => Array.from(event.pcm24k))).toEqual([
      [1, 2],
      [3, 4],
    ]);
  });
});

describe("OpenAILiveSession server events", () => {
  it("maps transcript deltas with their timeline positions", async () => {
    const { server, session } = await connectedHarness();
    const user = waitForEvent(session, "userTranscript");
    server.sendInputTranscript("Please run", 1200, 1900);
    expect(await user).toEqual({
      type: "userTranscript",
      delta: "Please run",
      startMs: 1200,
      endMs: 1900,
    });
    const assistant = waitForEvent(session, "assistantTranscript");
    server.sendOutputTranscript("On it.", 2500, 3100);
    expect(await assistant).toEqual({
      type: "assistantTranscript",
      delta: "On it.",
      startMs: 2500,
      endMs: 3100,
    });
  });

  it("maps delegation.created to delegationRequested", async () => {
    const { server, session } = await connectedHarness();
    const requested = waitForEvent(session, "delegationRequested");
    server.sendDelegationCreated("del_1", 3600);
    expect(await requested).toEqual({ type: "delegationRequested", id: "del_1", offsetMs: 3600 });
  });

  it("maps usage updates, with and without a context window", async () => {
    const { server, session } = await connectedHarness();
    const first = waitForEvent(session, "usage");
    server.sendEvent({
      type: "session.usage.updated",
      usage: { seconds: 32 },
      context_window: { usage_ratio: 0.12 },
    });
    expect(await first).toEqual({ type: "usage", seconds: 32, contextRatio: 0.12 });
    const second = waitForEvent(session, "usage");
    server.sendEvent({ type: "session.usage.updated", usage: { seconds: 33 } });
    expect(await second).toEqual({ type: "usage", seconds: 33, contextRatio: null });
  });

  it("ignores unknown and informational event types", async () => {
    const harness = await connectedHarness();
    harness.server.sendEvent({ type: "session.something_new", payload: { a: 1 } });
    harness.server.sendEvent({ type: "info", code: "notice", message: "fyi" });
    harness.server.sendDelegationCreated("del_2", 10);
    await untilCount(harness, "delegationRequested", 1);
    expect(harness.events.map((event) => event.type)).toEqual(["started", "delegationRequested"]);
  });

  it("reports a malformed known event as a recoverable error", async () => {
    const { server, session } = await connectedHarness();
    const failure = waitForEvent(session, "error");
    server.sendEvent({ type: "session.input_transcript.delta", delta: 5 });
    const event = await failure;
    expect(event.recoverable).toBe(true);
    expect(event.code).toBe("malformed_vendor_event");
  });
});

describe("OpenAILiveSession appends", () => {
  it("sends say, note and guide on their events with the delegation id", async () => {
    const { server, session } = await connectedHarness();
    session.say("Agent finished: all 42 tests passed.", "del_1");
    session.note("The agent is editing three files.", "del_1");
    session.guide("Stop talking and wait for the user.");

    const say = await server.nextClientEvent("session.commentary.append");
    const note = await server.nextClientEvent("session.thinking.append");
    const guide = await server.nextClientEvent("session.instructions.append");
    expect(say).toMatchObject({
      delegation_id: "del_1",
      content: "Agent finished: all 42 tests passed.",
    });
    expect(note).toMatchObject({
      delegation_id: "del_1",
      content: "The agent is editing three files.",
    });
    expect(guide).toMatchObject({
      delegation_id: null,
      content: "Stop talking and wait for the user.",
    });
  });

  it("sends a null delegation id for general context and keeps empty notes", async () => {
    const { server, session } = await connectedHarness();
    session.say("General update.", null);
    session.note("", "del_9");
    expect(await server.nextClientEvent("session.commentary.append")).toMatchObject({
      delegation_id: null,
    });
    expect(await server.nextClientEvent("session.thinking.append")).toMatchObject({
      delegation_id: "del_9",
      content: "",
    });
  });

  it("maps each append acknowledgement to its kind and timeline range", async () => {
    const harness = await connectedHarness();
    harness.session.say("a", null);
    harness.session.note("b", null);
    harness.session.guide("c");
    await untilCount(harness, "ack", 3);
    const acks = harness.events.filter((event) => event.type === "ack");
    expect(acks.map((event) => event.kind)).toEqual(["say", "note", "guide"]);
    expect(acks[0].endMs).toBeGreaterThan(acks[0].startMs);
  });

  it("truncates overlong text with an ellipsis within the character budget", async () => {
    const { server, session } = await connectedHarness();
    session.say("word ".repeat(1000), "del_1");
    const sent = await server.nextClientEvent("session.commentary.append");
    const content = sent.content as string;
    expect(content.length).toBeLessThanOrEqual(LIVE_MAX_APPEND_CHARS);
    expect(content.endsWith("…")).toBe(true);
    expect(content.startsWith("word word")).toBe(true);
  });

  it("truncates dense identifier text by estimated tokens, well below the character cap", async () => {
    const { server, session } = await connectedHarness();
    const dense = "src/app/a9f3c/b71e2d.ts:0x3fa91c2e;id=7c9e41ab-55d0-4b8e;".repeat(32);
    expect(dense.length).toBeGreaterThan(1700);
    session.note(dense, "del_1");
    const sent = await server.nextClientEvent("session.thinking.append");
    const content = sent.content as string;
    expect(content.length).toBeLessThan(dense.length / 2);
    expect(estimateAppendTokens(content)).toBeLessThanOrEqual(LIVE_MAX_APPEND_ESTIMATED_TOKENS);
    expect(content.endsWith("…")).toBe(true);
    expect(dense.startsWith(content.slice(0, -1))).toBe(true);
  });

  it("keeps a 1,200 character summary of ordinary prose intact", async () => {
    const { server, session } = await connectedHarness();
    const summary = "The agent finished the refactor and all tests are green. ".repeat(21).trim();
    session.say(summary, "del_1");
    const sent = await server.nextClientEvent("session.commentary.append");
    expect(sent.content).toBe(summary);
  });

  it("leaves text at the budget untouched", async () => {
    const { server, session } = await connectedHarness();
    const exact = "x".repeat(LIVE_MAX_APPEND_CHARS);
    session.note(exact, null);
    const sent = await server.nextClientEvent("session.thinking.append");
    expect(sent.content).toBe(exact);
  });

  it("throws not_connected before the session started and after close", async () => {
    const { session } = await createHarness();
    expect(() => session.say("hi", null)).toThrowError(
      expect.objectContaining({ code: "not_connected" }),
    );
    await session.connect(CONNECT_CONFIG);
    await session.close();
    expect(() => session.guide("hi")).toThrowError(
      expect.objectContaining({ code: "not_connected" }),
    );
  });
});

describe("OpenAILiveSession errors", () => {
  it("correlates a recoverable error to the client event type by event id", async () => {
    const { server, session } = await connectedHarness();
    session.say("hi", "del_unknown");
    const sent = await server.nextClientEvent("session.commentary.append");
    const failure = waitForEvent(session, "error");
    server.sendError({
      type: "invalid_request_error",
      code: "unknown_delegation",
      message: "Unknown delegation",
      clientEventId: sent.event_id,
    });
    expect(await failure).toEqual({
      type: "error",
      recoverable: true,
      code: "unknown_delegation",
      message: "Unknown delegation",
      clientEventType: "session.commentary.append",
    });
  });

  it("treats an uncorrelated unknown error as recoverable", async () => {
    const { server, session } = await connectedHarness();
    const failure = waitForEvent(session, "error");
    server.sendError({ type: "server_error", code: "hiccup", message: "oops" });
    const event = await failure;
    expect(event.recoverable).toBe(true);
    expect(event.clientEventType).toBeNull();
  });

  it("treats auth and quota errors after start as fatal and ends the session", async () => {
    const { server, session, events } = await connectedHarness();
    const closed = waitForEvent(session, "closed");
    server.sendError({
      type: "insufficient_quota",
      code: "credit_balance_exhausted",
      message: "out of credit",
    });
    const event = await closed;
    const error = events.find((candidate) => candidate.type === "error");
    expect(error).toMatchObject({ recoverable: false, code: "credit_balance_exhausted" });
    expect(event).toMatchObject({ reason: "connection_lost", usageSeconds: null, byClient: false });
  });
});

describe("OpenAILiveSession close", () => {
  it("sends session.close and resolves with the final usage seconds", async () => {
    const { server, session, events } = await connectedHarness();
    const seconds = await session.close();
    expect(seconds).toBe(7);
    expect(server.received.some((event) => event.type === "session.close")).toBe(true);
    expect(events.filter((event) => event.type === "closed")).toEqual([
      { type: "closed", reason: "close_requested", usageSeconds: 7, byClient: true },
    ]);
  });

  it("is idempotent and emits closed once", async () => {
    const { session, events } = await connectedHarness();
    expect(await session.close()).toBe(7);
    expect(await session.close()).toBeNull();
    expect(events.filter((event) => event.type === "closed")).toHaveLength(1);
  });

  it("resolves null and reports unconfirmed usage when session.closed never arrives", async () => {
    const { session, events } = await createHarness({ autoClose: false }, { closeTimeoutMs: 30 });
    await session.connect(CONNECT_CONFIG);
    expect(await session.close()).toBeNull();
    expect(events.filter((event) => event.type === "closed")).toEqual([
      { type: "closed", reason: "close_requested", usageSeconds: null, byClient: true },
    ]);
  });

  it("resolves null when the socket drops while waiting for session.closed", async () => {
    const { server, session, events } = await createHarness({ autoClose: false });
    await session.connect(CONNECT_CONFIG);
    const closing = session.close();
    await server.nextClientEvent("session.close");
    server.terminateClient();
    expect(await closing).toBeNull();
    expect(events.filter((event) => event.type === "closed")).toEqual([
      { type: "closed", reason: "connection_lost", usageSeconds: null, byClient: true },
    ]);
  });

  it("does nothing before connect", async () => {
    const { session, events } = await createHarness();
    expect(await session.close()).toBeNull();
    expect(events).toEqual([]);
  });

  it("reports a server-initiated session.closed with its reason and usage", async () => {
    const { server, session } = await connectedHarness();
    const closed = waitForEvent(session, "closed");
    server.sendClosed("expired", 3601);
    expect(await closed).toEqual({
      type: "closed",
      reason: "expired",
      usageSeconds: 3601,
      byClient: false,
    });
  });

  it("maps an unrecognized close reason to unknown", async () => {
    const { server, session } = await connectedHarness();
    const closed = waitForEvent(session, "closed");
    server.sendClosed("brand_new_reason", 1);
    expect((await closed).reason).toBe("unknown");
  });

  it("reports a socket close without session.closed as connection_lost", async () => {
    const { server, session } = await connectedHarness();
    const closed = waitForEvent(session, "closed");
    server.terminateClient();
    expect(await closed).toEqual({
      type: "closed",
      reason: "connection_lost",
      usageSeconds: null,
      byClient: false,
    });
  });
});
