import { describe, expect, it } from "vitest";
import {
  BRIDGE_FLUSH_TICK_MS,
  ROTATION_AFTER_MS,
  ROTATION_QUIET_WAIT_MS,
  VAD_RESPONSE_GRACE_MS,
} from "./realtime-voice-session.js";
import { FakeRealtimeVendorSession } from "./test-utils/fake-vendor-session.js";
import {
  MINUTE,
  SECOND,
  audioDelta,
  audioOutputs,
  createHarness,
  inputTranscript,
  outputTranscript,
  permissionRequested,
  responseCreated,
  responseDone,
  speakReply,
  speechStarted,
  speechStopped,
  toolCall,
  turnCompleted,
  vendorError,
  voiceStates,
  type Harness,
  type HarnessOptions,
} from "./test-utils/realtime-voice-harness.js";
import { RealtimeVendorError } from "./vendor/realtime-vendor.js";

async function startedHarness(options: HarnessOptions = {}): Promise<Harness> {
  const h = createHarness(options);
  await h.start();
  return h;
}

function failingSession(error: RealtimeVendorError = connectFailure()): FakeRealtimeVendorSession {
  return new FakeRealtimeVendorSession(error);
}

function connectFailure(): RealtimeVendorError {
  return new RealtimeVendorError("connect_failed", "refused");
}

/** Advances time, then lets pending connection attempts finish. */
async function elapse(h: Harness, ms: number): Promise<void> {
  h.clock.advance(ms);
  await h.settle();
}

function acknowledgeAll(h: Harness): void {
  for (const chunk of audioOutputs(h.emitted)) {
    h.engine.handleAudioPlayed(chunk.id);
  }
}

describe("idle guard", () => {
  it("ends voice mode when nothing happens for idleTimeoutMs, and releases everything", async () => {
    const h = await startedHarness({ config: { idleTimeoutMs: 5 * MINUTE } });

    await elapse(h, 5 * MINUTE - 1);
    expect(h.ended).toEqual([]);
    await elapse(h, 1);

    expect(h.ended).toEqual([
      { code: "idle", message: "Voice mode ended after a period of inactivity." },
    ]);
    expect(h.vendor().closeCount).toBe(1);
    expect(h.clock.pendingTimerCount).toBe(0);
    expect(h.agentSubscriberCount()).toBe(0);
  });

  const touches: Array<[string, (h: Harness) => void]> = [
    ["user speech", (h) => h.vendorEvent(speechStarted("u1"))],
    ["a tool call", (h) => h.vendorEvent(toolCall("call-1", "wait_for_user"))],
    ["an agent event", (h) => h.agentEvent({ type: "turn_started", provider: "claude" })],
  ];

  it.each(touches)("is reset by %s", async (_name, touch) => {
    const h = await startedHarness({ config: { idleTimeoutMs: 5 * MINUTE } });

    await elapse(h, 4 * MINUTE);
    touch(h);
    await elapse(h, 4 * MINUTE);
    expect(h.ended).toEqual([]);
    await elapse(h, MINUTE + 1);

    expect(h.ended.map((reason) => reason.code)).toEqual(["idle"]);
  });
});

describe("session cap", () => {
  it("ends voice mode when maxSessionMs elapses", async () => {
    const h = await startedHarness({ config: { maxSessionMs: 10 * MINUTE } });

    await elapse(h, 10 * MINUTE - 1);
    expect(h.ended).toEqual([]);
    await elapse(h, 1);

    expect(h.ended.map((reason) => reason.code)).toEqual(["session_cap"]);
    expect(h.vendor().closeCount).toBe(1);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("counts the whole session, not time since the last rotation", async () => {
    const h = await startedHarness({ config: { maxSessionMs: 70 * MINUTE } });

    await elapse(h, ROTATION_AFTER_MS);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 15 * MINUTE - 1);
    expect(h.ended).toEqual([]);
    await elapse(h, 1);

    expect(h.ended.map((reason) => reason.code)).toEqual(["session_cap"]);
  });
});

describe("session rotation", () => {
  async function conversedHarness(): Promise<Harness> {
    const h = await startedHarness();
    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(inputTranscript("u1", "hi there"));
    speakReply(h, { responseId: "r1", itemId: "a1", text: "Hello!" });
    acknowledgeAll(h);
    return h;
  }

  it("moves to a new session at 55 minutes, seeded with context and the transcript tail", async () => {
    const h = await conversedHarness();
    const old = h.vendor();

    await elapse(h, ROTATION_AFTER_MS);

    expect(h.sessions).toHaveLength(2);
    expect(h.vendor().items).toEqual([
      expect.objectContaining({ type: "message", role: "system" }),
      { type: "message", role: "user", text: "hi there" },
      { type: "message", role: "assistant", text: "Hello!" },
    ]);
    expect(old.closeCount).toBe(1);
    expect(h.ended).toEqual([]);
    expect(h.sessions).toHaveLength(2);
  });

  it("routes input to the new session and ignores the old one's events afterwards", async () => {
    const h = await conversedHarness();
    const old = h.vendor();
    await elapse(h, ROTATION_AFTER_MS);

    const emittedBefore = h.emitted.length;
    h.engine.handleAudioChunk(Buffer.alloc(640, 1).toString("base64"), "audio/pcm;rate=16000");
    old.emit(speechStarted("late"));

    expect(old.audioSent).toEqual([]);
    expect(h.vendor().audioSent).toHaveLength(1);
    expect(h.emitted).toHaveLength(emittedBefore);
  });

  it("rotates again 55 minutes after the previous rotation", async () => {
    const h = await conversedHarness();

    await elapse(h, ROTATION_AFTER_MS);
    await elapse(h, ROTATION_AFTER_MS);

    expect(h.sessions).toHaveLength(3);
  });

  it("waits for the active response to finish", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));

    await elapse(h, ROTATION_AFTER_MS);
    await elapse(h, MINUTE);
    expect(h.sessions).toHaveLength(1);
    h.vendorEvent(responseDone("r1"));
    await h.settle();

    expect(h.sessions).toHaveLength(2);
  });

  it("waits for the client to finish playing what it was sent", async () => {
    const h = await startedHarness();
    speakReply(h, { responseId: "r1", itemId: "a1", text: "Long answer." });
    await elapse(h, ROTATION_AFTER_MS);
    expect(h.sessions).toHaveLength(1);

    acknowledgeAll(h);
    await h.settle();

    expect(h.sessions).toHaveLength(2);
  });

  it("waits while the user is speaking, and for the vendor's own reply grace after", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));
    await elapse(h, ROTATION_AFTER_MS);
    expect(h.sessions).toHaveLength(1);

    h.vendorEvent(speechStopped("u1"));
    await elapse(h, VAD_RESPONSE_GRACE_MS - 1);
    expect(h.sessions).toHaveLength(1);
    await elapse(h, 1);

    expect(h.sessions).toHaveLength(2);
  });

  it("rotates anyway once the quiet-moment window runs out", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));

    await elapse(h, ROTATION_AFTER_MS);
    await elapse(h, ROTATION_QUIET_WAIT_MS - 1);
    expect(h.sessions).toHaveLength(1);
    await elapse(h, 1);

    expect(h.sessions).toHaveLength(2);
    expect(h.ended).toEqual([]);
  });

  it("keeps the old session until the new one is ready, and retries a failed rotation", async () => {
    const h = await startedHarness();
    const old = h.vendor();
    h.queueSession(failingSession());

    await elapse(h, ROTATION_AFTER_MS);
    expect(old.closeCount).toBe(0);
    expect(old.isOpen).toBe(true);

    await elapse(h, SECOND);

    expect(h.sessions).toHaveLength(3);
    expect(old.closeCount).toBe(1);
    expect(h.vendor().isOpen).toBe(true);
    expect(h.ended).toEqual([]);
  });

  it("ends voice mode when rotation keeps failing", async () => {
    const h = await startedHarness();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      h.queueSession(failingSession());
    }

    await elapse(h, ROTATION_AFTER_MS);
    await elapse(h, SECOND);
    await elapse(h, 2 * SECOND);
    await elapse(h, 4 * SECOND);

    expect(h.ended.map((reason) => reason.code)).toEqual(["reconnect_failed"]);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("ends voice mode when the new session is refused for credentials", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession(new RealtimeVendorError("auth_failed", "bad key")));

    await elapse(h, ROTATION_AFTER_MS);

    expect(h.ended.map((reason) => reason.code)).toEqual(["auth_failed"]);
    expect(h.sessions).toHaveLength(2);
  });
});

describe("reconnect", () => {
  async function conversedHarness(): Promise<Harness> {
    const h = await startedHarness();
    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(inputTranscript("u1", "run the tests"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(audioDelta("a1", "r1", 100));
    h.vendorEvent(outputTranscript("a1", "Running them."));
    h.vendorEvent(responseDone("r1"));
    return h;
  }

  it("reconnects after the first backoff delay and re-seeds with the transcript tail", async () => {
    const h = await conversedHarness();

    h.vendor().drop();
    await elapse(h, 999);
    expect(h.sessions).toHaveLength(1);
    await elapse(h, 1);

    expect(h.sessions).toHaveLength(2);
    expect(h.vendor().items).toEqual([
      expect.objectContaining({ type: "message", role: "system" }),
      { type: "message", role: "user", text: "run the tests" },
      { type: "message", role: "assistant", text: "Running them." },
    ]);
    expect(h.ended).toEqual([]);
  });

  it("gives the new session what the bridge still owed, with the announcement budget", async () => {
    const h = await conversedHarness();
    for (const event of turnCompleted("t1", "Parser is faster.")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toHaveLength(1);
    h.vendorEvent(responseCreated("r2"));
    h.vendorEvent(responseDone("r2"));

    h.vendor().drop();
    await elapse(h, SECOND);

    expect(h.vendor().messageTexts.at(-1)).toContain("Parser is faster.");
    expect(h.vendor().responses).toHaveLength(1);
  });

  it("stops hearing the user and speaking while disconnected, and tells the client speech ended", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));
    const old = h.vendor();

    old.drop();
    h.engine.handleAudioChunk(Buffer.alloc(640, 1).toString("base64"), "audio/pcm;rate=16000");
    h.engine.handleAbort();

    expect(voiceStates(h.emitted)).toEqual([true, false]);
    expect(old.audioSent).toEqual([]);
  });

  it("backs off 1s, 2s, 4s and then ends voice mode", async () => {
    const h = await startedHarness();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      h.queueSession(failingSession());
    }

    h.vendor().drop();
    await elapse(h, SECOND);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 2 * SECOND - 1);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 1);
    expect(h.sessions).toHaveLength(3);
    await elapse(h, 4 * SECOND);
    expect(h.sessions).toHaveLength(4);
    await elapse(h, 10 * MINUTE);

    expect(h.ended.map((reason) => reason.code)).toEqual(["reconnect_failed"]);
    expect(h.sessions).toHaveLength(4);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("starts the backoff over after a connection stayed healthy for a minute", async () => {
    const h = await startedHarness();

    h.vendor().drop();
    await elapse(h, SECOND);
    await elapse(h, 61 * SECOND);
    h.vendor().drop();
    await elapse(h, 999);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 1);

    expect(h.sessions).toHaveLength(3);
  });

  it("does not reset the backoff for a connection that dropped quickly", async () => {
    const h = await startedHarness();

    h.vendor().drop();
    await elapse(h, SECOND);
    h.vendor().drop();
    await elapse(h, SECOND);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, SECOND);

    expect(h.sessions).toHaveLength(3);
  });

  it("honors the vendor's Retry-After on a rate-limited attempt", async () => {
    const h = await startedHarness();
    h.queueSession(
      failingSession(new RealtimeVendorError("rate_limited", "slow", { retryAfterMs: 7000 })),
    );

    h.vendor().drop();
    await elapse(h, SECOND);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 6999);
    expect(h.sessions).toHaveLength(2);
    await elapse(h, 1);

    expect(h.sessions).toHaveLength(3);
    expect(h.vendor().isOpen).toBe(true);
  });

  it.each([
    ["auth_failed", "auth_failed"],
    ["quota_exhausted", "quota_exhausted"],
    ["session_config_rejected", "session_config_rejected"],
  ] as const)("ends voice mode without retrying when the vendor reports %s", async (code) => {
    const h = await startedHarness();
    h.queueSession(failingSession(new RealtimeVendorError(code, "refused")));

    h.vendor().drop();
    await elapse(h, SECOND);
    await elapse(h, 10 * MINUTE);

    expect(h.ended.map((reason) => reason.code)).toEqual([code]);
    expect(h.sessions).toHaveLength(2);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("treats a failing context source as a failed attempt: bounded retries, then it ends", async () => {
    const h = await startedHarness();
    h.vendor().drop();
    Object.defineProperty(h.context, "title", {
      get() {
        throw new Error("agent not found");
      },
    });

    await elapse(h, SECOND);
    expect(h.ended).toEqual([]);
    await elapse(h, 2 * SECOND);
    expect(h.ended).toEqual([]);
    await elapse(h, 4 * SECOND);

    expect(h.ended.map((reason) => reason.code)).toEqual(["reconnect_failed"]);
    expect(h.sessions).toHaveLength(1);
  });
});

describe("vendor error loop guard", () => {
  it("keeps the session through five errors in 30 seconds and ends on the sixth", async () => {
    const h = await startedHarness();

    for (let count = 0; count < 5; count += 1) {
      h.vendorEvent(vendorError("conversation_already_has_active_response", "response.create"));
    }
    expect(h.ended).toEqual([]);
    h.vendorEvent(vendorError("conversation_already_has_active_response", "response.create"));

    expect(h.ended.map((reason) => reason.code)).toEqual(["error_burst"]);
    expect(h.vendor().closeCount).toBe(1);
  });

  it("forgets errors older than the window", async () => {
    const h = await startedHarness();

    for (let count = 0; count < 5; count += 1) {
      h.vendorEvent(vendorError("invalid_request_error"));
    }
    await elapse(h, 31 * SECOND);
    for (let count = 0; count < 5; count += 1) {
      h.vendorEvent(vendorError("invalid_request_error"));
    }

    expect(h.ended).toEqual([]);
  });

  it("does not retry the failed call", async () => {
    const h = await startedHarness();

    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    h.vendorEvent(vendorError("conversation_already_has_active_response", "response.create"));
    await elapse(h, 30 * SECOND);

    expect(h.vendor().responses).toHaveLength(1);
  });
});

describe("response rate cap", () => {
  function announceTurn(h: Harness, index: number): void {
    for (const event of turnCompleted(`t${index}`, `Done ${index}.`)) {
      h.agentEvent(event);
    }
  }

  function finishResponse(h: Harness, index: number): void {
    h.vendorEvent(responseCreated(`r${index}`));
    h.vendorEvent(responseDone(`r${index}`));
  }

  it("lets the bridge start six spoken responses a minute and the seventh wait", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 6; index += 1) {
      announceTurn(h, index);
      expect(h.vendor().responses).toHaveLength(index);
      finishResponse(h, index);
    }
    announceTurn(h, 7);

    expect(h.vendor().responses).toHaveLength(6);
    expect(h.vendor().messageTexts.at(-1)).toContain("Done 7.");

    await elapse(h, 61 * SECOND);

    expect(h.vendor().responses).toHaveLength(7);
  });

  it("does not count the model's own tool continuations", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 8; index += 1) {
      h.vendorEvent(toolCall(`call-${index}`, "get_agent_status"));
      await h.settle();
      finishResponse(h, index);
      h.agentEvent({ type: "turn_started", provider: "claude" });
    }
    announceTurn(h, 1);

    expect(h.vendor().responses).toHaveLength(9);
  });
});

describe("tool chain guard", () => {
  it("ends voice mode when the model chains more than ten tool calls", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 10; index += 1) {
      h.vendorEvent(toolCall(`call-${index}`, "wait_for_user"));
    }
    expect(h.ended).toEqual([]);
    h.vendorEvent(toolCall("call-11", "wait_for_user"));

    expect(h.ended.map((reason) => reason.code)).toEqual(["tool_chain_limit"]);
    expect(h.vendor().closeCount).toBe(1);
  });

  it("resets on user speech and on agent events", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 8; index += 1) {
      h.vendorEvent(toolCall(`a-${index}`, "wait_for_user"));
    }
    h.vendorEvent(speechStarted("u1"));
    for (let index = 1; index <= 8; index += 1) {
      h.vendorEvent(toolCall(`b-${index}`, "wait_for_user"));
    }
    h.agentEvent({ type: "turn_started", provider: "claude" });
    for (let index = 1; index <= 8; index += 1) {
      h.vendorEvent(toolCall(`c-${index}`, "wait_for_user"));
    }

    expect(h.ended).toEqual([]);
  });
});

describe("permission re-announcement", () => {
  it("speaks a permission request now and twice more at 60 second intervals", async () => {
    const h = await startedHarness();

    h.agentEvent(permissionRequested("req-1"));
    expect(h.vendor().responses).toHaveLength(1);
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(responseDone("r1"));

    await elapse(h, 60 * SECOND);
    expect(h.vendor().responses).toHaveLength(2);
    h.vendorEvent(responseCreated("r2"));
    h.vendorEvent(responseDone("r2"));
    await elapse(h, 60 * SECOND);
    expect(h.vendor().responses).toHaveLength(3);
    h.vendorEvent(responseCreated("r3"));
    h.vendorEvent(responseDone("r3"));
    await elapse(h, 10 * MINUTE);

    expect(h.vendor().responses).toHaveLength(3);
  });
});

describe("cleanup", () => {
  async function busyHarness(): Promise<Harness> {
    const h = await startedHarness({ config: { idleTimeoutMs: 10 * MINUTE } });
    h.agentEvent(permissionRequested("req-1"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(speechStarted("u1"));
    h.agentEvent({
      type: "timeline",
      provider: "claude",
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "Bash",
        status: "running",
        error: null,
        detail: { type: "shell", command: "ls" },
      },
    });
    return h;
  }

  it("closes the vendor, unsubscribes and leaves no timer behind", async () => {
    const h = await busyHarness();
    expect(h.clock.pendingTimerCount).toBeGreaterThan(0);

    h.engine.cleanup();

    expect(h.vendor().closeCount).toBe(1);
    expect(h.clock.pendingTimerCount).toBe(0);
    expect(h.agentSubscriberCount()).toBe(0);
    expect(h.ended).toEqual([]);
  });

  it("is idempotent and inert afterwards", async () => {
    const h = await busyHarness();
    const vendor = h.vendor();

    h.engine.cleanup();
    h.engine.cleanup();
    h.engine.stop("owner");
    const emittedBefore = h.emitted.length;
    vendor.emit(speechStarted("late"));
    vendor.drop();
    for (const event of turnCompleted("t9")) {
      h.agentEvent(event);
    }
    h.engine.handleAbort();
    h.engine.handleAudioPlayed("x:0");
    await elapse(h, 3 * 60 * MINUTE);

    expect(vendor.closeCount).toBe(1);
    expect(h.emitted).toHaveLength(emittedBefore);
    expect(h.sessions).toHaveLength(1);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("does not reconnect or call onEnded after the owner stops it", async () => {
    const h = await busyHarness();

    h.engine.stop("voice mode disabled");
    await elapse(h, 10 * MINUTE);

    expect(h.ended).toEqual([]);
    expect(h.sessions).toHaveLength(1);
  });

  it("does not close twice when the engine ended itself and the owner then cleans up", async () => {
    const h = await startedHarness({ config: { idleTimeoutMs: MINUTE } });

    await elapse(h, MINUTE);
    h.engine.cleanup();

    expect(h.ended).toHaveLength(1);
    expect(h.vendor().closeCount).toBe(1);
  });

  it("closes a session that finished connecting after cleanup, and adopts nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = createHarness();
    const pending = new FakeRealtimeVendorSession(null, gate);
    h.queueSession(pending);

    const started = h.start();
    await h.settle();
    h.engine.cleanup();
    release();
    await started;

    expect(pending.closeCount).toBe(1);
    expect(pending.isOpen).toBe(false);
    expect(pending.items).toEqual([]);
    expect(h.clock.pendingTimerCount).toBe(0);
    expect(h.agentSubscriberCount()).toBe(0);
  });

  it("clears the flush tick it armed", async () => {
    const h = await startedHarness();
    expect(h.clock.pendingTimerCount).toBeGreaterThanOrEqual(BRIDGE_FLUSH_TICK_MS / SECOND - 2);

    h.engine.cleanup();

    expect(h.clock.pendingTimerCount).toBe(0);
  });
});

describe("transcript capture", () => {
  it("keeps a bounded in-memory list of utterances", async () => {
    const h = await startedHarness();

    for (let index = 0; index < 250; index += 1) {
      h.vendorEvent(outputTranscript(`a${index}`, `line ${index}`));
    }

    const { transcript } = h.engine;
    expect(transcript).toHaveLength(200);
    expect(transcript[0].text).toBe("line 50");
    expect(transcript.every((utterance) => utterance.role === "assistant")).toBe(true);
  });
});
