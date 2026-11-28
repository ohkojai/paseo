import { describe, expect, it } from "vitest";
import {
  RealtimeEventBridge,
  truncateHeadTail,
  type RealtimeBridgeEvent,
  type RealtimeEventBridgeOptions,
  type TurnSummaryInputs,
} from "./event-bridge.js";
import { ResponseRateCap } from "./guards.js";
import { ManualClock } from "./test-utils/manual-clock.js";
import type {
  RealtimeConversationItem,
  RealtimeResponseOptions,
} from "./vendor/realtime-vendor.js";

const SECOND = 1000;

type SinkCall =
  | { kind: "item"; text: string }
  | { kind: "response"; instructions: string | undefined };

interface Harness {
  bridge: RealtimeEventBridge;
  clock: ManualClock;
  calls: SinkCall[];
  items: string[];
  responses: Array<string | undefined>;
  gate: { responseActive: boolean; userSpeaking: boolean; grant: boolean; acquireCalls: number };
  sinkFailure: { items: boolean };
  responseDone(): void;
}

function createHarness(options: Partial<RealtimeEventBridgeOptions> = {}): Harness {
  const clock = new ManualClock();
  const calls: SinkCall[] = [];
  const gate = { responseActive: false, userSpeaking: false, grant: true, acquireCalls: 0 };
  const sinkFailure = { items: false };
  const bridge = new RealtimeEventBridge({
    clock,
    sink: {
      createItem(item: RealtimeConversationItem) {
        if (sinkFailure.items) {
          throw new Error("session not open");
        }
        calls.push({ kind: "item", text: item.type === "message" ? item.text : item.output });
      },
      createResponse(response?: RealtimeResponseOptions) {
        calls.push({ kind: "response", instructions: response?.instructions });
        gate.responseActive = true;
      },
    },
    gate: {
      isResponseActive: () => gate.responseActive,
      isUserSpeaking: () => gate.userSpeaking,
      tryAcquireResponse: () => {
        gate.acquireCalls += 1;
        return gate.grant;
      },
    },
    ...options,
  });
  return {
    bridge,
    clock,
    calls,
    get items() {
      return calls.flatMap((call) => (call.kind === "item" ? [call.text] : []));
    },
    get responses() {
      return calls.flatMap((call) => (call.kind === "response" ? [call.instructions] : []));
    },
    gate,
    sinkFailure,
    responseDone() {
      gate.responseActive = false;
      bridge.flush();
    },
  };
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

describe("RealtimeEventBridge delivery", () => {
  it("sends a silent item, then asks for a spoken announcement when the gate is open", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));

    expect(h.calls.map((call) => call.kind)).toEqual(["item", "response"]);
    expect(h.items[0]).toContain("The coding agent finished its turn.");
    expect(h.items[0]).toContain("Refactored the parser.");
    expect(h.responses[0]).toContain("Announce briefly that the coding agent finished");
    expect(h.bridge.lastSpokenEventId).toBe("f1");
    expect(h.bridge.delivered).toEqual(["f1"]);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("describes tool and file counts and omits the final message when there is none", () => {
    const h = createHarness();

    h.bridge.push({
      type: "turn_finished",
      eventId: "f1",
      summary: summary({
        finalAssistantText: null,
        toolCallCount: 3,
        failedToolCallCount: 1,
        changedFiles: ["a.ts"],
      }),
    });

    expect(h.items[0]).toBe(
      "The coding agent finished its turn (3 tool calls (1 failed), 1 file changed). It produced no final message.",
    );
  });

  it("keeps the head and tail of a long final message", () => {
    const h = createHarness();
    const text = `START${"x".repeat(5000)}END`;

    h.bridge.push(finished("f1", text));

    expect(h.items[0]).toContain("START");
    expect(h.items[0]).toContain("END");
    expect(h.items[0]).toContain("[... middle omitted ...]");
    expect(h.items[0].length).toBeLessThan(1700);
  });

  it("dedupes by eventId", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.responseDone();
    h.bridge.push(finished("f1"));
    h.responseDone();

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(1);
  });

  it("never stacks a second response on the one it just requested", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.bridge.push(finished("f2"));

    expect(h.responses).toHaveLength(1);
    expect(h.items).toHaveLength(2);

    h.responseDone();

    expect(h.responses).toHaveLength(2);
    expect(h.bridge.lastSpokenEventId).toBe("f2");
  });

  it("sends items silently but holds the spoken part while a response is active, then flushes", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(0);
    expect(h.gate.acquireCalls).toBe(0);
    expect(h.bridge.pendingCount).toBe(1);

    h.responseDone();

    expect(h.responses).toHaveLength(1);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("holds the spoken part while the user is speaking, then flushes", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(permission("p1"));

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(0);
    expect(h.gate.acquireCalls).toBe(0);

    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.responses).toHaveLength(1);
  });

  it("holds the spoken part while the rate cap refuses, without losing it", () => {
    const h = createHarness();
    h.gate.grant = false;

    h.bridge.push(finished("f1"));

    expect(h.gate.acquireCalls).toBe(1);
    expect(h.responses).toHaveLength(0);
    expect(h.bridge.pendingCount).toBe(1);

    h.gate.grant = true;
    h.bridge.flush();

    expect(h.responses).toHaveLength(1);
  });

  it("is limited by a real ResponseRateCap and recovers when the window slides", () => {
    const clock = new ManualClock();
    const cap = new ResponseRateCap({ now: () => clock.now(), maxPerWindow: 2, windowMs: 60_000 });
    const bridge = new RealtimeEventBridge({
      clock,
      sink: {
        createItem: () => undefined,
        createResponse: () => undefined,
      },
      gate: {
        isResponseActive: () => false,
        isUserSpeaking: () => false,
        tryAcquireResponse: () => cap.tryAcquire(),
      },
    });
    bridge.push(runError("e1"));
    bridge.push(runError("e2"));
    bridge.push(runError("e3"));

    expect(bridge.pendingCount).toBe(1);

    clock.advance(60_000);
    bridge.flush();

    expect(bridge.pendingCount).toBe(0);
  });

  it("keeps an item whose send throws and retries it on the next flush", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(finished("f1"));

    expect(h.calls).toHaveLength(0);
    expect(h.bridge.pendingCount).toBe(1);

    h.sinkFailure.items = false;
    h.bridge.flush();

    expect(h.calls.map((call) => call.kind)).toEqual(["item", "response"]);
  });

  it("never asks for a response before the item is in the conversation", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(permission("p1"));
    h.bridge.flush();

    expect(h.responses).toHaveLength(0);
  });
});

describe("RealtimeEventBridge priority", () => {
  it("speaks permission, then error, then finished, one response per flush", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));
    h.bridge.push(runError("e1"));
    h.bridge.push(permission("p1"));

    expect(h.items.map((text) => text.split("\n")[0])).toEqual([
      "The coding agent finished its turn.",
      "The coding agent's run failed: boom",
      "The coding agent is waiting for permission.",
    ]);

    const spoken: Array<string | null> = [];
    for (let index = 0; index < 3; index += 1) {
      h.responseDone();
      spoken.push(h.bridge.lastSpokenEventId);
    }

    expect(spoken).toEqual(["p1", "e1", "f1"]);
    expect(h.responses).toHaveLength(3);
  });

  it("orders equal priorities by arrival", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));
    h.clock.advance(SECOND);
    h.bridge.push(finished("f2"));
    h.responseDone();
    const first = h.bridge.lastSpokenEventId;
    h.responseDone();

    expect([first, h.bridge.lastSpokenEventId]).toEqual(["f1", "f2"]);
  });

  it("includes the request id and tool in a permission item and says to wait for the user", () => {
    const h = createHarness();

    h.bridge.push(permission("p1", "req-9"));

    expect(h.items[0]).toContain("request_id: req-9");
    expect(h.items[0]).toContain("tool: Bash");
    expect(h.responses[0]).toContain("Do not call answer_permission until the user answers.");
  });
});

describe("RealtimeEventBridge progress", () => {
  it("sends the first progress line at once and never speaks", () => {
    const h = createHarness();

    h.bridge.push(progress("g1", "Running Bash(npm test)"));

    expect(h.items).toEqual(["Progress: Running Bash(npm test)"]);
    expect(h.responses).toHaveLength(0);
    expect(h.gate.acquireCalls).toBe(0);
  });

  it("coalesces a burst to the newest line, sent when the interval elapses", () => {
    const h = createHarness();

    h.bridge.push(progress("g1", "one"));
    h.clock.advance(SECOND);
    h.bridge.push(progress("g2", "two"));
    h.bridge.push(progress("g3", "three"));

    expect(h.items).toEqual(["Progress: one"]);

    h.clock.advance(7 * SECOND - 1);
    expect(h.items).toHaveLength(1);
    h.clock.advance(1);

    expect(h.items).toEqual(["Progress: one", "Progress: three"]);
    expect(h.responses).toHaveLength(0);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("honors a custom progress interval", () => {
    const h = createHarness({ progressMinIntervalMs: 2 * SECOND });

    h.bridge.push(progress("g1", "one"));
    h.bridge.push(progress("g2", "two"));
    h.clock.advance(2 * SECOND);

    expect(h.items).toEqual(["Progress: one", "Progress: two"]);
  });

  it("sends the next line immediately once the interval has passed", () => {
    const h = createHarness();

    h.bridge.push(progress("g1", "one"));
    h.clock.advance(8 * SECOND);
    h.bridge.push(progress("g2", "two"));

    expect(h.items).toEqual(["Progress: one", "Progress: two"]);
  });

  it("counts an undelivered progress line as pending", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(progress("g1", "one"));

    expect(h.bridge.pendingCount).toBe(1);

    h.sinkFailure.items = false;
    h.bridge.flush();

    expect(h.bridge.pendingCount).toBe(0);
  });

  it("retries a progress line whose send threw", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(progress("g1", "one"));
    h.sinkFailure.items = false;
    h.bridge.flush();

    expect(h.items).toEqual(["Progress: one"]);
  });

  it("does not let progress take the response slot from a spoken event", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(progress("g1", "one"));
    h.bridge.push(finished("f1"));
    h.responseDone();

    expect(h.responses).toHaveLength(1);
    expect(h.bridge.lastSpokenEventId).toBe("f1");
  });
});

describe("RealtimeEventBridge barge-in", () => {
  it("re-queues a cancelled spoken response once with a reminder, without resending the item", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.gate.responseActive = false;
    h.bridge.onResponseCancelled("f1");
    h.bridge.flush();

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(2);
    expect(h.responses[1]).toContain("Briefly remind the user");

    h.gate.responseActive = false;
    h.bridge.onResponseCancelled("f1");
    h.bridge.flush();

    expect(h.responses).toHaveLength(2);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("waits for the user to stop speaking before the re-queued announcement", () => {
    const h = createHarness();

    h.bridge.push(runError("e1"));
    h.gate.responseActive = false;
    h.gate.userSpeaking = true;
    h.bridge.onResponseCancelled("e1");
    h.bridge.flush();

    expect(h.responses).toHaveLength(1);

    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.responses).toHaveLength(2);
  });

  it("ignores a cancel for an event that was never spoken or is unknown", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));
    h.bridge.onResponseCancelled("f1");
    h.bridge.onResponseCancelled("nope");
    h.responseDone();

    expect(h.responses).toHaveLength(1);
  });

  it("does not speak a re-queued finished turn that has meanwhile gone stale", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.gate.responseActive = false;
    h.bridge.onResponseCancelled("f1");
    h.clock.advance(121 * SECOND);
    h.bridge.flush();

    expect(h.responses).toHaveLength(1);
  });

  it("gives a cancelled permission announcement its place back without spending re-announce budget", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    h.gate.responseActive = false;
    h.bridge.onResponseCancelled("p1");
    h.bridge.flush();
    for (let index = 0; index < 3; index += 1) {
      h.gate.responseActive = false;
      h.clock.advance(60 * SECOND);
    }

    expect(h.responses).toHaveLength(4);
    expect(h.responses[1]).toContain("Briefly remind");
  });
});

describe("RealtimeEventBridge dropPendingSpeech", () => {
  it("keeps queued items silent-delivered but never speaks them or re-announces a permission", () => {
    const h = createHarness();
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));
    h.bridge.push(permission("p1"));
    h.bridge.dropPendingSpeech();
    h.gate.responseActive = false;
    h.bridge.flush();
    h.clock.advance(5 * 60 * SECOND);

    expect(h.items).toHaveLength(2);
    expect(h.responses).toHaveLength(0);
    expect(h.bridge.pendingCount).toBe(0);
    expect(h.bridge.delivered).toEqual(["f1", "p1"]);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("cancels the pending re-announcement of an already announced permission", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    expect(h.responses).toHaveLength(1);
    expect(h.clock.pendingTimerCount).toBe(1);

    h.bridge.dropPendingSpeech();
    h.gate.responseActive = false;
    h.clock.advance(5 * 60 * SECOND);

    expect(h.responses).toHaveLength(1);
    expect(h.clock.pendingTimerCount).toBe(0);
  });
});

describe("RealtimeEventBridge permission re-announcement", () => {
  function advanceIdle(h: Harness, ms: number): void {
    h.gate.responseActive = false;
    h.clock.advance(ms);
  }

  it("re-announces at most twice, 60 s apart", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    h.gate.responseActive = false;
    h.clock.advance(60 * SECOND - 1);
    expect(h.responses).toHaveLength(1);
    h.clock.advance(1);
    expect(h.responses).toHaveLength(2);
    expect(h.responses[1]).toContain(
      "Briefly remind the user that the coding agent is still waiting",
    );

    advanceIdle(h, 60 * SECOND);
    expect(h.responses).toHaveLength(3);

    advanceIdle(h, 10 * 60 * SECOND);
    expect(h.responses).toHaveLength(3);
    expect(h.clock.pendingTimerCount).toBe(0);
    expect(h.items).toHaveLength(1);
  });

  it("stops re-announcing once the permission is resolved", () => {
    const h = createHarness();

    h.bridge.push(permission("p1", "req-1"));
    h.gate.responseActive = false;
    h.bridge.push({ type: "permission_resolved", requestId: "req-1" });

    expect(h.clock.pendingTimerCount).toBe(0);
    h.clock.advance(5 * 60 * SECOND);

    expect(h.responses).toHaveLength(1);
  });

  it("drops an unannounced permission that is resolved while the user is speaking", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(permission("p1", "req-1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-1" });
    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.responses).toHaveLength(0);
  });

  it("drops a permission request that arrives after it was already resolved", () => {
    const h = createHarness();

    h.bridge.push({ type: "permission_resolved", requestId: "req-1" });
    h.bridge.push(permission("p1", "req-1"));

    expect(h.calls).toHaveLength(0);
  });

  it("holds a due re-announcement while the user speaks and says it after", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    h.gate.responseActive = false;
    h.gate.userSpeaking = true;
    h.clock.advance(60 * SECOND);

    expect(h.responses).toHaveLength(1);

    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.responses).toHaveLength(2);
  });

  it("answers an already-announced permission only once its resolution is processed", () => {
    const h = createHarness();

    h.bridge.push(permission("p1", "req-1"));
    h.bridge.push({ type: "permission_resolved", requestId: "req-1" });
    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.items).toHaveLength(1);
  });
});

describe("RealtimeEventBridge staleness", () => {
  it("sends a stale finished turn silently but never speaks it", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(finished("f1"));
    h.clock.advance(121 * SECOND);
    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(0);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("sends a finished turn that went stale before the item could be sent, silently", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(finished("f1"));
    h.clock.advance(121 * SECOND);
    h.sinkFailure.items = false;
    h.bridge.flush();

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(0);
  });

  it("speaks a finished turn right at the age limit", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(finished("f1"));
    h.clock.advance(120 * SECOND);
    h.gate.userSpeaking = false;
    h.bridge.flush();

    expect(h.responses).toHaveLength(1);
  });

  it("honors a custom maxAgeMs", () => {
    const h = createHarness({ maxAgeMs: 10 * SECOND });
    h.gate.responseActive = true;

    h.bridge.push(finished("f1"));
    h.clock.advance(11 * SECOND);
    h.responseDone();

    expect(h.responses).toHaveLength(0);
  });

  it("still speaks an old error and an old permission", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(runError("e1"));
    h.bridge.push(permission("p1"));
    h.clock.advance(10 * 60 * SECOND);
    h.gate.userSpeaking = false;
    h.bridge.flush();
    const first = h.bridge.lastSpokenEventId;
    h.responseDone();

    expect([first, h.bridge.lastSpokenEventId]).toEqual(["p1", "e1"]);
  });

  it("sends a stale progress line silently", () => {
    const h = createHarness();
    h.sinkFailure.items = true;

    h.bridge.push(progress("g1", "old"));
    h.clock.advance(200 * SECOND);
    h.sinkFailure.items = false;
    h.bridge.flush();

    expect(h.items).toEqual(["Progress: old"]);
    expect(h.responses).toHaveLength(0);
  });

  it("still dedupes an event after its entry was pruned", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.responseDone();
    h.clock.advance(200 * SECOND);
    h.bridge.flush();
    h.bridge.push(finished("f1"));

    expect(h.items).toHaveLength(1);
    expect(h.responses).toHaveLength(1);
  });
});

describe("RealtimeEventBridge rotation and reconnect", () => {
  it("replays undelivered entries by priority and omits delivered, resolved and stale ones", () => {
    const h = createHarness();
    h.gate.responseActive = true;
    h.sinkFailure.items = true;

    h.bridge.push(finished("f1"));
    h.bridge.push(permission("p1"));
    h.bridge.push(runError("e1"));
    h.bridge.push(progress("g1", "x"));

    expect(h.bridge.replayUndelivered().map((event) => event.type)).toEqual([
      "permission_requested",
      "run_error",
      "turn_finished",
      "progress",
    ]);

    h.bridge.push({ type: "permission_resolved", requestId: "req-p1" });
    h.clock.advance(121 * SECOND);

    expect(h.bridge.replayUndelivered().map((event) => event.type)).toEqual(["run_error"]);
  });

  it("replays nothing once everything was delivered", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));

    expect(h.bridge.replayUndelivered()).toEqual([]);
  });

  it("re-sends recent items to a new session and announces a finished turn once more, then stops", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.responseDone();

    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.items).toHaveLength(2);
    expect(h.responses).toHaveLength(2);
    expect(h.responses[1]).toContain("Briefly remind");

    h.responseDone();
    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.items).toHaveLength(3);
    expect(h.responses).toHaveLength(2);
  });

  it("bounds announcements with a custom maxAnnouncements", () => {
    const h = createHarness({ maxAnnouncements: 1 });

    h.bridge.push(runError("e1"));
    h.responseDone();
    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.items).toHaveLength(2);
    expect(h.responses).toHaveLength(1);
  });

  it("does not re-send expired finished turns to a new session", () => {
    const h = createHarness();

    h.bridge.push(finished("f1"));
    h.responseDone();
    h.clock.advance(121 * SECOND);
    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.items).toHaveLength(1);
  });

  it("announces a never-spoken entry to the new session without spending extra budget", () => {
    const h = createHarness();
    h.gate.userSpeaking = true;

    h.bridge.push(runError("e1"));
    h.bridge.resetForNewSession();
    h.gate.userSpeaking = false;
    h.bridge.flush();
    h.responseDone();

    expect(h.responses).toHaveLength(1);
    expect(h.responses[0]).toContain("Announce briefly");
  });

  it("restarts the re-announce clock for an unresolved permission in a new session", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    h.gate.responseActive = false;
    h.bridge.resetForNewSession();
    h.bridge.flush();

    expect(h.clock.pendingTimerCount).toBe(1);
    expect(h.items).toHaveLength(2);
    expect(h.responses).toHaveLength(2);
  });

  it("leaves permission announcements bounded across sessions", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    for (let index = 0; index < 5; index += 1) {
      h.gate.responseActive = false;
      h.bridge.resetForNewSession();
      h.bridge.flush();
    }

    expect(h.responses).toHaveLength(3);
    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("does not re-arm a pending progress line as spoken", () => {
    const h = createHarness();

    h.bridge.push(progress("g1", "one"));
    h.bridge.push(progress("g2", "two"));
    h.bridge.resetForNewSession();
    h.clock.advance(8 * SECOND);

    expect(h.responses).toHaveLength(0);
  });
});

describe("RealtimeEventBridge lifecycle", () => {
  it("clears every timer on dispose and ignores later events", () => {
    const h = createHarness();

    h.bridge.push(permission("p1"));
    h.bridge.push(progress("g1", "one"));
    h.bridge.push(progress("g2", "two"));
    expect(h.clock.pendingTimerCount).toBe(2);

    h.bridge.dispose();

    expect(h.clock.pendingTimerCount).toBe(0);
    const before = h.calls.length;
    h.bridge.push(finished("f1"));
    h.bridge.flush();
    h.bridge.onResponseCancelled("p1");
    h.clock.advance(10 * 60 * SECOND);
    expect(h.calls).toHaveLength(before);
    expect(h.bridge.pendingCount).toBe(0);
  });

  it("is idempotent to dispose", () => {
    const h = createHarness();

    h.bridge.dispose();
    h.bridge.dispose();

    expect(h.clock.pendingTimerCount).toBe(0);
  });

  it("subscribes once in the constructor, delivers events, and unsubscribes on dispose", () => {
    let listener: ((event: RealtimeBridgeEvent) => void) | null = null;
    let unsubscribed = 0;
    const h = createHarness({
      subscribe: (next) => {
        listener = next;
        return () => {
          unsubscribed += 1;
        };
      },
    });

    listener!(finished("f1"));
    expect(h.items).toHaveLength(1);

    h.bridge.dispose();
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
