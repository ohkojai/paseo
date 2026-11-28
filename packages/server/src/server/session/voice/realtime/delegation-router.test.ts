import { describe, expect, it } from "vitest";
import {
  APPROVAL_REPROMPT_TEXT,
  DELEGATION_REQUEST_MAX_CHARS,
  DelegationRouter,
  NOT_HEARD_NOTE_TEXT,
} from "./delegation-router.js";
import { ManualClock } from "./test-utils/manual-clock.js";

type Output =
  | { kind: "send"; text: string; delegationId: string }
  | { kind: "decide"; requestId: string; allow: boolean; delegationId: string }
  | { kind: "say"; text: string; delegationId: string }
  | { kind: "note"; text: string; delegationId: string };

function setup(options: { quietMs?: number; maxWaitMs?: number } = {}) {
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
