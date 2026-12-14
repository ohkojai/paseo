import { describe, expect, it } from "vitest";
import {
  LIVE_ROTATION_FALLBACK_MS,
  LIVE_ROTATION_MARGIN_MS,
  LIVE_ROTATION_QUIET_WAIT_MS,
} from "./live-voice-session.js";
import { FakeLiveVendorSession } from "./test-utils/fake-live-vendor-session.js";
import {
  AGENT_ID,
  MINUTE,
  SECOND,
  activityLogs,
  assistantDelta,
  audioOutputs,
  createLiveHarness,
  delegation,
  micSilence,
  micSpeech,
  permissionRequested,
  turnCompleted,
  userDelta,
  vendorError,
  voiceStates,
  type LiveHarness,
  type LiveHarnessOptions,
} from "./test-utils/live-voice-harness.js";
import { LiveVendorError, type LiveVendorErrorCode } from "./vendor/live-vendor.js";

async function startedHarness(options: LiveHarnessOptions = {}): Promise<LiveHarness> {
  const h = createLiveHarness(options);
  await h.start();
  return h;
}

function failingSession(
  code: LiveVendorErrorCode = "connect_failed",
  retryAfterMs?: number,
): FakeLiveVendorSession {
  return new FakeLiveVendorSession({
    connectError: new LiveVendorError(
      code,
      "refused",
      retryAfterMs === undefined ? {} : { retryAfterMs },
    ),
  });
}

function expectNoLeftovers(h: LiveHarness): void {
  expect(h.clock.pendingTimerCount).toBe(0);
  expect(h.agentSubscriberCount()).toBe(0);
}

describe("idle guard", () => {
  it("ends voice mode when nothing happens for idleTimeoutMs, and releases everything", async () => {
    const h = await startedHarness({ config: { idleTimeoutMs: 5 * MINUTE } });

    await h.elapse(5 * MINUTE - 1);
    expect(h.ended).toEqual([]);
    await h.elapse(1);

    expect(h.ended).toEqual([
      { code: "idle", message: "Voice mode ended after a period of inactivity." },
    ]);
    expect(h.vendor().closeCount).toBe(1);
    expectNoLeftovers(h);
  });

  const touches: Array<[string, (h: LiveHarness) => void]> = [
    [
      "the user's speech",
      (h) => {
        h.mic(micSilence(1000));
        h.mic(micSpeech(300));
      },
    ],
    ["a user transcript", (h) => h.vendorEvent(userDelta("hello"))],
    ["a delegation", (h) => h.vendorEvent(delegation("d1", 100))],
    ["the model speaking", (h) => h.streamModel(300, "loud")],
    ["an agent event", (h) => h.agentEvent({ type: "turn_started", provider: "claude" })],
  ];

  it.each(touches)("is reset by %s", async (_name, touch) => {
    const h = await startedHarness({ config: { idleTimeoutMs: 5 * MINUTE } });
    await h.elapse(4 * MINUTE);

    touch(h);
    await h.elapse(4 * MINUTE);

    expect(h.ended).toEqual([]);
    await h.elapse(MINUTE + 1);
    expect(h.ended).toHaveLength(1);
  });

  it("is not kept alive by the vendor's silent audio stream or a silent mic", async () => {
    const h = await startedHarness({ config: { idleTimeoutMs: 5 * MINUTE } });

    h.streamModel(4 * MINUTE, "quiet");
    h.mic(micSilence(1000));
    h.streamModel(MINUTE + SECOND, "quiet");

    expect(h.ended).toEqual([expect.objectContaining({ code: "idle" })]);
  });

  it("delivers chat context without extending the idle timeout", async () => {
    const h = await startedHarness({ config: { idleTimeoutMs: 2 * SECOND } });
    await h.elapse(SECOND);
    h.engine.addAcceptedChatContext({
      agentId: AGENT_ID,
      messageId: "chat-1",
      text: "Check this later",
      imageCount: 0,
    });
    expect(h.vendor().notes).toHaveLength(1);

    await h.elapse(SECOND);
    expect(h.ended).toEqual([expect.objectContaining({ code: "idle" })]);
    expectNoLeftovers(h);
  });
});

describe("session cap guard", () => {
  it("ends voice mode at maxSessionMs, whatever happens, and rotation does not extend it", async () => {
    const h = await startedHarness({ config: { maxSessionMs: 30 * MINUTE } });
    h.vendor().emit({ type: "started", sessionId: "x", expiresAt: null });

    await h.elapse(30 * MINUTE - 1);
    h.vendorEvent(userDelta("still here"));
    expect(h.ended).toEqual([]);
    await h.elapse(1);

    expect(h.ended).toEqual([
      { code: "session_cap", message: "Voice mode reached its maximum session length." },
    ]);
    expect(h.vendor().closeCount).toBe(1);
    expectNoLeftovers(h);
  });
});

describe("reconnect", () => {
  it("opens a new session after a dropped connection, seeded with the context and the transcript tail", async () => {
    const h = await startedHarness();
    h.vendorEvent(userDelta("Run the tests", 0, 1000));
    h.clock.advance(1000);
    h.vendorEvent(assistantDelta("On it.", 1100, 1500));
    h.clock.advance(2000);
    const first = h.vendor();

    first.serverClose("connection_lost");
    expect(h.sessions).toHaveLength(1);
    await h.elapse(999);
    expect(h.sessions).toHaveLength(1);
    await h.elapse(1);

    expect(h.sessions).toHaveLength(2);
    expect(h.vendor().connectConfig?.initialInput).toEqual([
      expect.objectContaining({ role: "developer" }),
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "On it." },
    ]);
    expect(h.ended).toEqual([]);
    // The old session is gone: nothing it says reaches the engine any more.
    first.emit(userDelta("ghost", 0, 100));
    h.clock.advance(5 * SECOND);
    expect(activityLogs(h.emitted).map((log) => log.content)).not.toContain("ghost");
  });

  it("flushes a turn that was still being transcribed into the tail", async () => {
    const h = await startedHarness();
    h.vendorEvent(userDelta("Run the tests", 0, 1000));

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);

    expect(h.vendor().connectConfig?.initialInput).toContainEqual({
      role: "user",
      text: "Run the tests",
    });
  });

  it("sends mic audio to the new session only, and drops it while reconnecting", async () => {
    const h = await startedHarness();
    const first = h.vendor();
    first.serverClose("connection_lost");

    h.mic(micSpeech(200));
    expect(first.micAudioSent).toEqual([]);
    await h.elapse(1000);
    h.mic(micSpeech(200));

    expect(h.vendor()).not.toBe(first);
    expect(h.vendor().micAudioSent.length).toBeGreaterThan(0);
    expect(first.micAudioSent).toEqual([]);
  });

  it("does not reuse a delegation id of the old session, and says a finished turn through a guide", async () => {
    const h = await startedHarness();
    h.vendorEvent(userDelta("Run the tests please", 0, 1200));
    h.vendorEvent(delegation("d1", 1300));
    h.clock.advance(2 * SECOND);
    for (const event of turnCompleted("t1", "All tests pass.")) {
      h.agentEvent(event);
    }
    const first = h.vendor();
    expect(first.says).toEqual([expect.objectContaining({ delegationId: "d1" })]);

    first.serverClose("connection_lost");
    await h.elapse(1000);

    // The unheard result is replayed in the new session; its ids are new, so it is told by guide.
    expect(h.vendor().says).toEqual([]);
    expect(h.vendor().guides).toEqual([expect.stringContaining("All tests pass.")]);
  });

  it("keeps a pending permission request across a reconnect: answerable, and reminded after 60 s", async () => {
    const h = await startedHarness();
    h.agentEvent(permissionRequested("req-1"));
    h.modelSpeaks(800);

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);

    // The announcement was heard; the re-announce clock starts over in the new session.
    expect(h.vendor().guides).toEqual([]);
    h.vendorEvent(userDelta("Yes, go ahead.", 0, 800));
    h.clock.advance(700);
    await h.settle();
    expect(h.host.callsTo("respondToPermission")).toEqual([
      { method: "respondToPermission", args: ["agent-1", "req-1", true] },
    ]);
  });

  it("reminds the user of an unanswered permission request 60 s after a reconnect", async () => {
    const h = await startedHarness();
    h.agentEvent(permissionRequested("req-1"));
    h.modelSpeaks(800);

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    h.clock.advance(60 * SECOND);

    expect(h.vendor().guides).toEqual([expect.stringContaining("Reminder. I need permission")]);
  });

  it("retries a failed attempt after 2 s, then 4 s, and gives up after the third failure", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession());
    h.queueSession(failingSession());
    h.queueSession(failingSession());

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    expect(h.sessions).toHaveLength(2);
    await h.elapse(1999);
    expect(h.sessions).toHaveLength(2);
    await h.elapse(1);
    expect(h.sessions).toHaveLength(3);
    await h.elapse(4000);

    expect(h.sessions).toHaveLength(4);
    expect(h.ended).toEqual([
      {
        code: "reconnect_failed",
        message: "Lost the realtime voice connection and could not restore it.",
      },
    ]);
    expectNoLeftovers(h);
    await h.elapse(MINUTE);
    expect(h.sessions).toHaveLength(4);
  });

  it("recovers when a later attempt succeeds", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession());

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    await h.elapse(2000);

    expect(h.sessions).toHaveLength(3);
    expect(h.ended).toEqual([]);
    expect(h.vendor().isOpen).toBe(true);
  });

  it("honors the vendor's retry-after", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession("rate_limited", 7000));

    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    await h.elapse(6999);
    expect(h.sessions).toHaveLength(2);
    await h.elapse(1);

    expect(h.sessions).toHaveLength(3);
  });

  it.each(["auth_failed", "quota_exhausted", "session_config_rejected"] as const)(
    "ends voice mode at once when the vendor answers %s",
    async (code) => {
      const h = await startedHarness();
      h.queueSession(failingSession(code));

      h.vendor().serverClose("connection_lost");
      await h.elapse(1000);

      expect(h.ended).toEqual([expect.objectContaining({ code })]);
      await h.elapse(MINUTE);
      expect(h.sessions).toHaveLength(2);
      expectNoLeftovers(h);
    },
  );

  it.each(["remote_hangup", "unknown"] as const)(
    "reconnects after the vendor closed with %s",
    async (reason) => {
      const h = await startedHarness();

      h.vendor().serverClose(reason, 12);
      await h.elapse(1000);

      expect(h.sessions).toHaveLength(2);
    },
  );

  it("reconnects at once when the session expired", async () => {
    const h = await startedHarness();

    h.vendor().serverClose("expired", 7200);
    await h.settle();

    expect(h.sessions).toHaveLength(2);
    expect(h.vendor().isOpen).toBe(true);
    expect(h.ended).toEqual([]);
  });

  it("does not hammer a failing vendor after an expiry", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession());

    h.vendor().serverClose("expired", 7200);
    await h.settle();
    expect(h.sessions).toHaveLength(2);
    await h.elapse(999);
    expect(h.sessions).toHaveLength(2);
    await h.elapse(1);

    expect(h.sessions).toHaveLength(3);
  });

  it("ends voice mode when the vendor closed the conversation for content reasons", async () => {
    const h = await startedHarness();

    h.vendor().serverClose("content", 30);
    await h.elapse(MINUTE);

    expect(h.ended).toEqual([expect.objectContaining({ code: "content_blocked" })]);
    expect(h.sessions).toHaveLength(1);
    expectNoLeftovers(h);
  });

  it("does not reconnect after stop()", async () => {
    const h = await startedHarness();
    h.vendor().serverClose("connection_lost");

    h.engine.stop("owner left");
    await h.elapse(MINUTE);

    expect(h.sessions).toHaveLength(1);
    expect(h.ended).toEqual([]);
    expectNoLeftovers(h);
  });

  it("starts the failure count over after a connection stayed up for a minute", async () => {
    const h = await startedHarness();
    h.queueSession(failingSession());
    h.queueSession(failingSession());
    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    await h.elapse(2000);
    await h.elapse(4000);
    expect(h.vendor().isOpen).toBe(true);

    await h.elapse(61 * SECOND);
    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);

    expect(h.vendor().isOpen).toBe(true);
    expect(h.ended).toEqual([]);
  });
});

describe("error burst guard", () => {
  it("ends voice mode on the sixth recoverable error within 30 s", async () => {
    const h = await startedHarness();

    for (let index = 0; index < 5; index += 1) {
      h.vendorEvent(vendorError("invalid_value"));
    }
    expect(h.ended).toEqual([]);
    h.vendorEvent(vendorError("invalid_value"));

    expect(h.ended).toEqual([
      { code: "error_burst", message: "The realtime voice service reported too many errors." },
    ]);
    expect(h.vendor().closeCount).toBe(1);
    expectNoLeftovers(h);
  });

  it("does not count errors that are spread out, or fatal ones that a close follows", async () => {
    const h = await startedHarness();

    for (let index = 0; index < 10; index += 1) {
      h.vendorEvent(vendorError("invalid_value"));
      h.clock.advance(7 * SECOND);
    }
    for (let index = 0; index < 10; index += 1) {
      h.vendorEvent(vendorError("fatal", { recoverable: false }));
    }

    expect(h.ended).toEqual([]);
  });

  it("starts counting over in a new session", async () => {
    const h = await startedHarness();
    for (let index = 0; index < 5; index += 1) {
      h.vendorEvent(vendorError("invalid_value"));
    }
    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);

    for (let index = 0; index < 5; index += 1) {
      h.vendorEvent(vendorError("invalid_value"));
    }

    expect(h.ended).toEqual([]);
  });
});

describe("spoken update rate cap", () => {
  function spoken(h: LiveHarness): number {
    return h.vendor().says.length + h.vendor().guides.length;
  }

  function distinctResults(h: LiveHarness): number {
    const texts = [...h.vendor().says.map((say) => say.text), ...h.vendor().guides];
    return new Set(
      texts.map((text) => /Result \d/.exec(text)?.[0]).filter((result) => result !== undefined),
    ).size;
  }

  it("speaks at most six updates per minute and the rest once the window slides", async () => {
    const h = await startedHarness();
    for (let turn = 1; turn <= 8; turn += 1) {
      for (const event of turnCompleted(`t${turn}`, `Result ${turn}.`)) {
        h.agentEvent(event);
      }
    }

    for (let round = 0; round < 12; round += 1) {
      h.modelSpeaks(300);
    }
    expect(spoken(h)).toBe(6);
    expect(distinctResults(h)).toBe(6);

    for (let second = 0; second < 70; second += 1) {
      h.clock.advance(SECOND);
      h.modelSpeaks(300);
    }

    expect(distinctResults(h)).toBe(8);
  });
});

describe("delegation rate guard", () => {
  it("ends voice mode on the seventh delegation within a minute", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 6; index += 1) {
      h.vendorEvent(delegation(`d${index}`, index * 100));
      h.clock.advance(5 * SECOND);
    }
    expect(h.ended).toEqual([]);
    h.vendorEvent(delegation("d7", 700));

    expect(h.ended).toEqual([
      {
        code: "delegation_rate",
        message: "The realtime voice model delegated too many requests in a row.",
      },
    ]);
    expect(h.vendor().closeCount).toBe(1);
    expectNoLeftovers(h);
  });

  it("allows a steady pace of delegations", async () => {
    const h = await startedHarness();

    for (let index = 1; index <= 20; index += 1) {
      h.vendorEvent(delegation(`d${index}`, index * 100));
      h.clock.advance(15 * SECOND);
    }

    expect(h.ended).toEqual([]);
  });
});

describe("rotation", () => {
  async function rotating(
    expiresInMs: number | null,
  ): Promise<{ h: LiveHarness; first: FakeLiveVendorSession }> {
    const h = createLiveHarness();
    const expiresAt = expiresInMs === null ? null : h.clock.now() + expiresInMs;
    const first = new FakeLiveVendorSession({ expiresAt });
    h.queueSession(first);
    await h.start();
    return { h, first };
  }

  it("opens and seeds the new session from expires_at minus two minutes, before closing the old", async () => {
    const { h, first } = await rotating(10 * MINUTE);
    h.vendorEvent(userDelta("Run the tests", 0, 1000));
    h.clock.advance(1000);
    h.vendorEvent(assistantDelta("On it.", 1100, 1500));
    h.clock.advance(5000);
    let openGate: () => void = () => undefined;
    const next = new FakeLiveVendorSession({
      connectGate: new Promise<void>((resolve) => {
        openGate = resolve;
      }),
    });
    h.queueSession(next);

    await h.elapse(10 * MINUTE - LIVE_ROTATION_MARGIN_MS - 6000 - 1);
    expect(h.sessions).toHaveLength(1);
    await h.elapse(1);

    expect(h.sessions).toHaveLength(2);
    expect(next.connectConfig?.initialInput).toEqual([
      expect.objectContaining({ role: "developer" }),
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "On it." },
    ]);
    expect(first.closeCount).toBe(0);
    h.mic(micSpeech(100));
    expect(first.micAudioSent.length).toBeGreaterThan(0);

    openGate();
    await h.settle();

    expect(first.closeCount).toBe(1);
    expect(h.vendor()).toBe(next);
    h.mic(micSpeech(100));
    expect(next.micAudioSent.length).toBeGreaterThan(0);
    expect(h.ended).toEqual([]);
    // The old session's own close is not a dropped connection.
    await h.elapse(MINUTE);
    expect(h.sessions).toHaveLength(2);
  });

  it("rotates after 55 minutes when the vendor reports no expiry", async () => {
    const { h } = await rotating(null);

    await h.elapse(LIVE_ROTATION_FALLBACK_MS - 1);
    expect(h.sessions).toHaveLength(1);
    await h.elapse(1);

    expect(h.sessions).toHaveLength(2);
  });

  it("waits until the model and the user are quiet", async () => {
    const { h } = await rotating(10 * MINUTE);
    await h.elapse(8 * MINUTE - 2 * SECOND);

    h.streamModel(3000, "loud");
    await h.settle();
    expect(h.sessions).toHaveLength(1);
    h.streamModel(1000, "quiet");
    h.acknowledgeAll();
    h.vendorEvent(userDelta("one more thing"));
    h.clock.advance(600);
    await h.settle();
    expect(h.sessions).toHaveLength(1);
    await h.elapse(1000);

    expect(h.sessions).toHaveLength(2);
  });

  it("waits for a fresh delegation to be answered", async () => {
    const { h } = await rotating(10 * MINUTE);
    await h.elapse(8 * MINUTE - 100);
    h.vendorEvent(userDelta("Run the tests please", 0, 1200));
    h.vendorEvent(delegation("d1", 1300));

    await h.elapse(600);
    expect(h.sessions).toHaveLength(1);
    await h.elapse(1500);

    expect(h.sessions).toHaveLength(2);
  });

  it("forces the rotation after two minutes of never being quiet", async () => {
    const { h } = await rotating(10 * MINUTE);
    await h.elapse(8 * MINUTE - SECOND);

    h.streamModel(LIVE_ROTATION_QUIET_WAIT_MS - 3000, "loud");
    await h.settle();
    expect(h.sessions).toHaveLength(1);
    h.streamModel(6000, "loud");
    await h.settle();

    expect(h.sessions).toHaveLength(2);
  });

  it("keeps the old session when the new one cannot be opened, and retries with backoff", async () => {
    const { h, first } = await rotating(10 * MINUTE);
    h.queueSession(failingSession());

    await h.elapse(8 * MINUTE);

    expect(h.sessions).toHaveLength(2);
    expect(first.closeCount).toBe(0);
    h.mic(micSpeech(100));
    expect(first.micAudioSent.length).toBeGreaterThan(0);
    expect(h.ended).toEqual([]);

    await h.elapse(1000);

    expect(h.sessions).toHaveLength(3);
    expect(first.closeCount).toBe(1);
    expect(h.vendor().isOpen).toBe(true);
    expect(h.ended).toEqual([]);
  });

  it("ends voice mode with the auth error when a rotation is refused for good", async () => {
    const { h, first } = await rotating(10 * MINUTE);
    h.queueSession(failingSession("auth_failed"));

    await h.elapse(8 * MINUTE);

    expect(h.ended).toEqual([expect.objectContaining({ code: "auth_failed" })]);
    expect(first.closeCount).toBe(1);
    expectNoLeftovers(h);
  });

  it("arms the next rotation from the new session's expiry", async () => {
    const { h } = await rotating(10 * MINUTE);
    const second = new FakeLiveVendorSession({ expiresAt: h.clock.now() + 68 * MINUTE });
    h.queueSession(second);
    await h.elapse(8 * MINUTE);
    expect(h.sessions).toHaveLength(2);

    await h.elapse(57 * MINUTE);
    expect(h.sessions).toHaveLength(2);
    await h.elapse(MINUTE);

    expect(h.sessions).toHaveLength(3);
  });
});

describe("cleanup", () => {
  it("leaves no timers and no subscriptions in the busiest state", async () => {
    const h = await startedHarness();
    h.mic(micSilence(1000));
    h.mic(micSpeech(300));
    h.streamModel(600, "loud");
    h.vendorEvent(userDelta("Run the tests please", 0, 1200));
    h.vendorEvent(delegation("d1", 1300));
    h.vendorEvent(assistantDelta("On it.", 1400, 1700));
    h.agentEvent(permissionRequested("req-1"));
    for (const event of turnCompleted()) {
      h.agentEvent(event);
    }
    expect(h.clock.pendingTimerCount).toBeGreaterThan(0);

    h.engine.cleanup();

    expectNoLeftovers(h);
    expect(h.vendor().closeCount).toBe(1);
    const emitted = h.emitted.length;
    h.clock.advance(60 * MINUTE);
    expect(h.emitted).toHaveLength(emitted);
    expect(h.ended).toEqual([]);
  });

  it("leaves no timers while reconnecting and no session opens afterwards", async () => {
    const h = await startedHarness();
    h.vendor().serverClose("connection_lost");

    h.engine.cleanup();

    expectNoLeftovers(h);
    await h.elapse(MINUTE);
    expect(h.sessions).toHaveLength(1);
  });

  it("closes the vendor session exactly once however often it is called", async () => {
    const h = await startedHarness();

    h.engine.cleanup();
    h.engine.cleanup();
    h.engine.stop("late");

    expect(h.vendor().closeCount).toBe(1);
  });

  it("keeps the transcript readable after cleanup, including a turn still open", async () => {
    const h = await startedHarness();
    h.vendorEvent(userDelta("Run the tests", 0, 1000));
    h.vendorEvent(assistantDelta("On it.", 1100, 1500));

    h.engine.cleanup();

    expect(h.engine.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "Run the tests" },
      { role: "assistant", text: "On it." },
    ]);
  });

  it("ignores everything the owner or the vendor does afterwards", async () => {
    const h = await startedHarness();
    const session = h.vendor();
    h.engine.cleanup();

    session.emit(userDelta("ghost"));
    session.emit({ type: "audio", pcm24k: Buffer.alloc(4800, 1) });
    h.engine.handleAudioChunk(Buffer.alloc(3200, 1).toString("base64"), "audio/pcm;rate=16000");
    h.engine.handleAbort();
    h.agentEvent(permissionRequested("req-1"));
    h.clock.advance(MINUTE);

    expect(h.emitted).toEqual([]);
    expect(audioOutputs(h.emitted)).toEqual([]);
    expect(voiceStates(h.emitted)).toEqual([]);
  });
});

describe("output audio timing log", () => {
  it("logs each chunk's timing and the app's playback lag, never the audio, when enabled", async () => {
    const h = await startedHarness({ capturingLogger: true, config: { audioDebug: true } });

    h.streamModel(600, "loud");
    h.streamModel(1000, "quiet");
    h.acknowledgeAll();

    const chunks = h.logs.filter((line) => line.msg === "Live voice audio chunk");
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]).toMatchObject({ level: 30, leadMs: 0, isLast: false });
    expect(typeof chunks[0].chunkMs).toBe("number");
    const played = h.logs.filter((line) => line.msg === "Live voice audio played");
    expect(played).toHaveLength(chunks.length);
    expect(typeof played[0].lagMs).toBe("number");
    expect(h.logs.some((line) => "audio" in line || "pcm" in line)).toBe(false);
  });

  it("logs nothing about chunks by default", async () => {
    const h = await startedHarness({ capturingLogger: true });

    h.streamModel(600, "loud");
    h.streamModel(1000, "quiet");
    h.acknowledgeAll();

    expect(h.logs.some((line) => line.msg.startsWith("Live voice audio"))).toBe(false);
  });
});

describe("usage logging", () => {
  it("logs usage updates at debug and the final usage at info", async () => {
    const h = await startedHarness({ capturingLogger: true });

    h.vendorEvent({ type: "usage", seconds: 15, contextRatio: 0.02 });
    h.engine.cleanup();
    await h.settle();

    expect(h.logs).toContainEqual(
      expect.objectContaining({ level: 20, seconds: 15, contextRatio: 0.02 }),
    );
    expect(h.logs).toContainEqual(expect.objectContaining({ level: 30, usageSeconds: 7 }));
  });

  it("logs when the vendor never confirmed the usage", async () => {
    const h = await startedHarness({
      capturingLogger: true,
      vendorOptions: { closeUsageSeconds: null },
    });

    h.engine.cleanup();
    await h.settle();

    expect(h.logs).toContainEqual(expect.objectContaining({ level: 30, usageUnconfirmed: true }));
  });

  it("logs a dropped connection as unconfirmed usage and a closed one with its seconds", async () => {
    const h = await startedHarness({ capturingLogger: true });

    h.vendor().serverClose("connection_lost", null);
    await h.elapse(1000);
    h.vendor().serverClose("remote_hangup", 42);

    expect(h.logs).toContainEqual(
      expect.objectContaining({ level: 40, usageUnconfirmed: true, reason: "connection_lost" }),
    );
    expect(h.logs).toContainEqual(
      expect.objectContaining({ level: 30, usageSeconds: 42, reason: "remote_hangup" }),
    );
  });

  it("logs the usage of the session a rotation replaced", async () => {
    const h = createLiveHarness({ capturingLogger: true });
    const first = new FakeLiveVendorSession({ expiresAt: h.clock.now() + 10 * MINUTE });
    h.queueSession(first);
    await h.start();

    await h.elapse(8 * MINUTE);

    expect(h.logs).toContainEqual(expect.objectContaining({ level: 30, usageSeconds: 7 }));
  });

  it("never logs keys, speech text or audio", async () => {
    const h = await startedHarness({
      capturingLogger: true,
      config: { apiKey: "sk-secret-key" },
    });
    h.vendorEvent(userDelta("my password is hunter2", 0, 1500));
    h.vendorEvent(assistantDelta("I heard hunter2", 1600, 2000));
    h.vendorEvent(delegation("d1", 1600));
    h.clock.advance(3 * SECOND);
    h.vendor().emit({ type: "audio", pcm24k: Buffer.alloc(4800, 1) });
    h.vendorEvent(vendorError("invalid_value"));
    h.vendor().serverClose("connection_lost");
    await h.elapse(1000);
    h.engine.cleanup();
    await h.settle();

    const everything = JSON.stringify(h.logs);
    expect(everything).not.toContain("hunter2");
    expect(everything).not.toContain("sk-secret-key");
    expect(everything).not.toContain(Buffer.alloc(4800, 1).toString("base64").slice(0, 40));
    expect(h.logs.length).toBeGreaterThan(0);
  });
});
