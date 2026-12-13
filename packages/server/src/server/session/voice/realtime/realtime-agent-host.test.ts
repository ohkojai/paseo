import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import type { AgentManager } from "../../../agent/agent-manager.js";
import type { AgentMessageDelivery } from "../../../agent/agent-messages/index.js";
import type { SendDirectPromptParams } from "../../../agent/agent-prompt.js";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentTimelineItem,
} from "../../../agent/agent-sdk-types.js";
import type { AgentStorage } from "../../../agent/agent-storage.js";
import {
  createRealtimeAgentContextSource,
  createRealtimeAgentHost,
} from "./realtime-agent-host.js";
import { wrapVoiceRequest } from "./voice-request.js";

const AGENT_ID = "agent-1";
const logger = pino({ level: "silent" });

interface FakeAgent {
  lifecycle: "idle" | "running" | "error" | "closed";
  lastError?: string;
  session: object | null;
  cwd: string;
  provider: string;
  config: { title?: string; model?: string };
  runtimeInfo?: { model?: string };
}

class FakeAgentManager {
  agents = new Map<string, FakeAgent>();
  timeline: AgentTimelineItem[] = [];
  permissions: AgentPermissionRequest[] = [];
  permissionResponses: Array<{
    agentId: string;
    requestId: string;
    response: AgentPermissionResponse;
  }> = [];
  followUp: string | null = null;

  getAgent(id: string) {
    const agent = this.agents.get(id);
    return agent ? { ...agent } : null;
  }
  async fetchTimeline(id: string, { limit }: { limit: number }) {
    if (!this.agents.has(id)) throw new Error(`Unknown agent '${id}'`);
    return { rows: this.timeline.slice(-limit).map((item) => ({ item })) };
  }
  getPendingPermissions(id: string) {
    const agent = this.agents.get(id);
    if (!agent?.session) throw new Error(`Agent ${id} has no session`);
    return this.permissions;
  }
  async respondToPermission(agentId: string, requestId: string, response: AgentPermissionResponse) {
    this.permissionResponses.push({ agentId, requestId, response });
  }
}

function permission(id: string): AgentPermissionRequest {
  return {
    id,
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: "npm test" },
  } as unknown as AgentPermissionRequest;
}

function userMessage(text: string): AgentTimelineItem {
  return { type: "user_message", text };
}

function createFixture() {
  const manager = new FakeAgentManager();
  manager.agents.set(AGENT_ID, {
    lifecycle: "idle",
    session: {},
    cwd: "/work/parser",
    provider: "claude",
    config: { title: "Fix parser" },
    runtimeInfo: { model: "sonnet" },
  });
  const sendPrompt = vi.fn(async (_params: SendDirectPromptParams) => ({
    disposition: "turn_started" as const,
    started: Promise.resolve(),
  }));
  const interrupts: string[] = [];
  const agentMessages = { sendDirect: vi.fn() } as unknown as AgentMessageDelivery;
  const agentStorage = {} as AgentStorage;
  const host = createRealtimeAgentHost({
    agentManager: manager as unknown as AgentManager,
    agentStorage,
    agentMessages,
    interruptAgentIfRunning: async (agentId) => {
      interrupts.push(agentId);
    },
    logger,
    sendPrompt: sendPrompt as never,
  });
  return { manager, host, sendPrompt, interrupts, agentMessages, agentStorage };
}

describe("realtime agent host", () => {
  describe("sendVoiceRequest", () => {
    test("steers the wrapped text into the agent as a prompt carrying the client message id", async () => {
      const { host, sendPrompt, manager, agentMessages, agentStorage } = createFixture();

      await host.sendVoiceRequest(AGENT_ID, wrapVoiceRequest("run the tests"), {
        clientMessageId: "msg-1",
      });

      expect(sendPrompt).toHaveBeenCalledTimes(1);
      const params = sendPrompt.mock.calls[0][0];
      expect(params).toMatchObject({
        agentId: AGENT_ID,
        prompt: wrapVoiceRequest("run the tests"),
        messageId: "msg-1",
        activeTurnBehavior: "steer",
        agentManager: manager,
        agentMessages,
        agentStorage,
      });
    });

    test("does not clear the permissions the agent is blocked on", async () => {
      const { host, sendPrompt } = createFixture();

      await host.sendVoiceRequest(AGENT_ID, "text", { clientMessageId: "msg-1" });

      expect(sendPrompt.mock.calls[0][0].clearPendingPermissions).toBeFalsy();
    });

    test("rejects when the prompt path rejects", async () => {
      const { host, sendPrompt } = createFixture();
      sendPrompt.mockRejectedValueOnce(new Error("Agent is archived"));

      await expect(
        host.sendVoiceRequest(AGENT_ID, "text", { clientMessageId: "msg-1" }),
      ).rejects.toThrow("Agent is archived");
    });

    test("a started run that fails to begin does not reject the request", async () => {
      const { host, sendPrompt } = createFixture();
      sendPrompt.mockResolvedValueOnce({
        disposition: "turn_started",
        started: Promise.reject(new Error("provider did not start")),
      });

      await expect(
        host.sendVoiceRequest(AGENT_ID, "text", { clientMessageId: "msg-1" }),
      ).resolves.toBeUndefined();
    });

    test("a steered request resolves", async () => {
      const { host, sendPrompt } = createFixture();
      sendPrompt.mockResolvedValueOnce({ disposition: "steered" } as never);

      await expect(
        host.sendVoiceRequest(AGENT_ID, "text", { clientMessageId: "msg-1" }),
      ).resolves.toBeUndefined();
    });
  });

  describe("status and timeline", () => {
    test("reports the lifecycle, with the error only for an errored agent", async () => {
      const { host, manager } = createFixture();
      expect(await host.getStatus(AGENT_ID)).toEqual({ lifecycle: "idle", lastError: null });

      manager.agents.set(AGENT_ID, {
        ...manager.agents.get(AGENT_ID)!,
        lifecycle: "error",
        lastError: "provider crashed",
      });
      expect(await host.getStatus(AGENT_ID)).toEqual({
        lifecycle: "error",
        lastError: "provider crashed",
      });
    });

    test("fails for an unknown agent", async () => {
      const { host } = createFixture();
      await expect(host.getStatus("missing")).rejects.toThrow("Agent missing not found");
    });

    test("returns the newest timeline items, newest last", async () => {
      const { host, manager } = createFixture();
      manager.timeline = [userMessage("one"), userMessage("two"), userMessage("three")];

      expect(await host.getRecentTimelineItems(AGENT_ID, 2)).toEqual([
        userMessage("two"),
        userMessage("three"),
      ]);
    });
  });

  describe("permissions", () => {
    test("lists the agent's pending permissions", async () => {
      const { host, manager } = createFixture();
      manager.permissions = [permission("perm-1")];

      expect(await host.getPendingPermissions(AGENT_ID)).toEqual([permission("perm-1")]);
    });

    test("lists none for an agent without a live session", async () => {
      const { host, manager } = createFixture();
      manager.agents.set(AGENT_ID, { ...manager.agents.get(AGENT_ID)!, session: null });

      expect(await host.getPendingPermissions(AGENT_ID)).toEqual([]);
    });

    test("lists none for an unknown agent", async () => {
      const { host } = createFixture();
      expect(await host.getPendingPermissions("missing")).toEqual([]);
    });

    test("allow and deny map to the provider's permission response", async () => {
      const { host, manager } = createFixture();

      await host.respondToPermission(AGENT_ID, "perm-1", true);
      await host.respondToPermission(AGENT_ID, "perm-2", false);

      expect(manager.permissionResponses).toEqual([
        { agentId: AGENT_ID, requestId: "perm-1", response: { behavior: "allow" } },
        { agentId: AGENT_ID, requestId: "perm-2", response: { behavior: "deny" } },
      ]);
    });
  });

  test("interrupt goes through the session's interrupt path", async () => {
    const { host, interrupts } = createFixture();

    await host.interruptAgent(AGENT_ID);

    expect(interrupts).toEqual([AGENT_ID]);
  });
});

describe("realtime agent context source", () => {
  test("describes the agent from the manager", async () => {
    const { manager } = createFixture();
    manager.timeline = [userMessage("make it faster")];
    manager.permissions = [permission("perm-1")];
    const source = createRealtimeAgentContextSource({
      agentManager: manager as unknown as AgentManager,
      agentId: AGENT_ID,
    });

    expect(await source.getContext()).toEqual({
      title: "Fix parser",
      cwd: "/work/parser",
      provider: "claude",
      model: "sonnet",
      status: { lifecycle: "idle", lastError: null },
      pendingPermissions: [permission("perm-1")],
      recentItems: [userMessage("make it faster")],
    });
  });

  test("fails when the agent is gone", async () => {
    const { manager } = createFixture();
    const source = createRealtimeAgentContextSource({
      agentManager: manager as unknown as AgentManager,
      agentId: "missing",
    });

    await expect(source.getContext()).rejects.toThrow("Agent missing not found");
  });
});
