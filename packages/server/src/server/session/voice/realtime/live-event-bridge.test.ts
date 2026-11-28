import { describe, expect, it } from "vitest";
import type { RealtimeBridgeEvent, TurnSummaryInputs } from "./agent-event-mapper.js";
import { ResponseRateCap } from "./guards.js";
import {
  LIVE_FINISHED_SUMMARY_MAX_CHARS,
  LiveEventBridge,
  truncateHeadTail,
  type LiveEventBridgeOptions,
  type PermissionAnnouncement,
} from "./live-event-bridge.js";
import { buildSayGuide, buildTellGuide } from "./live-instructions.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const SECOND = 1000;

type Call =
  | { kind: "say"; text: string; delegationId: string }
  | { kind: "guide"; text: string }
  | { kind: "note"; text: string; delegationId: string | null };

interface Harness {
  bridge: LiveEventBridge;
  clock: ManualClock;
  calls: Call[];
  spoken: Call[];
  notes: Array<Extract<Call, { kind: "note" }>>;
  announced: PermissionAnnouncement[];
  gate: {
    modelSpeaking: boolean;
    userSpeaking: boolean;
    ackPending: boolean;
    grant: boolean;
    delegationId: string | null;
    acquireCalls: number;
    runKeys: Array<string | undefined>;
  };
  failures: { say: boolean; guide: boolean; note: boolean };
  /** The model is heard speaking and finishes: confirms the delivery and frees the gate. */
  hear(): void;
}

function createHarness(options: Partial<LiveEventBridgeOptions> = {}): Harness {
  const clock = new ManualClock();
  const calls: Call[] = [];
  const announced: PermissionAnnouncement[] = [];
  const gate = {
    modelSpeaking: false,
    userSpeaking: false,
    ackPending: false,
    grant: true,
    delegationId: "d1" as string | null,
    acquireCalls: 0,
    runKeys: [] as Array<string | undefined>,
  };
  const failures = { say: false, guide: false, note: false };
  const bridge = new LiveEventBridge({
    clock,
    sink: {
      say(input) {
        if (failures.say) {
          throw new Error("session not open");
        }
        calls.push({ kind: "say", ...input });
      },
      guide(text) {
        if (failures.guide) {
          throw new Error("session not open");
        }
        calls.push({ kind: "guide", text });
      },
      note(input) {
        if (failures.note) {
          throw new Error("session not open");
        }
        calls.push({ kind: "note", ...input });
      },
    },
    gate: {
      isModelSpeaking: () => gate.modelSpeaking,
      isUserSpeaking: () => gate.userSpeaking,
      ackPending: () => gate.ackPending,
      tryAcquireSpoken: () => {
        gate.acquireCalls += 1;
        return gate.grant;
      },
      delegationIdFor: (runKey) => {
        gate.runKeys.push(runKey);
        return gate.delegationId;
      },
    },
    onPermissionAnnounced: (announcement) => announced.push(announcement),
    ...options,
  });
  return {
    bridge,
    clock,
    calls,
    get spoken() {
      return calls.filter((call) => call.kind !== "note");
    },
    get notes() {
      return calls.filter((call): call is Extract<Call, { kind: "note" }> => call.kind === "note");
    },
    announced,
    gate,
    failures,
    hear() {
      bridge.onModelSpeechStarted();
      gate.modelSpeaking = true;
      clock.advance(2 * SECOND);
      gate.modelSpeaking = false;
      bridge.flush();
    },
  } as Harness;
}

function summary(overrides: Partial<TurnSummaryInputs> = {}): TurnSummaryInputs {
  return {
    finalAssistantText: "Refactored the parser.",
    toolCallCount: 0,
    failedToolCallCount: 0,
    changedFiles: [],
    ...overrides,
  };
}

function finished(eventId: string, text = "Refactored the parser."): RealtimeBridgeEvent {
  return { type: "turn_finished", eventId, summary: summary({ finalAssistantText: text }) };
}

function permission(eventId: string, requestId = `req-${eventId}`): RealtimeBridgeEvent {
  return {
    type: "permission_requested",
    eventId,
    requestId,
    tool: "Bash",
    summary: "run rm -rf build",
  };
}

function runError(eventId: string, message = "boom"): RealtimeBridgeEvent {
  return { type: "run_error", eventId, message };
}

function progress(eventId: string, line: string): RealtimeBridgeEvent {
  return { type: "progress", eventId, line };
}

const PERMISSION_TEXT = "The agent needs permission to use Bash: run rm -rf build. Allow or deny?";

describe("LiveEventBridge delivery", () => {
  it("says a finished turn on its delegation, once the gate is open", () => {
    const h = createHarness();
    h.bridge.push({
      type: "turn_finished",
      eventId: "f1",
      summary: summary({ toolCallCount: 3, failedToolCallCount: 1, changedFiles: ["a.ts"] }),
    });

    expect(h.calls).toEqual([
      {
        kind: "say",
        delegationId: "d1",
        text: "The coding agent finished its turn (3 tool calls (1 failed), 1 file changed). Refactored the parser.",
      },
    ]);
    expect(h.gate.runKeys).toEqual(["f1"]);
    expect(h.bridge.lastSpokenEventId).toBe("f1");
    expect(h.bridge.pendingCount).toBe(1);
    expect(h.bridge.delivered).toEqual([]);

    h.bridge.onModelSpeechStarted();
    expect(h.bridge.delivered).toEqual(["f1"]);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("tells a finished turn through a guide when no delegation exists", () => {
    const h = createHarness();
    h.gate.delegationId = null;
    h.bridge.push(finished("f1"));

    expect(h.calls).toEqual([
      {
        kind: "guide",
        text: buildTellGuide("The coding agent finished its turn. Refactored the parser."),
      },
    ]);
  });

  it("omits the final message when there is none", () => {
    const h = createHarness();
    h.bridge.push({
      type: "turn_finished",
      eventId: "f1",
      summary: summary({ finalAssistantText: null, changedFiles: ["a.ts", "b.ts"] }),
    });

    expect(h.calls[0]).toMatchObject({
      text: "The coding agent finished its turn (2 files changed). It produced no final message.",
    });
  });

  it("keeps the head and tail of a long final message within 1,200 chars", () => {
    const h = createHarness();
    h.bridge.push(finished("f1", `HEAD ${"x".repeat(5000)} TAIL`));

    const call = h.calls[0];
    expect(call.kind).toBe("say");
    if (call.kind === "say") {
      expect(call.text.length).toBeLessThanOrEqual(LIVE_FINISHED_SUMMARY_MAX_CHARS);
      expect(call.text).toContain("HEAD");
      expect(call.text).toContain("TAIL");
      expect(call.text).toContain("[... middle omitted ...]");
    }
  });

  it("reads an error verbatim through a guide, truncated", () => {
    const h = createHarness();
    h.bridge.push(runError("e1", `fail ${"y".repeat(2000)}`));

    const call = h.calls[0];
    expect(call.kind).toBe("guide");
    if (call.kind === "guide") {
      expect(call.text).toContain("<say>The agent's run failed: fail yyy");
      expect(call.text.length).toBeLessThan(1500);
    }
  });

  it("dedupes by eventId", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    h.hear();
    h.bridge.push(finished("f1"));
    h.clock.advance(10 * SECOND);

    expect(h.calls).toHaveLength(1);
  });

  it("sends one spoken delivery at a time, the next after the first was heard and ended", () => {
    const h = createHarness();
    h.bridge.push(finished("f1", "First."));
    h.bridge.push(finished("f2", "Second."));
    h.clock.advance(SECOND);
    expect(h.calls).toHaveLength(1);

    h.hear();
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]).toMatchObject({ kind: "say", text: expect.stringContaining("Second.") });
  });

  it("holds a spoken delivery while the model speaks and sends it once quiet", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.clock.advance(5 * SECOND);
    expect(h.calls).toEqual([]);
    expect(h.gate.acquireCalls).toBe(0);

    h.gate.modelSpeaking = false;
    h.bridge.flush();
    expect(h.calls).toHaveLength(1);
  });

  it("holds a spoken delivery during user speech and sends it after the quiet gap, by poll", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;
    h.bridge.push(finished("f1"));
    h.clock.advance(3 * SECOND);
    expect(h.calls).toEqual([]);

    h.gate.userSpeaking = false;
    h.clock.advance(199);
    expect(h.calls).toEqual([]);
    h.clock.advance(1);
    expect(h.calls).toHaveLength(1);
  });

  it("holds while an automatic acknowledgement may be pending", () => {
    const h = createHarness();
    h.gate.ackPending = true;
    h.bridge.push(finished("f1"));
    h.clock.advance(5 * SECOND);
    expect(h.calls).toEqual([]);

    h.gate.ackPending = false;
    h.clock.advance(200);
    expect(h.calls).toHaveLength(1);
  });

  it("lets a permission through a stuck acknowledgement flag after 10 s, but not a finished turn", () => {
    const h = createHarness();
    h.gate.ackPending = true;
    h.bridge.push(permission("p1"));
    h.bridge.push(finished("f1"));
    h.clock.advance(9_999);
    expect(h.calls).toEqual([]);
    h.clock.advance(1);

    expect(h.calls).toEqual([{ kind: "guide", text: buildSayGuide(PERMISSION_TEXT) }]);
    h.hear();
    h.clock.advance(20 * SECOND);
    expect(h.calls.filter((call) => call.kind === "say")).toEqual([]);
  });

  it("holds while the rate cap refuses without losing the delivery, and recovers", () => {
    const h = createHarness();
    h.gate.grant = false;
    h.bridge.push(finished("f1"));
    h.clock.advance(2 * SECOND);
    expect(h.calls).toEqual([]);
    expect(h.bridge.pendingCount).toBe(1);

    h.gate.grant = true;
    h.clock.advance(200);
    expect(h.calls).toHaveLength(1);
  });

  it("is limited by a real ResponseRateCap and recovers when the window slides", () => {
    const clock = new ManualClock();
    const cap = new ResponseRateCap({ now: () => clock.now(), maxPerWindow: 2 });
    const h = createHarness({ clock });
    h.gate.grant = true;
    const bridge = new LiveEventBridge({
      clock,
      sink: {
        say: (input) => h.calls.push({ kind: "say", ...input }),
        guide: (text) => h.calls.push({ kind: "guide", text }),
        note: (input) => h.calls.push({ kind: "note", ...input }),
      },
      gate: {
        isModelSpeaking: () => false,
        isUserSpeaking: () => false,
        ackPending: () => false,
        tryAcquireSpoken: () => cap.tryAcquire(),
        delegationIdFor: () => "d1",
      },
    });
    for (const id of ["f1", "f2", "f3"]) {
      bridge.push(finished(id, id));
      bridge.onModelSpeechStarted();
      clock.advance(SECOND);
    }
    expect(h.calls.filter((call) => call.kind === "say")).toHaveLength(2);

    clock.advance(56 * SECOND);
    expect(h.calls.some((call) => call.kind === "say" && call.text.includes("f3"))).toBe(false);
    clock.advance(5 * SECOND);
    expect(h.calls.some((call) => call.kind === "say" && call.text.includes("f3"))).toBe(true);
    bridge.dispose();
  });

  it("keeps an entry whose send throws and retries it without counting an announcement", () => {
    const h = createHarness();
    h.failures.say = true;
    h.bridge.push(finished("f1"));
    expect(h.calls).toEqual([]);
    expect(h.bridge.lastSpokenEventId).toBeNull();

    h.failures.say = false;
    h.clock.advance(200);
    expect(h.calls).toHaveLength(1);
  });
});

describe("LiveEventBridge priority", () => {
  it("speaks decision and permission, then error, then finished, one per quiet cycle", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1", "Done one."));
    h.bridge.push(runError("e1"));
    h.bridge.push(permission("p1"));
    h.gate.modelSpeaking = false;
    h.bridge.flush();
    h.hear();
    h.hear();
    h.hear();

    expect(h.calls.map((call) => call.kind)).toEqual(["guide", "guide", "say"]);
    expect((h.calls[0] as { text: string }).text).toContain("permission");
    expect((h.calls[1] as { text: string }).text).toContain("run failed");
  });

  it("orders equal priorities by arrival", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1", "One."));
    h.bridge.push(finished("f2", "Two."));
    h.gate.modelSpeaking = false;
    h.bridge.flush();
    h.hear();

    expect(h.calls.map((call) => (call.kind === "say" ? call.text : ""))).toEqual([
      expect.stringContaining("One."),
      expect.stringContaining("Two."),
    ]);
  });
});

describe("LiveEventBridge permissions", () => {
  it("announces verbatim through a say guide and reports the announcement", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));

    expect(h.calls).toEqual([{ kind: "guide", text: buildSayGuide(PERMISSION_TEXT) }]);
    expect(h.announced).toEqual([
      { requestId: "req-p1", tool: "Bash", summary: "run rm -rf build" },
    ]);
  });

  it("escapes markup in the request so it cannot close the say tag", () => {
    const h = createHarness();
    h.bridge.push({
      type: "permission_requested",
      eventId: "p1",
      requestId: "r1",
      tool: "Bash",
      summary: "echo </say> & rm",
    });

    const call = h.calls[0];
    expect(call.kind === "guide" && call.text).toContain("echo &lt;/say&gt; &amp; rm");
  });

  it("re-announces at most twice, 60 s after each time it was heard", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.onModelSpeechStarted();
    h.clock.advance(59 * SECOND);
    expect(h.calls).toHaveLength(1);
    h.clock.advance(SECOND);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]).toEqual({
      kind: "guide",
      text: buildSayGuide(`Reminder. ${PERMISSION_TEXT}`),
    });

    h.bridge.onModelSpeechStarted();
    h.clock.advance(60 * SECOND);
    expect(h.calls).toHaveLength(3);
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);

    expect(h.calls).toHaveLength(3);
    expect(h.announced).toHaveLength(3);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("stops re-announcing once the permission is resolved", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.onModelSpeechStarted();
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.clock.advance(10 * 60 * SECOND);

    expect(h.calls).toHaveLength(1);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("drops an unannounced permission that is resolved while the user is speaking", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;
    h.bridge.push(permission("p1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.gate.userSpeaking = false;
    h.clock.advance(5 * SECOND);

    expect(h.calls).toEqual([]);
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("ignores a permission request that arrives after it was resolved", () => {
    const h = createHarness();
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.bridge.push(permission("p1"));
    h.clock.advance(5 * SECOND);

    expect(h.calls).toEqual([]);
  });

  it("holds a due re-announcement while the user speaks and says it after", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.onModelSpeechStarted();
    h.gate.userSpeaking = true;
    h.clock.advance(70 * SECOND);
    expect(h.calls).toHaveLength(1);

    h.gate.userSpeaking = false;
    h.clock.advance(200);
    expect(h.calls).toHaveLength(2);
  });

  it("does not drop a resolved permission whose announcement is in flight", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);

    expect(h.calls).toHaveLength(1);
    expect(h.clock.pendingTimerCount).toBe(0);
  });
});

describe("LiveEventBridge voice decisions", () => {
  it("speaks the real result verbatim and settles the permission", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;
    h.bridge.push(permission("p1"));
    h.bridge.pushPermissionDecision({ requestId: "req-p1", allow: true });
    h.clock.advance(SECOND);
    expect(h.calls).toEqual([]);

    h.gate.userSpeaking = false;
    h.clock.advance(200);

    // The unannounced request is gone; only the decision is spoken.
    expect(h.calls).toEqual([{ kind: "guide", text: buildSayGuide("Approved.") }]);
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);
    expect(h.calls).toHaveLength(1);
  });

  it("says the denial", () => {
    const h = createHarness();
    h.bridge.pushPermissionDecision({ requestId: "req-p1", allow: false });

    expect(h.calls).toEqual([
      { kind: "guide", text: buildSayGuide("Denied. The agent will not run it.") },
    ]);
  });

  it("cancels a pending re-announcement and dedupes a repeated decision", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.onModelSpeechStarted();
    h.bridge.pushPermissionDecision({ requestId: "req-p1", allow: true });
    h.bridge.pushPermissionDecision({ requestId: "req-p1", allow: true });
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);

    expect(h.calls.map((call) => (call.kind === "guide" ? call.text : ""))).toEqual([
      buildSayGuide(PERMISSION_TEXT),
      buildSayGuide("Approved."),
    ]);
  });

  it("goes before queued finished turns", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.bridge.pushPermissionDecision({ requestId: "r9", allow: true });
    h.gate.modelSpeaking = false;
    h.bridge.flush();

    expect(h.calls[0]).toEqual({ kind: "guide", text: buildSayGuide("Approved.") });
  });
});

describe("LiveEventBridge spoken info", () => {
  it("speaks verbatim through a say guide once quiet, and verifies the speech", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.pushSpokenInfo("Sorry, should I approve or deny that?");
    h.clock.advance(SECOND);
    expect(h.calls).toEqual([]);

    h.gate.modelSpeaking = false;
    h.clock.advance(200);

    expect(h.calls).toEqual([
      { kind: "guide", text: buildSayGuide("Sorry, should I approve or deny that?") },
    ]);
    h.clock.advance(3 * SECOND);
    expect(h.calls).toHaveLength(1);
    h.clock.advance(SECOND);
    expect(h.calls.filter((call) => call.kind === "guide")).toHaveLength(2);
  });

  it("is sent as a note instead once it is older than the age limit", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;
    h.bridge.pushSpokenInfo("Sorry, should I approve or deny that?");

    h.clock.advance(121 * SECOND);

    expect(h.spoken).toEqual([]);
    expect(h.notes).toEqual([
      { kind: "note", text: "Sorry, should I approve or deny that?", delegationId: "d1" },
    ]);
  });
});

describe("LiveEventBridge dropPendingSpeech", () => {
  it("sends queued spoken deliveries as silent notes and never speaks them", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1", "Refactored the parser."));
    h.bridge.push(runError("e1", "boom"));
    h.bridge.pushSpokenInfo("Sorry?");

    h.bridge.dropPendingSpeech();
    h.gate.modelSpeaking = false;
    h.clock.advance(10 * SECOND);

    expect(h.spoken).toEqual([]);
    expect(h.notes.map((note) => note.text)).toEqual([
      expect.stringContaining("Refactored the parser."),
      expect.stringContaining("boom"),
      "Sorry?",
    ]);
    expect(h.notes.map((note) => note.delegationId)).toEqual(["d1", "d1", "d1"]);
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.bridge.delivered).toEqual(["f1", "e1", "info:1"]);
  });

  it("keeps a queued permission request pending and speaks it once quiet", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(permission("p1"));
    h.bridge.push(finished("f1"));

    h.bridge.dropPendingSpeech();
    h.gate.modelSpeaking = false;
    h.clock.advance(SECOND);

    expect(h.notes).toHaveLength(1);
    expect(h.spoken).toEqual([{ kind: "guide", text: buildSayGuide(PERMISSION_TEXT) }]);
  });

  it("turns a delivery in flight into a note and does not re-queue it", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    expect(h.spoken).toHaveLength(1);

    h.bridge.dropPendingSpeech();
    h.clock.advance(10 * SECOND);

    expect(h.spoken).toHaveLength(1);
    expect(h.notes).toHaveLength(1);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("leaves an announced permission in flight alone", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    expect(h.spoken).toHaveLength(1);

    h.bridge.dropPendingSpeech();
    h.bridge.onModelSpeechStarted();

    expect(h.notes).toEqual([]);
    expect(h.bridge.delivered).toEqual(["p1"]);
  });

  it("keeps an entry whose note cannot be sent and sends the note later", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.failures.note = true;

    h.bridge.dropPendingSpeech();
    expect(h.bridge.pendingCount).toBe(1);

    h.failures.note = false;
    h.bridge.dropPendingSpeech();
    expect(h.notes).toHaveLength(1);
    expect(h.bridge.pendingCount).toBe(0);
  });
});

describe("LiveEventBridge speech verification", () => {
  it("counts a delivery as dropped without model speech within 3 s and re-queues it", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    h.clock.advance(2_999);
    expect(h.calls).toHaveLength(1);
    h.clock.advance(1);
    // Dropped; the retry waits for the requeue delay (1 s), then goes out when quiet.
    expect(h.calls).toHaveLength(1);
    expect(h.bridge.delivered).toEqual([]);
    h.clock.advance(1_000);

    expect(h.calls).toHaveLength(2);
    h.bridge.onModelSpeechStarted();
    expect(h.bridge.delivered).toEqual(["f1"]);
    h.clock.advance(60 * SECOND);
    expect(h.calls).toHaveLength(2);
  });

  it("re-queues a dropped delivery twice, then abandons it as a silent note", () => {
    const h = createHarness();
    h.bridge.push(finished("f1", "Result text."));
    h.clock.advance(60 * SECOND);

    expect(h.spoken).toHaveLength(3);
    expect(h.notes).toEqual([
      {
        kind: "note",
        delegationId: "d1",
        text: "The coding agent finished its turn. Result text.",
      },
    ]);
    expect(h.bridge.delivered).toEqual(["f1"]);
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("does not re-queue when speech follows, even late within the window", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    h.clock.advance(2_900);
    h.bridge.onModelSpeechStarted();
    h.clock.advance(60 * SECOND);

    expect(h.calls).toHaveLength(1);
  });

  it("holds the re-queue while someone is speaking", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    h.gate.userSpeaking = true;
    h.clock.advance(10 * SECOND);
    expect(h.calls).toHaveLength(1);

    h.gate.userSpeaking = false;
    h.clock.advance(200);
    expect(h.calls).toHaveLength(2);
  });

  it("keeps re-announcing an abandoned permission", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    // Sends at 0, 4 and 8 s, each dropped 3 s later; abandoned at 11 s; reminder 60 s after.
    h.clock.advance(15 * SECOND);
    expect(h.spoken).toHaveLength(3);
    expect(h.notes).toHaveLength(1);

    h.clock.advance(55 * SECOND);
    expect(h.spoken).toHaveLength(3);
    h.clock.advance(SECOND);
    expect(h.spoken).toHaveLength(4);
  });

  it("drops the in-flight verification when the permission was resolved meanwhile", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.clock.advance(60 * SECOND);

    expect(h.spoken).toHaveLength(1);
    expect(h.notes).toEqual([]);
  });
});

describe("LiveEventBridge progress", () => {
  it("sends the first progress line at once as a silent note, ungated", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.gate.userSpeaking = true;
    h.bridge.push(progress("g1", "Running tests"));

    expect(h.calls).toEqual([
      { kind: "note", text: "Progress: Running tests", delegationId: null },
    ]);
    expect(h.gate.acquireCalls).toBe(0);
  });

  it("coalesces a burst to the newest line, sent when the interval elapses", () => {
    const h = createHarness();
    h.bridge.push(progress("g1", "one"));
    h.bridge.push(progress("g2", "two"));
    h.bridge.push(progress("g3", "three"));
    expect(h.notes).toHaveLength(1);
    expect(h.bridge.pendingCount).toBe(1);

    h.clock.advance(7_999);
    expect(h.notes).toHaveLength(1);
    h.clock.advance(1);

    expect(h.notes.map((note) => note.text)).toEqual(["Progress: one", "Progress: three"]);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("retries a progress line whose send threw", () => {
    const h = createHarness();
    h.failures.note = true;
    h.bridge.push(progress("g1", "one"));
    expect(h.notes).toEqual([]);
    expect(h.bridge.pendingCount).toBe(1);

    h.failures.note = false;
    h.bridge.flush();
    expect(h.notes).toHaveLength(1);
  });

  it("never takes the spoken slot from a spoken event", () => {
    const h = createHarness();
    h.bridge.push(progress("g1", "one"));
    h.bridge.push(finished("f1"));

    expect(h.calls.map((call) => call.kind)).toEqual(["note", "say"]);
  });
});

describe("LiveEventBridge staleness", () => {
  it("sends a finished turn that went stale while waiting as a note, never spoken", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1", "Old result."));
    h.clock.advance(120 * SECOND + 1);
    h.gate.modelSpeaking = false;
    h.bridge.flush();

    expect(h.spoken).toEqual([]);
    expect(h.notes).toEqual([
      {
        kind: "note",
        delegationId: "d1",
        text: "The coding agent finished its turn. Old result.",
      },
    ]);
    expect(h.bridge.delivered).toEqual(["f1"]);
  });

  it("speaks a finished turn right at the age limit", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.clock.advance(120 * SECOND);
    h.gate.modelSpeaking = false;
    h.bridge.flush();

    expect(h.spoken).toHaveLength(1);
    expect(h.notes).toEqual([]);
  });

  it("honors a custom maxAgeMs", () => {
    const h = createHarness({ maxAgeMs: 10 * SECOND });
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.clock.advance(10 * SECOND + 1);
    h.gate.modelSpeaking = false;
    h.bridge.flush();

    expect(h.spoken).toEqual([]);
    expect(h.notes).toHaveLength(1);
  });

  it("still speaks an old error and an old permission", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(runError("e1"));
    h.bridge.push(permission("p1"));
    h.clock.advance(10 * 60 * SECOND);
    h.gate.modelSpeaking = false;
    h.bridge.flush();
    h.hear();

    expect(h.spoken).toHaveLength(2);
    expect(h.notes).toEqual([]);
  });

  it("still dedupes an event after its entry was pruned", () => {
    const h = createHarness();
    h.bridge.push(finished("f1"));
    h.hear();
    h.clock.advance(10 * 60 * SECOND);
    h.bridge.flush();
    h.bridge.push(finished("f1"));

    expect(h.calls).toHaveLength(1);
    expect(h.bridge.pendingCount).toBe(0);
  });
});

describe("LiveEventBridge rotation and reconnect", () => {
  it("replays undelivered events by priority, without heard, resolved or stale ones", () => {
    const h = createHarness();
    h.bridge.push(finished("f-heard"));
    h.hear();
    h.gate.userSpeaking = true;
    h.bridge.push(finished("f2"));
    h.bridge.push(runError("e1"));
    h.bridge.push(permission("p1"));
    h.bridge.push(permission("p2", "req-resolved"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-resolved" });

    expect(
      h.bridge.replayUndelivered().map((event) => ("eventId" in event ? event.eventId : "")),
    ).toEqual(["p1", "e1", "f2"]);

    h.clock.advance(121 * SECOND);
    expect(
      h.bridge.replayUndelivered().map((event) => ("eventId" in event ? event.eventId : "")),
    ).toEqual(["p1", "e1"]);
  });

  it("queues an in-flight delivery again in the new session without repeating heard ones", () => {
    const h = createHarness();
    h.bridge.push(finished("f-heard", "Heard."));
    h.hear();
    h.bridge.push(finished("f2", "Unheard."));
    expect(h.calls).toHaveLength(2);

    h.bridge.resetForNewSession();

    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]).toMatchObject({ text: expect.stringContaining("Unheard.") });
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);
    expect(h.calls).toHaveLength(3);
  });

  it("gives a delivery a fresh requeue budget in the new session", () => {
    const h = createHarness({ maxRequeues: 1 });
    h.bridge.push(finished("f1"));
    h.clock.advance(3 * SECOND);
    expect(h.spoken).toHaveLength(1);

    h.bridge.resetForNewSession();
    expect(h.spoken).toHaveLength(2);
    h.clock.advance(3 * SECOND);
    h.clock.advance(SECOND);
    expect(h.spoken).toHaveLength(3);
    h.clock.advance(10 * SECOND);

    // Without the reset the second drop would already have abandoned it at two sends.
    expect(h.spoken).toHaveLength(3);
    expect(h.notes).toHaveLength(1);
  });

  it("restarts the re-announce clock for an unresolved, heard permission", () => {
    const h = createHarness();
    h.bridge.push(permission("p1"));
    h.bridge.onModelSpeechStarted();
    h.clock.advance(50 * SECOND);
    h.bridge.resetForNewSession();
    h.clock.advance(59 * SECOND);
    expect(h.spoken).toHaveLength(1);
    h.clock.advance(SECOND);

    expect(h.spoken).toHaveLength(2);
  });

  it("drops expired finished entries and resolved permissions on reset", () => {
    const h = createHarness();
    h.gate.modelSpeaking = true;
    h.bridge.push(finished("f1"));
    h.bridge.push(permission("p1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.clock.advance(130 * SECOND);
    h.bridge.resetForNewSession();
    h.gate.modelSpeaking = false;
    h.bridge.flush();

    expect(h.spoken).toEqual([]);
  });
});

describe("LiveEventBridge lifecycle", () => {
  it("clears every timer on dispose and ignores later events", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;
    h.bridge.push(finished("f1"));
    h.bridge.push(progress("g1", "one"));
    h.bridge.push(progress("g2", "two"));
    h.gate.userSpeaking = false;
    h.bridge.push(permission("p1"));
    expect(h.clock.pendingTimerCount).toBeGreaterThan(0);

    h.bridge.dispose();
    expect(h.clock.pendingTimerCount).toBe(0);
    const before = h.calls.length;
    h.bridge.push(finished("f9"));
    h.bridge.pushPermissionDecision({ requestId: "r", allow: true });
    h.bridge.onModelSpeechStarted();
    h.clock.advance(10 * 60 * SECOND);

    expect(h.calls).toHaveLength(before);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("is idempotent to dispose", () => {
    const h = createHarness();
    h.bridge.dispose();
    expect(() => h.bridge.dispose()).not.toThrow();
  });

  it("subscribes once in the constructor and unsubscribes on dispose", () => {
    const listeners: Array<(event: RealtimeBridgeEvent) => void> = [];
    let unsubscribed = 0;
    const h = createHarness({
      subscribe: (listener) => {
        listeners.push(listener);
        return () => {
          unsubscribed += 1;
        };
      },
    });
    expect(listeners).toHaveLength(1);
    listeners[0](finished("f1"));
    expect(h.calls).toHaveLength(1);

    h.bridge.dispose();
    expect(unsubscribed).toBe(1);
  });
});

describe("truncateHeadTail", () => {
  it("returns short text unchanged", () => {
    expect(truncateHeadTail("short", 100)).toBe("short");
  });

  it("stays within the limit and does not split surrogate pairs", () => {
    const text = "😀".repeat(400);

    const result = truncateHeadTail(text, 100);

    expect(result.length).toBeLessThanOrEqual(100);
    expect(result).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(result).not.toMatch(/(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});
