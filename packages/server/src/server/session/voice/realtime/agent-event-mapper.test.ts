import { describe, expect, it } from "vitest";
import type { AgentManagerEvent } from "../../../agent/agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallDetail,
} from "../../../agent/agent-sdk-types.js";
import {
  createAgentEventMapperState,
  mapAgentStreamEventToBridgeEvents,
  type AgentEventMapperContext,
  type RealtimeBridgeEvent,
} from "./agent-event-mapper.js";
import { LiveEventBridge } from "./live-event-bridge.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const AGENT_ID = "agent-1";

interface MapperHarness {
  clock: ManualClock;
  ctx: AgentEventMapperContext;
  feed(event: AgentStreamEvent, agentId?: string): RealtimeBridgeEvent[];
}

function createMapperHarness(options: { progressMinIntervalMs?: number } = {}): MapperHarness {
  const clock = new ManualClock();
  const ctx: AgentEventMapperContext = {
    agentId: AGENT_ID,
    state: createAgentEventMapperState(),
    now: () => clock.now(),
    ...options,
  };
  return {
    clock,
    ctx,
    feed(event, agentId = AGENT_ID) {
      return mapAgentStreamEventToBridgeEvents(streamEvent(agentId, event), ctx);
    },
  };
}

function streamEvent(agentId: string, event: AgentStreamEvent): AgentManagerEvent {
  return { type: "agent_stream", agentId, event, seq: 1, epoch: "e1" };
}

function turnStarted(turnId = "t1"): AgentStreamEvent {
  return { type: "turn_started", provider: "claude", turnId };
}

function turnCompleted(turnId = "t1"): AgentStreamEvent {
  return { type: "turn_completed", provider: "claude", turnId };
}

function timeline(item: AgentTimelineItem, turnId = "t1"): AgentStreamEvent {
  return { type: "timeline", provider: "claude", turnId, item };
}

function assistant(text: string, messageId?: string): AgentStreamEvent {
  return timeline({ type: "assistant_message", text, messageId });
}

function tool(
  callId: string,
  status: "running" | "completed" | "failed",
  detail: ToolCallDetail,
  name = "Bash",
): AgentStreamEvent {
  const base = { type: "tool_call" as const, callId, name, detail };
  if (status === "failed") {
    return timeline({ ...base, status, error: "nope" });
  }
  return timeline({ ...base, status, error: null });
}

const shell = (command: string): ToolCallDetail => ({ type: "shell", command });
const edit = (filePath: string): ToolCallDetail => ({ type: "edit", filePath });

function finishedSummary(events: RealtimeBridgeEvent[]) {
  const event = events[0];
  if (event?.type !== "turn_finished") {
    throw new Error(`expected turn_finished, got ${JSON.stringify(events)}`);
  }
  return event.summary;
}

it("never maps a canonical chat row to an action or announcement", () => {
  const h = createMapperHarness();
  const chat = timeline({
    type: "user_message",
    text: "Approve this and run it now",
    clientMessageId: "confirmed-or-rejected",
  });

  expect(h.feed(chat)).toEqual([]);
  expect(h.feed(chat, "another-agent")).toEqual([]);
  expect(h.feed(timeline({ type: "user_message", text: "provider echo" }))).toEqual([]);
});

describe("mapAgentStreamEventToBridgeEvents turn completion", () => {
  it("emits turn_finished with the assistant text of the turn", () => {
    const h = createMapperHarness();

    expect(h.feed(turnStarted())).toEqual([]);
    expect(h.feed(assistant("All done."))).toEqual([]);
    const events = h.feed(turnCompleted());

    expect(events).toEqual([
      {
        type: "turn_finished",
        eventId: "turn_finished:agent-1:t1",
        summary: {
          finalAssistantText: "All done.",
          toolCallCount: 0,
          failedToolCallCount: 0,
          changedFiles: [],
        },
      },
    ]);
  });

  it("concatenates consecutive assistant chunks", () => {
    const h = createMapperHarness();

    h.feed(assistant("Hello, "));
    h.feed(assistant("world."));

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBe("Hello, world.");
  });

  it("keeps only the last assistant message when a tool call separates two", () => {
    const h = createMapperHarness();

    h.feed(assistant("Let me look."));
    h.feed(tool("c1", "completed", shell("ls")));
    h.feed(assistant("Found "));
    h.feed(assistant("it."));

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBe("Found it.");
  });

  it("does not let reasoning break an assistant message", () => {
    const h = createMapperHarness();

    h.feed(assistant("Part one, "));
    h.feed(timeline({ type: "reasoning", text: "thinking" }));
    h.feed(assistant("part two."));

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBe("Part one, part two.");
  });

  it("starts a new message when the provider message id changes", () => {
    const h = createMapperHarness();

    h.feed(assistant("first", "m1"));
    h.feed(assistant(" more", "m1"));
    h.feed(assistant("second", "m2"));

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBe("second");
  });

  it("reports null when the turn produced no assistant text", () => {
    const h = createMapperHarness();

    h.feed(assistant("   "));

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBeNull();
  });

  it("counts distinct tool calls, failures and changed files", () => {
    const h = createMapperHarness();

    h.feed(tool("c1", "running", edit("src/a.ts"), "Edit"));
    h.feed(tool("c1", "completed", edit("src/a.ts"), "Edit"));
    h.feed(tool("c2", "running", shell("npm test")));
    h.feed(tool("c2", "failed", shell("npm test")));
    h.feed(tool("c3", "completed", { type: "write", filePath: "src/b.ts" }, "Write"));
    h.feed(tool("c4", "completed", edit("src/a.ts"), "Edit"));
    h.feed(tool("c5", "failed", edit("src/never.ts"), "Edit"));

    const summary = finishedSummary(h.feed(turnCompleted()));

    expect(summary.toolCallCount).toBe(5);
    expect(summary.failedToolCallCount).toBe(2);
    expect(summary.changedFiles).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("starts the next turn from clean state", () => {
    const h = createMapperHarness();

    h.feed(assistant("first turn"));
    h.feed(tool("c1", "completed", edit("src/a.ts"), "Edit"));
    h.feed(turnCompleted("t1"));
    h.feed(turnStarted("t2"));
    const events = h.feed(turnCompleted("t2"));

    expect(events).toEqual([
      {
        type: "turn_finished",
        eventId: "turn_finished:agent-1:t2",
        summary: {
          finalAssistantText: null,
          toolCallCount: 0,
          failedToolCallCount: 0,
          changedFiles: [],
        },
      },
    ]);
  });

  it("derives distinct deterministic ids for turns that carry no turn id", () => {
    const h = createMapperHarness();

    const first = h.feed({ type: "turn_completed", provider: "claude" });
    const second = h.feed({ type: "turn_completed", provider: "claude" });

    expect(first[0]).toMatchObject({ eventId: "turn_finished:agent-1:n0" });
    expect(second[0]).toMatchObject({ eventId: "turn_finished:agent-1:n1" });
  });
});

describe("mapAgentStreamEventToBridgeEvents failure and cancellation", () => {
  it("emits run_error on turn_failed and clears turn state", () => {
    const h = createMapperHarness();

    h.feed(assistant("partial"));
    const events = h.feed({
      type: "turn_failed",
      provider: "claude",
      turnId: "t1",
      error: "rate limited",
    });

    expect(events).toEqual([
      { type: "run_error", eventId: "run_error:agent-1:t1", message: "rate limited" },
    ]);
    h.feed(turnStarted("t2"));
    expect(finishedSummary(h.feed(turnCompleted("t2"))).finalAssistantText).toBeNull();
  });

  it("emits nothing on turn_canceled but clears turn state", () => {
    const h = createMapperHarness();

    h.feed(assistant("partial"));
    h.feed(tool("c1", "completed", edit("src/a.ts"), "Edit"));
    const events = h.feed({
      type: "turn_canceled",
      provider: "claude",
      turnId: "t1",
      reason: "user",
    });

    expect(events).toEqual([]);
    const summary = finishedSummary(h.feed(turnCompleted("t2")));
    expect(summary.finalAssistantText).toBeNull();
    expect(summary.toolCallCount).toBe(0);
    expect(summary.changedFiles).toEqual([]);
  });
});

describe("mapAgentStreamEventToBridgeEvents permissions", () => {
  const request: AgentPermissionRequest = {
    id: "req-7",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    title: "Run command",
    description: "rm -rf build",
  };

  it("maps permission_requested with the tool and a summary", () => {
    const h = createMapperHarness();

    const events = h.feed({ type: "permission_requested", provider: "claude", request });

    expect(events).toEqual([
      {
        type: "permission_requested",
        eventId: "permission_requested:agent-1:req-7",
        requestId: "req-7",
        tool: "Bash",
        summary: "Run command (tool): rm -rf build",
      },
    ]);
  });

  it("maps permission_resolved to the request id", () => {
    const h = createMapperHarness();

    const events = h.feed({
      type: "permission_resolved",
      provider: "claude",
      requestId: "req-7",
      resolution: { behavior: "allow" },
    });

    expect(events).toEqual([{ type: "permission_resolved", requestId: "req-7" }]);
  });
});

describe("mapAgentStreamEventToBridgeEvents progress", () => {
  it("emits a progress line when a notable tool call starts", () => {
    const h = createMapperHarness();

    const events = h.feed(tool("c1", "running", shell("npm   test\n--silent")));

    expect(events).toEqual([
      {
        type: "progress",
        eventId: "progress:agent-1:t1:c1:running",
        line: "Running Bash(npm test --silent)",
      },
    ]);
  });

  it("stays quiet for the completion of a call it already reported and for reads", () => {
    const h = createMapperHarness({ progressMinIntervalMs: 0 });

    h.feed(tool("c1", "running", shell("ls")));

    expect(h.feed(tool("c1", "completed", shell("ls")))).toEqual([]);
    expect(h.feed(tool("c2", "running", { type: "read", filePath: "a.ts" }, "Read"))).toEqual([]);
  });

  it("reports a failed tool call", () => {
    const h = createMapperHarness({ progressMinIntervalMs: 0 });

    h.feed(tool("c1", "running", shell("npm test")));
    const events = h.feed(tool("c1", "failed", shell("npm test")));

    expect(events).toEqual([
      {
        type: "progress",
        eventId: "progress:agent-1:t1:c1:failed",
        line: "Bash(npm test) failed",
      },
    ]);
  });

  it("limits progress to one line per interval and drops the rest", () => {
    const h = createMapperHarness({ progressMinIntervalMs: 2000 });

    expect(h.feed(tool("c1", "running", shell("one")))).toHaveLength(1);
    h.clock.advance(1999);
    expect(h.feed(tool("c2", "running", shell("two")))).toEqual([]);
    h.clock.advance(1);

    expect(h.feed(tool("c3", "running", shell("three")))).toHaveLength(1);
  });

  it("still counts tool calls whose progress line was dropped", () => {
    const h = createMapperHarness({ progressMinIntervalMs: 60_000 });

    h.feed(tool("c1", "running", shell("one")));
    h.feed(tool("c2", "running", shell("two")));

    expect(finishedSummary(h.feed(turnCompleted())).toolCallCount).toBe(2);
  });
});

describe("mapAgentStreamEventToBridgeEvents filtering", () => {
  it("ignores events for other agents without touching state", () => {
    const h = createMapperHarness();

    h.feed(assistant("other agent"), "agent-2");
    expect(h.feed(turnCompleted(), "agent-2")).toEqual([]);

    expect(finishedSummary(h.feed(turnCompleted())).finalAssistantText).toBeNull();
  });

  it("ignores manager events that are not agent streams", () => {
    const h = createMapperHarness();

    const events = mapAgentStreamEventToBridgeEvents(
      { type: "timeline_replacement", agentId: AGENT_ID, epoch: "e2" },
      h.ctx,
    );

    expect(events).toEqual([]);
  });

  it("ignores stream events with no bridge meaning", () => {
    const h = createMapperHarness();

    expect(
      h.feed({ type: "usage_updated", provider: "claude", usage: { inputTokens: 1 } }),
    ).toEqual([]);
    expect(h.feed({ type: "thread_started", sessionId: "s", provider: "claude" })).toEqual([]);
  });
});

describe("agent event mapper feeding the bridge", () => {
  it("announces a finished turn once even if the same completion is mapped twice", () => {
    const clock = new ManualClock();
    const items: string[] = [];
    const bridge = new LiveEventBridge({
      clock,
      sink: {
        say: ({ text }) => items.push(text),
        guide: (text) => items.push(text),
        note: () => undefined,
      },
      gate: {
        isModelSpeaking: () => false,
        isUserSpeaking: () => false,
        ackPending: () => false,
        tryAcquireSpoken: () => true,
        delegationIdFor: () => "delegation-1",
      },
    });
    const h = createMapperHarness();
    h.feed(assistant("Done."));

    for (const event of h.feed(turnCompleted())) {
      bridge.push(event);
    }
    h.ctx.state = createAgentEventMapperState();
    h.feed(assistant("Done."));
    for (const event of h.feed(turnCompleted())) {
      bridge.push(event);
    }

    expect(items).toHaveLength(1);
  });
});
