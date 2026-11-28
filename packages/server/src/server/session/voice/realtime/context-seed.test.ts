import { describe, expect, it } from "vitest";
import type { AgentPermissionRequest, AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import {
  AGENT_CONTEXT_MAX_CHARS,
  buildAgentContextItem,
  buildRealtimeInstructions,
  buildTranscriptTailItems,
  type AgentContextInput,
} from "./context-seed.js";
import { wrapVoiceRequest } from "./voice-request.js";

function contextInput(overrides: Partial<AgentContextInput> = {}): AgentContextInput {
  return {
    title: "Fix login",
    cwd: "/work/app",
    provider: "claude",
    model: "sonnet",
    status: { lifecycle: "idle", lastError: null },
    pendingPermissions: [],
    recentItems: [],
    ...overrides,
  };
}

function contextText(overrides: Partial<AgentContextInput> = {}): string {
  const item = buildAgentContextItem(contextInput(overrides));
  if (item.type !== "message") {
    throw new Error("expected a message item");
  }
  return item.text;
}

function assistant(text: string): AgentTimelineItem {
  return { type: "assistant_message", text };
}

describe("buildRealtimeInstructions", () => {
  const text = buildRealtimeInstructions({
    agentTitle: "Fix login",
    cwd: "/work/app",
    provider: "claude",
    model: "sonnet",
  });

  it("names the agent and its environment", () => {
    expect(text).toContain('"Fix login"');
    expect(text).toContain("claude");
    expect(text).toContain("sonnet");
    expect(text).toContain("/work/app");
  });

  it("states the delegation rules and tool names", () => {
    for (const phrase of [
      "thin front end",
      "ask_agent",
      "Never state repository facts from memory",
      "brief spoken sentence",
      "one or two sentences",
      "wait_for_user",
      "Messages from the system",
      "summarize",
    ]) {
      expect(text).toContain(phrase);
    }
  });

  it("does not mention a speak tool or a voice prompt block", () => {
    expect(text).not.toMatch(/\bspeak tool\b|<voice-request>/);
  });

  it("omits the model when unknown and bounds a huge title", () => {
    const bounded = buildRealtimeInstructions({
      agentTitle: "t".repeat(5000),
      cwd: "/x",
      provider: "codex",
      model: null,
    });

    expect(bounded).not.toContain("model");
    expect(bounded.length).toBeLessThan(3000);
  });
});

describe("buildAgentContextItem", () => {
  it("returns a system message with the agent facts", () => {
    const item = buildAgentContextItem(contextInput());

    expect(item.type).toBe("message");
    expect(item).toMatchObject({ role: "system" });
    const text = contextText();
    expect(text).toContain("Title: Fix login");
    expect(text).toContain("Directory: /work/app");
    expect(text).toContain("Provider: claude");
    expect(text).toContain("Model: sonnet");
    expect(text).toContain("Status: idle");
    expect(text).toContain("Pending permissions: none");
    expect(text).toContain("Recent activity: none");
  });

  it("lists pending permissions and the last error", () => {
    const permission: AgentPermissionRequest = {
      id: "perm-1",
      provider: "claude",
      name: "Bash",
      kind: "tool",
      title: "Run rm -rf build",
    };

    const text = contextText({
      status: { lifecycle: "error", lastError: "boom" },
      pendingPermissions: [permission],
    });

    expect(text).toContain("Status: error");
    expect(text).toContain("Last error: boom");
    expect(text).toContain("- perm-1: Run rm -rf build (tool)");
  });

  it("digests items oldest first with truncation, one-liners, and voice tags", () => {
    const text = contextText({
      recentItems: [
        { type: "user_message", text: wrapVoiceRequest("add a retry") },
        { type: "reasoning", text: "thinking hard" },
        {
          type: "tool_call",
          callId: "t1",
          name: "Edit",
          status: "completed",
          error: null,
          detail: { type: "edit", filePath: "/work/app/login.ts" },
        },
        {
          type: "tool_call",
          callId: "t2",
          name: "Bash",
          status: "failed",
          error: "exit 1",
          detail: { type: "shell", command: "npm test" },
        },
        assistant("a".repeat(2000)),
      ],
    });

    const lines = text.split("\n");
    const activity = lines.slice(lines.indexOf("Recent activity (oldest first):") + 1);
    expect(activity).toEqual([
      "user (via voice): add a retry",
      "tool: Edit(/work/app/login.ts)",
      "tool: Bash(npm test) [failed]",
      `assistant: ${"a".repeat(599)}…`,
    ]);
    expect(text).not.toContain("voice-request");
    expect(text).not.toContain("thinking hard");
  });

  it("keeps only the newest items when there are many", () => {
    const items = Array.from({ length: 100 }, (_, index) => assistant(`item ${index}`));

    const lines = contextText({ recentItems: items }).split("\n");

    const activity = lines.slice(lines.indexOf("Recent activity (oldest first):") + 1);
    expect(activity).toHaveLength(30);
    expect(activity[0]).toBe("assistant: item 70");
    expect(activity.at(-1)).toBe("assistant: item 99");
  });

  it("never exceeds the character budget, whatever the input", () => {
    const items = Array.from({ length: 200 }, (_, index) =>
      assistant(`${index} ${"y".repeat(5000)}`),
    );
    const permissions = Array.from({ length: 50 }, (_, index) => ({
      id: `perm-${index}-${"i".repeat(500)}`,
      provider: "claude",
      name: "Bash",
      kind: "tool" as const,
      description: "d".repeat(5000),
    }));

    const text = contextText({
      title: "T".repeat(10_000),
      cwd: "/c".repeat(10_000),
      status: { lifecycle: "error", lastError: "e".repeat(10_000) },
      pendingPermissions: permissions,
      recentItems: items,
    });

    expect(text.length).toBeLessThanOrEqual(AGENT_CONTEXT_MAX_CHARS);
    expect(text).toContain("(40 more not shown)");
    expect(text).toContain("assistant: 199 ");
    expect(text.endsWith("…")).toBe(true);
  });

  it("drops the oldest digest lines to fit when the budget is tight", () => {
    const items = Array.from({ length: 30 }, (_, index) =>
      assistant(`${String(index).padStart(2, "0")}${"z".repeat(598)}`),
    );

    const text = contextText({ recentItems: items });

    expect(text.length).toBeLessThanOrEqual(AGENT_CONTEXT_MAX_CHARS);
    expect(text).toContain("assistant: 29");
    expect(text).not.toContain("assistant: 00");
  });
});

describe("buildTranscriptTailItems", () => {
  const utterance = (role: "user" | "assistant", text: string) => ({ role, text });

  it("returns nothing for an empty list", () => {
    expect(buildTranscriptTailItems([])).toEqual([]);
  });

  it("maps utterances to chronological message items and skips blank ones", () => {
    expect(
      buildTranscriptTailItems([
        utterance("user", " hello "),
        utterance("assistant", "   "),
        utterance("assistant", "hi there"),
      ]),
    ).toEqual([
      { type: "message", role: "user", text: "hello" },
      { type: "message", role: "assistant", text: "hi there" },
    ]);
  });

  it("keeps the newest maxTurns utterances", () => {
    const utterances = Array.from({ length: 25 }, (_, index) => utterance("user", `u${index}`));

    const items = buildTranscriptTailItems(utterances);

    expect(items).toHaveLength(20);
    expect(items[0]).toMatchObject({ text: "u5" });
    expect(items.at(-1)).toMatchObject({ text: "u24" });
  });

  it("keeps exactly maxChars and drops the oldest utterance when over", () => {
    const exact = [utterance("user", "a".repeat(30)), utterance("assistant", "b".repeat(30))];
    const over = [
      utterance("user", "c"),
      utterance("user", "a".repeat(30)),
      utterance("assistant", "b".repeat(30)),
    ];

    expect(buildTranscriptTailItems(exact, 20, 60)).toHaveLength(2);
    expect(
      buildTranscriptTailItems(over, 20, 60).map((item) => item.type === "message" && item.text),
    ).toEqual(["a".repeat(30), "b".repeat(30)]);
  });

  it("stops at the first older utterance that does not fit instead of skipping it", () => {
    const items = buildTranscriptTailItems(
      [
        utterance("user", "x"),
        utterance("assistant", "a".repeat(100)),
        utterance("user", "b".repeat(10)),
      ],
      20,
      50,
    );

    expect(items).toEqual([{ type: "message", role: "user", text: "b".repeat(10) }]);
  });

  it("truncates a single huge newest utterance to the budget", () => {
    const items = buildTranscriptTailItems([
      utterance("user", "old"),
      utterance("assistant", "h".repeat(100_000)),
    ]);

    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({ type: "message", role: "assistant", text: `${"h".repeat(5999)}…` });
  });

  it("honors zero limits", () => {
    expect(buildTranscriptTailItems([utterance("user", "hi")], 0)).toEqual([]);
    expect(buildTranscriptTailItems([utterance("user", "hi")], 20, 0)).toEqual([]);
  });
});
