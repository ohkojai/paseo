import { describe, expect, it } from "vitest";
import {
  APPROVAL_REPROMPT_TEXT,
  DELEGATION_REQUEST_MAX_CHARS,
  DelegationRouter,
  matchesPromise,
  NOT_HEARD_NOTE_TEXT,
} from "./delegation-router.js";
import { ManualClock } from "./test-utils/manual-clock.js";

type Output =
  | { kind: "send"; text: string; delegationId: string | null }
  | { kind: "decide"; requestId: string; allow: boolean; delegationId: string | null }
  | { kind: "say"; text: string; delegationId: string | null }
  | { kind: "note"; text: string; delegationId: string };

function setup(options: { quietMs?: number; maxWaitMs?: number; fallbackWaitMs?: number } = {}) {
  const clock = new ManualClock();
  const outputs: Output[] = [];
  const router = new DelegationRouter({
    clock,
    ...options,
    sendToAgent: (input) => outputs.push({ kind: "send", ...input }),
    decidePermission: (input) => outputs.push({ kind: "decide", ...input }),
    say: (input) => outputs.push({ kind: "say", ...input }),
    note: (input) => outputs.push({ kind: "note", ...input }),
  });
  return { clock, router, outputs };
}

describe("DelegationRouter turn building", () => {
  it("sends one utterance after the transcript has been quiet for 700 ms", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "Run the ", startMs: 0, endMs: 500 });
    router.onUserTranscript({ delta: "tests please", startMs: 500, endMs: 1200 });
    router.onDelegationRequested({ id: "d1", offsetMs: 1300 });

    clock.advance(699);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([{ kind: "send", text: "Run the tests please", delegationId: "d1" }]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("measures quiet from the last delta, so a delegation after a long pause resolves at once", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run the tests", startMs: 0, endMs: 1000 });
    clock.advance(5000);
    router.onDelegationRequested({ id: "d1", offsetMs: 1100 });

    expect(outputs).toEqual([{ kind: "send", text: "run the tests", delegationId: "d1" }]);
  });

  it("extends the wait when deltas keep arriving after the delegation", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run ", startMs: 0, endMs: 300 });
    router.onDelegationRequested({ id: "d1", offsetMs: 400 });
    clock.advance(500);
    router.onUserTranscript({ delta: "the tests ", startMs: 600, endMs: 1000 });
    clock.advance(500);
    router.onUserTranscript({ delta: "in the server package", startMs: 1000, endMs: 1800 });
    clock.advance(699);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([
      { kind: "send", text: "run the tests in the server package", delegationId: "d1" },
    ]);
  });

  it("waits for the first delta when the delegation arrives before any transcript", () => {
    const { clock, router, outputs } = setup();
    router.onDelegationRequested({ id: "d1", offsetMs: 1000 });
    clock.advance(1500);
    expect(outputs).toEqual([]);

    router.onUserTranscript({ delta: "fix the build", startMs: 400, endMs: 1400 });
    clock.advance(699);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([{ kind: "send", text: "fix the build", delegationId: "d1" }]);
  });

  it("sends what it has at the ceiling when deltas never go quiet", () => {
    const { clock, router, outputs } = setup();
    router.onDelegationRequested({ id: "d1", offsetMs: 0 });
    for (let index = 0; index < 8; index += 1) {
      clock.advance(500);
      router.onUserTranscript({
        delta: `w${index} `,
        startMs: index * 500,
        endMs: index * 500 + 400,
      });
    }

    expect(outputs).toEqual([{ kind: "send", text: "w0 w1 w2 w3 w4", delegationId: "d1" }]);
    // w5..w7 arrived after the ceiling and now wait for the quiet that closes their turn.
    expect(router.hasOpenDelegation).toBe(false);
    expect(clock.pendingTimerCount).toBe(1);
    clock.advance(700);
    expect(outputs).toHaveLength(1);
    // Their turn waits for a delegation or the fallback; no promise was made.
    expect(clock.pendingTimerCount).toBe(1);
    clock.advance(2000);
    expect(outputs).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("drops an empty delegation at the ceiling with a note asking to repeat", () => {
    const { clock, router, outputs } = setup();
    router.onDelegationRequested({ id: "d1", offsetMs: 1000 });
    clock.advance(2999);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([{ kind: "note", text: NOT_HEARD_NOTE_TEXT, delegationId: "d1" }]);
    expect(router.hasOpenDelegation).toBe(false);
  });

  it("treats whitespace-only deltas as empty", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "  ", startMs: 0, endMs: 100 });
    router.onDelegationRequested({ id: "d1", offsetMs: 100 });
    clock.advance(3000);

    expect(outputs).toEqual([{ kind: "note", text: NOT_HEARD_NOTE_TEXT, delegationId: "d1" }]);
  });

  it("supersedes an unresolved delegation without output and keeps its words", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run the tests ", startMs: 0, endMs: 800 });
    router.onDelegationRequested({ id: "d1", offsetMs: 900 });
    clock.advance(300);
    router.onUserTranscript({ delta: "and fix failures", startMs: 1000, endMs: 1600 });
    router.onDelegationRequested({ id: "d2", offsetMs: 1700 });
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "send", text: "run the tests and fix failures", delegationId: "d2" },
    ]);
    expect(router.lastDelegationId()).toBe("d2");
  });

  it("does not repeat consumed words in the next delegation", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run the tests", startMs: 0, endMs: 1000 });
    router.onDelegationRequested({ id: "d1", offsetMs: 500 });
    clock.advance(700);
    router.onUserTranscript({ delta: " and then deploy", startMs: 6000, endMs: 7000 });
    router.onDelegationRequested({ id: "d2", offsetMs: 7100 });
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "send", text: "run the tests", delegationId: "d1" },
      { kind: "send", text: "and then deploy", delegationId: "d2" },
    ]);
  });

  it("ignores user words that ended before the last assistant speech", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "hello there ", startMs: 0, endMs: 900 });
    router.onAssistantTranscript({ delta: "Hi! How can I help?", startMs: 1000, endMs: 3000 });
    router.onUserTranscript({ delta: "check the lint output", startMs: 3500, endMs: 4800 });
    router.onDelegationRequested({ id: "d1", offsetMs: 4900 });
    clock.advance(700);

    expect(outputs).toEqual([{ kind: "send", text: "check the lint output", delegationId: "d1" }]);
  });

  it("does not let the automatic acknowledgement after the delegation hide the request", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run the tests", startMs: 1000, endMs: 2000 });
    router.onDelegationRequested({ id: "d1", offsetMs: 2100 });
    router.onAssistantTranscript({ delta: "Sure, on it.", startMs: 2200, endMs: 3000 });
    clock.advance(700);

    expect(outputs).toEqual([{ kind: "send", text: "run the tests", delegationId: "d1" }]);
  });

  it("keeps words that were spoken over the assistant's speech when it ends after the delegation", () => {
    const { clock, router, outputs } = setup();
    router.onAssistantTranscript({ delta: "The agent finished and", startMs: 0, endMs: 4000 });
    router.onUserTranscript({ delta: "stop and revert it", startMs: 3000, endMs: 4500 });
    router.onDelegationRequested({ id: "d1", offsetMs: 4600 });
    clock.advance(700);

    expect(outputs).toEqual([{ kind: "send", text: "stop and revert it", delegationId: "d1" }]);
  });

  it("preserves spaces from deltas, collapses whitespace and caps the length", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "  run\n", startMs: 0, endMs: 100 });
    router.onUserTranscript({ delta: " the   tests ", startMs: 100, endMs: 400 });
    router.onUserTranscript({ delta: "x".repeat(20_000), startMs: 400, endMs: 900 });
    router.onDelegationRequested({ id: "d1", offsetMs: 900 });
    clock.advance(700);

    const sent = outputs[0];
    expect(sent.kind).toBe("send");
    if (sent.kind === "send") {
      expect(sent.text.startsWith("run the tests xxx")).toBe(true);
      expect(sent.text.length).toBe(DELEGATION_REQUEST_MAX_CHARS);
    }
  });

  it("honors custom quiet and ceiling values", () => {
    const { clock, router, outputs } = setup({ quietMs: 100, maxWaitMs: 400 });
    router.onUserTranscript({ delta: "go", startMs: 0, endMs: 50 });
    router.onDelegationRequested({ id: "d1", offsetMs: 60 });
    clock.advance(100);
    expect(outputs).toEqual([{ kind: "send", text: "go", delegationId: "d1" }]);

    router.onDelegationRequested({ id: "d2", offsetMs: 6000 });
    clock.advance(400);
    expect(outputs[1]).toEqual({ kind: "note", text: NOT_HEARD_NOTE_TEXT, delegationId: "d2" });
  });
});

describe("DelegationRouter permission answers", () => {
  function ask(router: DelegationRouter, clock: ManualClock, id: string, text: string, at: number) {
    router.onUserTranscript({ delta: text, startMs: at, endMs: at + 300 });
    router.onDelegationRequested({ id, offsetMs: at + 400 });
    clock.advance(700);
  }

  it("turns an allow answer into a decision and does not send it to the agent", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    ask(router, clock, "d1", "yeah, go ahead", 0);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: "d1" },
    ]);
  });

  it("turns a deny answer into a decision", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "rm -rf build" });
    ask(router, clock, "d1", "No, don't.", 0);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: false, delegationId: "d1" },
    ]);
  });

  it("decides a request once; a repeated yes then goes to the agent", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    ask(router, clock, "d1", "yes", 0);
    ask(router, clock, "d2", "yes", 10_000);

    expect(outputs.map((output) => output.kind)).toEqual(["decide", "send"]);
  });

  it("asks again on an unclear answer, twice at most, then sends the text as a request", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    ask(router, clock, "d1", "what does it run", 0);
    ask(router, clock, "d2", "hmm let me think", 10_000);
    ask(router, clock, "d3", "show me the command first", 20_000);

    expect(outputs).toEqual([
      { kind: "say", text: APPROVAL_REPROMPT_TEXT, delegationId: "d1" },
      { kind: "say", text: APPROVAL_REPROMPT_TEXT, delegationId: "d2" },
      { kind: "send", text: "show me the command first", delegationId: "d3" },
    ]);

    ask(router, clock, "d4", "yes", 30_000);
    expect(outputs[3]).toEqual({
      kind: "decide",
      requestId: "perm-1",
      allow: true,
      delegationId: "d4",
    });
  });

  it("resets the unclear counter for a new approval request", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "a" });
    ask(router, clock, "d1", "what", 0);
    ask(router, clock, "d2", "what", 10_000);
    router.setPendingApproval({ requestId: "perm-2", summary: "b" });
    ask(router, clock, "d3", "what", 20_000);

    expect(outputs.map((output) => output.kind)).toEqual(["say", "say", "say"]);
  });

  it("keeps the counter when the same approval is set again", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "a" });
    ask(router, clock, "d1", "what", 0);
    ask(router, clock, "d2", "what", 10_000);
    router.setPendingApproval({ requestId: "perm-1", summary: "a" });
    ask(router, clock, "d3", "what", 20_000);

    expect(outputs.map((output) => output.kind)).toEqual(["say", "say", "send"]);
  });

  it("sends requests to the agent once the approval is cleared", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "a" });
    router.setPendingApproval(null);
    ask(router, clock, "d1", "yes", 0);

    expect(outputs).toEqual([{ kind: "send", text: "yes", delegationId: "d1" }]);
  });

  it("uses the approval state at resolution time, not at delegation time", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "yes", startMs: 0, endMs: 300 });
    router.onDelegationRequested({ id: "d1", offsetMs: 400 });
    router.setPendingApproval({ requestId: "perm-1", summary: "a" });
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: "d1" },
    ]);
  });
});

describe("DelegationRouter run binding", () => {
  it("returns the delegation bound to a run, or null", () => {
    const { router } = setup();
    router.bindRun("run-1", "d1");
    router.bindRun("run-2", "d2");

    expect(router.delegationForRun("run-1")).toBe("d1");
    expect(router.delegationForRun("run-2")).toBe("d2");
    expect(router.delegationForRun("run-3")).toBeNull();
  });

  it("tracks the last delegation id, including unresolved ones", () => {
    const { router } = setup();
    expect(router.lastDelegationId()).toBeNull();
    router.onDelegationRequested({ id: "d1", offsetMs: 0 });
    expect(router.lastDelegationId()).toBe("d1");
  });

  it("evicts the oldest binding beyond 64 runs", () => {
    const { router } = setup();
    for (let index = 0; index < 70; index += 1) {
      router.bindRun(`run-${index}`, `d${index}`);
    }

    expect(router.delegationForRun("run-0")).toBeNull();
    expect(router.delegationForRun("run-69")).toBe("d69");
  });
});

describe("DelegationRouter dispose", () => {
  it("cancels the timer, produces no output and ignores later input", () => {
    const { clock, router, outputs } = setup();
    router.onUserTranscript({ delta: "run the tests", startMs: 0, endMs: 500 });
    router.onDelegationRequested({ id: "d1", offsetMs: 600 });
    expect(clock.pendingTimerCount).toBe(1);

    router.dispose();
    expect(clock.pendingTimerCount).toBe(0);
    clock.advance(10_000);
    router.onDelegationRequested({ id: "d2", offsetMs: 9000 });

    expect(outputs).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
    expect(router.delegationForRun("x")).toBeNull();
  });
});

describe("matchesPromise", () => {
  it.each([
    "Sure, I'll run them now.",
    "Got it. I'll run the linter too.",
    "Will do, I'll include a clear commit message.",
    "Sure, running those now.",
    "Okay, running the tests now.",
    "I will start on that right away.",
    "I'm going to check the build.",
    "I\u2019ll take a look.",
    "Let me check that.",
    "On it.",
    "Okay, on it!",
    "I'm on it.",
    "Kicking off the tests.",
    "Sure thing, starting now.",
    "Starting the linter.",
    "I'm running the tests now.",
    "Okay, running it now.",
  ])("matches the commitment %j", (text) => {
    expect(matchesPromise(text)).toBe(true);
  });

  it.each([
    "Yep, loud and clear.",
    "It's editing three files at the moment.",
    "It's editing three files and running the tests.",
    "It's running the tests now.",
    "The agent is starting the build.",
    "They're kicking off the deploy.",
    "I'm doing well.",
    "Okay, no problem.",
    "You're welcome!",
    "Let me know if you need anything else.",
    "The tests are starting to pass.",
    "That depends on it.",
    "The agent is waiting for permission.",
    "",
  ])("does not match %j", (text) => {
    expect(matchesPromise(text)).toBe(false);
  });
});

describe("DelegationRouter fallback", () => {
  function userTurn(router: DelegationRouter, text: string, startMs = 0) {
    router.onUserTranscript({ delta: text, startMs, endMs: startMs + 1000 });
  }

  it("sends a quiet, undelegated turn the assistant promised to do, with a null delegation id", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter in the server package");
    clock.advance(1000);
    router.onAssistantTranscript({ delta: "Sure, I'll run it now.", startMs: 1500, endMs: 2500 });
    // quiet at 700, fallback wait 2000 more
    clock.advance(1699);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter in the server package", delegationId: null },
    ]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("sends nothing when the assistant made no commitment", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Can you hear me okay now");
    router.onAssistantTranscript({ delta: "Yep, loud and clear.", startMs: 1500, endMs: 2500 });
    clock.advance(10_000);

    expect(outputs).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("does not treat a plain status report as a commitment", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "What is the agent doing right now");
    router.onAssistantTranscript({
      delta: "It's editing three files and running the tests.",
      startMs: 1500,
      endMs: 3500,
    });
    clock.advance(10_000);

    expect(outputs).toEqual([]);
  });

  it.each([
    "run tests",
    "thanks",
    "thank you so much",
    "hey there",
    "Hello, how are you doing today",
    "thank you, that is great",
  ])("never sends %j even when the assistant promises something", (text) => {
    const { clock, router, outputs } = setup();
    userTurn(router, text);
    router.onAssistantTranscript({ delta: "Sure, I'll do that.", startMs: 1500, endMs: 2500 });
    clock.advance(10_000);

    expect(outputs).toEqual([]);
  });

  it("sends a request that merely starts with thanks", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Thanks, now run the tests");
    router.onAssistantTranscript({ delta: "On it.", startMs: 1500, endMs: 2000 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "send", text: "Thanks, now run the tests", delegationId: null },
    ]);
  });

  it("ignores assistant speech from before the turn ended", () => {
    const { clock, router, outputs } = setup();
    router.onAssistantTranscript({ delta: "I'll let you know.", startMs: 0, endMs: 900 });
    clock.advance(100);
    userTurn(router, "Please run the linter now", 1000);
    clock.advance(10_000);

    expect(outputs).toEqual([]);
  });

  it("does not fire when a delegation consumed the words inside the window", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter now");
    clock.advance(500);
    router.onDelegationRequested({ id: "d1", offsetMs: 1100 });
    router.onAssistantTranscript({ delta: "Sure, I'll run it.", startMs: 1300, endMs: 2300 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter now", delegationId: "d1" },
    ]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("drops a late delegation for already-consumed words silently, but remembers its id", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter now");
    router.onAssistantTranscript({ delta: "I'll run it.", startMs: 1300, endMs: 2300 });
    clock.advance(2700);
    expect(outputs).toHaveLength(1);

    router.onDelegationRequested({ id: "d1", offsetMs: 1100 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter now", delegationId: null },
    ]);
    expect(router.lastDelegationId()).toBe("d1");
    expect(router.hasOpenDelegation).toBe(false);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("lets a late delegation carry words spoken after the fallback", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter now");
    router.onAssistantTranscript({ delta: "I'll run it.", startMs: 1300, endMs: 2300 });
    clock.advance(2700);
    userTurn(router, "and also fix the failing test", 6000);
    router.onDelegationRequested({ id: "d2", offsetMs: 7100 });
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter now", delegationId: null },
      { kind: "send", text: "and also fix the failing test", delegationId: "d2" },
    ]);
  });

  it("still reports an unheard delegation when nothing was consumed by a turn", () => {
    const { clock, router, outputs } = setup();
    router.onDelegationRequested({ id: "d1", offsetMs: 1000 });
    clock.advance(3000);

    expect(outputs).toEqual([{ kind: "note", text: NOT_HEARD_NOTE_TEXT, delegationId: "d1" }]);
  });

  it("handles consecutive turns separately", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter now");
    router.onAssistantTranscript({ delta: "Sure, I'll run it.", startMs: 1300, endMs: 2300 });
    clock.advance(1500);
    userTurn(router, "And then update the changelog", 3000);
    router.onAssistantTranscript({ delta: "Will do.", startMs: 4000, endMs: 4500 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter now", delegationId: null },
      { kind: "send", text: "And then update the changelog", delegationId: null },
    ]);
  });

  it("honors a custom fallback wait", () => {
    const { clock, router, outputs } = setup({ fallbackWaitMs: 500 });
    userTurn(router, "Please run the linter now");
    router.onAssistantTranscript({ delta: "Will do.", startMs: 1300, endMs: 1800 });
    clock.advance(1199);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toHaveLength(1);
  });

  it("waits for an open delegation to resolve instead of racing it", () => {
    const { clock, router, outputs } = setup();
    userTurn(router, "Please run the linter now");
    router.onAssistantTranscript({ delta: "I'll do that.", startMs: 1300, endMs: 1800 });
    clock.advance(2650);
    router.onDelegationRequested({ id: "d1", offsetMs: 1200 });
    clock.advance(100);

    expect(outputs).toEqual([
      { kind: "send", text: "Please run the linter now", delegationId: "d1" },
    ]);
    clock.advance(10_000);
    expect(outputs).toHaveLength(1);
  });

  it("keeps one timer for all deadlines and none after dispose", () => {
    const { clock, router } = setup();
    userTurn(router, "Please run the linter now");
    router.onDelegationRequested({ id: "d1", offsetMs: 1200 });
    expect(clock.pendingTimerCount).toBe(1);
    router.dispose();
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("DelegationRouter immediate approval answers", () => {
  function userTurn(router: DelegationRouter, text: string, startMs = 0) {
    router.onUserTranscript({ delta: text, startMs, endMs: startMs + 600 });
  }

  it("classifies a completed turn once it is quiet, without any delegation", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "Yes, go ahead.");
    clock.advance(699);
    expect(outputs).toEqual([]);
    clock.advance(1);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: null },
    ]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("denies on a denial", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "rm -rf build" });
    userTurn(router, "No, don't.");
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: false, delegationId: null },
    ]);
  });

  it("drops the delegation that arrives later for the same words", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "yes");
    clock.advance(700);
    router.onDelegationRequested({ id: "d1", offsetMs: 800 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: null },
    ]);
    expect(router.lastDelegationId()).toBe("d1");
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("decides exactly once when the delegation arrives before the turn is quiet", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "yes");
    router.onDelegationRequested({ id: "d1", offsetMs: 700 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: "d1" },
    ]);
  });

  it("does not run the fallback for a turn that answered an approval", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "yes please go ahead and do it");
    router.onAssistantTranscript({ delta: "Okay, I'll approve it.", startMs: 2000, endMs: 3000 });
    clock.advance(10_000);

    expect(outputs.map((output) => output.kind)).toEqual(["decide"]);
  });

  it("reprompts twice on unclear turns, then sends the text; the approval stays pending", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "what does it run", 0);
    clock.advance(700);
    userTurn(router, "hmm let me think", 5000);
    clock.advance(700);
    userTurn(router, "show me the command first", 10_000);
    clock.advance(700);

    expect(outputs).toEqual([
      { kind: "say", text: APPROVAL_REPROMPT_TEXT, delegationId: null },
      { kind: "say", text: APPROVAL_REPROMPT_TEXT, delegationId: null },
      { kind: "send", text: "show me the command first", delegationId: null },
    ]);

    userTurn(router, "yes", 15_000);
    clock.advance(700);
    expect(outputs[3]).toEqual({
      kind: "decide",
      requestId: "perm-1",
      allow: true,
      delegationId: null,
    });
  });

  it("speaks the reprompt on the latest delegation id when one exists", () => {
    const { clock, router, outputs } = setup();
    router.onDelegationRequested({ id: "d0", offsetMs: 0 });
    clock.advance(3000);
    outputs.length = 0;
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "what does it run", 10_000);
    clock.advance(700);

    expect(outputs).toEqual([{ kind: "say", text: APPROVAL_REPROMPT_TEXT, delegationId: "d0" }]);
  });

  it("treats turns as ordinary requests once the approval is cleared", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "yes");
    clock.advance(700);
    userTurn(router, "now run the whole suite", 5000);
    router.onAssistantTranscript({ delta: "Sure, I'll run it.", startMs: 6000, endMs: 7000 });
    clock.advance(10_000);

    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: null },
      { kind: "send", text: "now run the whole suite", delegationId: null },
    ]);
  });

  it("classifies a second turn that completes while an earlier one is still forming", () => {
    const { clock, router, outputs } = setup();
    router.setPendingApproval({ requestId: "perm-1", summary: "run npm test" });
    userTurn(router, "yes", 0);
    clock.advance(300);
    userTurn(router, " go ahead", 600);
    clock.advance(700);

    // One turn: the deltas were less than quietMs apart.
    expect(outputs).toEqual([
      { kind: "decide", requestId: "perm-1", allow: true, delegationId: null },
    ]);
  });
});
