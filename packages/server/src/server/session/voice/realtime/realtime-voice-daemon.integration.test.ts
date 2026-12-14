import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentPromptInput } from "../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { DaemonClient } from "../../../test-utils/daemon-client.js";
import { createDaemonTestContext } from "../../../test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../../../test-utils/fake-agent-client.js";
import { LIVE_STOP_GUIDE_TEXT } from "./live-voice-session.js";
import {
  startFakeOpenAILiveServer,
  type FakeLiveServer,
} from "./test-utils/fake-openai-live-server.js";
import { baseConfig, micSilence, micSpeech, modelFrames } from "./test-utils/live-voice-harness.js";
import { toPcm16 } from "./test-utils/synthetic-audio.js";
import { unwrapVoiceRequest } from "./voice-request.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const WAIT = { timeout: 15_000, interval: 25 };
const MIC_FORMAT = "audio/pcm;rate=16000";

/** The daemon runs on the real clock, so the session must expire in the future (epoch seconds). */
function startFakeServer(options: Parameters<typeof startFakeOpenAILiveServer>[0] = {}) {
  return startFakeOpenAILiveServer({
    expiresAt: Math.floor(Date.now() / 1000) + 2 * 60 * 60,
    ...options,
  });
}

function promptText(prompt: AgentPromptInput): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt);
}

function micChunk(samples: Float64Array): string {
  return toPcm16(samples).toString("base64");
}

async function startDaemon(server: FakeLiveServer, options: { apiKey?: string } = {}) {
  const prompts: string[] = [];
  const steered: string[] = [];
  const systemPrompts: Array<string | undefined> = [];
  const interrupt = vi.fn();
  let releaseTurn: () => void = () => undefined;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const cwd = await mkdtemp(path.join(tmpdir(), "live-daemon-cwd-"));
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt, config) => {
        prompts.push(promptText(prompt));
        systemPrompts.push(config.systemPrompt);
      },
      beforeTurnComplete: () => turnGate,
      onInterrupt: interrupt,
      steerActiveTurn: async (prompt) => {
        steered.push(promptText(prompt));
        return { status: "accepted" };
      },
    }),
    speech: {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
      realtime: baseConfig({
        apiKey: options.apiKey ?? "sk-test-key",
        baseUrl: server.baseUrl,
      }),
    },
  });
  cleanups.push(async () => {
    releaseTurn();
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  });
  const agent = await ctx.client.createAgent({ provider: "claude", cwd });
  const received: SessionOutboundMessage[] = [];
  cleanups.push(ctx.client.subscribeRawMessages((message) => received.push(message)));
  return { ctx, agent, cwd, prompts, steered, systemPrompts, interrupt, releaseTurn, received };
}

function activityLogs(received: SessionOutboundMessage[], type: string): string[] {
  return received.flatMap((message) =>
    message.type === "activity_log" && message.payload.type === type
      ? [message.payload.content]
      : [],
  );
}

function appendsOf(server: FakeLiveServer, type: string): string[] {
  return server.received
    .filter((event) => event.type === type)
    .map((event) => String(event.content));
}

describe("live voice through the daemon", () => {
  it("opens a GPT-Live session with the agent context and leaves the agent's config alone", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, cwd, prompts, systemPrompts, releaseTurn } = await startDaemon(server);

    const response = await ctx.client.setVoiceMode(true, agent.id);

    expect(response).toMatchObject({ accepted: true, enabled: true, agentId: agent.id });
    const start = await server.nextClientEvent("session.start");
    expect(start.session).toMatchObject({
      model: "gpt-live-test",
      audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
      delegation: { type: "client" },
    });
    expect(JSON.stringify(start.session)).toContain(cwd);
    expect(server.upgradeRequests[0].headers.authorization).toBe("Bearer sk-test-key");

    await ctx.client.sendMessage(agent.id, "hello");
    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);
    expect(systemPrompts[0] ?? "").not.toContain("speak");
    releaseTurn();
  });

  it("forwards the mic, shows the transcript, and sends a delegated request to the agent as a voice request", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, received } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    await ctx.client.sendVoiceAudioChunk(micChunk(micSilence(400)), MIC_FORMAT);
    const append = await server.nextClientEvent("session.input_audio.append");
    expect(Buffer.from(append.audio as string, "base64").length).toBeGreaterThan(0);
    for (let chunk = 0; chunk < 4; chunk += 1) {
      await ctx.client.sendVoiceAudioChunk(micChunk(micSpeech(100)), MIC_FORMAT);
    }
    for (let chunk = 0; chunk < 8; chunk += 1) {
      await ctx.client.sendVoiceAudioChunk(micChunk(micSilence(100)), MIC_FORMAT);
    }

    server.sendInputTranscript("Please run the tests", 0, 1500);
    server.sendDelegationCreated("d1", 1600);

    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);
    expect(unwrapVoiceRequest(prompts[0]).text).toBe("Please run the tests");
    expect(prompts[0]).toContain("<spoken-input>");
    await vi.waitFor(
      () => expect(activityLogs(received, "transcript")).toContain("Please run the tests"),
      WAIT,
    );
    const states = received.flatMap((message) =>
      message.type === "voice_input_state" ? [message.payload.isSpeaking] : [],
    );
    expect(states).toEqual([true, false]);
  });

  it("speaks a finished turn as a commentary append for the delegation", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, releaseTurn } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");
    server.sendInputTranscript("Please run the tests", 0, 1500);
    server.sendDelegationCreated("d1", 1600);
    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);

    releaseTurn();

    const commentary = await server.nextClientEvent("session.commentary.append");
    expect(commentary).toMatchObject({ delegation_id: "d1" });
    expect(String(commentary.content)).toContain("finished its turn");
  });

  it("steers a running agent with a voice request instead of starting a second run", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, steered, releaseTurn } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");
    await ctx.client.sendMessage(agent.id, "keep working");
    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);

    server.sendInputTranscript("Also check the linter", 0, 1500);
    server.sendDelegationCreated("d1", 1600);

    await vi.waitFor(() => expect(steered).toHaveLength(1), WAIT);
    expect(unwrapVoiceRequest(steered[0]).text).toBe("Also check the linter");
    expect(prompts).toHaveLength(1);
    releaseTurn();
  });

  it("sends the request itself when the model promised work without delegating", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    server.sendInputTranscript("Please run the tests", 0, 1500);
    server.sendOutputTranscript("Sure, running the tests now.", 1800, 2600);

    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);
    expect(unwrapVoiceRequest(prompts[0]).text).toBe("Please run the tests");
  });

  it("forwards the model's speech as audio output frames", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, received } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    for (let frame = 0; frame < 4; frame += 1) {
      server.sendOutputAudio(modelFrames(100, "quiet"));
    }
    for (let frame = 0; frame < 5; frame += 1) {
      server.sendOutputAudio(modelFrames(100, "loud"));
    }

    const audioOutputs = () =>
      received.flatMap((message) => (message.type === "audio_output" ? [message.payload] : []));
    const totalBytes = () =>
      audioOutputs().reduce((total, chunk) => total + Buffer.from(chunk.audio, "base64").length, 0);
    await vi.waitFor(() => expect(totalBytes()).toBeGreaterThanOrEqual(5 * 4800), WAIT);
    const [first] = audioOutputs();
    expect(first).toMatchObject({ format: "pcm", isVoiceMode: true });
    expect(Buffer.from(first.audio, "base64").some((byte) => byte !== 0)).toBe(true);
    expect(totalBytes()).toBeLessThanOrEqual(6 * 4800);
  });

  it("answers the stop button without interrupting the agent's run", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, releaseTurn } = await startDaemon(server);
    const { client } = ctx;
    await client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");
    await client.sendMessage(agent.id, "keep working");
    await vi.waitFor(() => expect(prompts).toHaveLength(1), WAIT);

    await client.abortRequest();

    await vi.waitFor(
      () =>
        expect(appendsOf(server, "session.instructions.append")).toContain(LIVE_STOP_GUIDE_TEXT),
      WAIT,
    );
    const running = await client.fetchAgent(agent.id);
    expect(running?.agent.status).toBe("running");
    releaseTurn();
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
  });

  it("allows a blocked permission once when the user says yes, and confirms it", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");
    await ctx.client.sendMessage(agent.id, "run rm -f permission.txt");
    const announcement = await server.nextClientEvent("session.instructions.append");
    expect(String(announcement.content)).toContain("<say>The agent needs permission to use Bash");
    const blocked = await ctx.client.fetchAgent(agent.id);
    expect(blocked?.agent.pendingPermissions).toHaveLength(1);

    server.sendInputTranscript("Yes, go ahead.", 0, 1200);

    const confirmation = await server.nextClientEvent("session.instructions.append");
    expect(String(confirmation.content)).toContain("Approved.");
    await vi.waitFor(async () => {
      const resolved = await ctx.client.fetchAgent(agent.id);
      expect(resolved?.agent.pendingPermissions).toEqual([]);
    }, WAIT);
    expect(
      appendsOf(server, "session.instructions.append").filter((text) => text.includes("Approved.")),
    ).toHaveLength(1);
  });

  it("refuses voice mode with the vendor's message when the key is rejected", async () => {
    const server = await startFakeServer({
      rejectUpgrade: { status: 401, message: "Unauthorized" },
    });
    cleanups.push(() => server.close());
    const { ctx, agent } = await startDaemon(server);

    await expect(ctx.client.setVoiceMode(true, agent.id)).rejects.toThrow(/realtime_auth_failed/);
  });

  it.each(["disable", "disconnect"] as const)(
    "preserves the active spoken turn after voice %s",
    async (action) => {
      const server = await startFakeServer();
      cleanups.push(() => server.close());
      const { ctx, agent, prompts, interrupt, releaseTurn } = await startDaemon(server);
      const observer = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
      cleanups.push(() => observer.close());
      await observer.connect();
      await observer.fetchAgents({ subscribe: {} });
      await expect(ctx.client.setVoiceMode(true, agent.id)).resolves.toMatchObject({
        accepted: true,
        enabled: true,
        agentId: agent.id,
        engine: "realtime",
      });
      await server.nextClientEvent("session.start");
      server.sendInputTranscript("Please run the tests", 0, 1500);
      server.sendDelegationCreated("d1", 1600);
      const before = await observer.waitForAgentUpsert(
        agent.id,
        (snapshot) => snapshot.status === "running" && snapshot.activeTurn != null,
        WAIT.timeout,
      );
      expect(prompts.map((prompt) => unwrapVoiceRequest(prompt).text)).toEqual([
        "Please run the tests",
      ]);

      if (action === "disable") {
        await expect(ctx.client.setVoiceMode(false)).resolves.toMatchObject({
          accepted: true,
          enabled: false,
        });
        await ctx.client.audioPlayed("late-audio-ack");
      } else {
        await ctx.client.close();
      }

      await server.nextClientEvent("session.close");
      await vi.waitFor(() => expect(server.isClientConnected()).toBe(false), WAIT);
      const after = await observer.fetchAgent(agent.id);
      expect(after?.agent).toMatchObject({ status: "running", activeTurn: before.activeTurn });
      releaseTurn();
      await expect(observer.waitForFinish(agent.id, WAIT.timeout)).resolves.toMatchObject({
        status: "idle",
        final: { id: agent.id, status: "idle", activeTurn: null, attentionReason: "finished" },
        error: null,
      });
      expect(interrupt).not.toHaveBeenCalled();
      expect(server.upgradeRequests).toHaveLength(1);
    },
  );

  it("keeps a pending permission after voice disable and still accepts explicit agent cancellation", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, interrupt } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");
    await ctx.client.sendMessage(agent.id, "run rm -f permission.txt");
    await server.nextClientEvent("session.instructions.append");
    const blocked = await ctx.client.fetchAgent(agent.id);
    expect(blocked?.agent.pendingPermissions).toHaveLength(1);

    await ctx.client.setVoiceMode(false);
    const afterDisable = await ctx.client.fetchAgent(agent.id);
    expect(afterDisable?.agent.pendingPermissions).toEqual(blocked?.agent.pendingPermissions);
    expect(interrupt).not.toHaveBeenCalled();

    await ctx.client.cancelAgent(agent.id);
    expect(interrupt).toHaveBeenCalledOnce();
    const afterCancel = await ctx.client.fetchAgent(agent.id);
    expect(afterCancel?.agent).toMatchObject({
      status: "idle",
      activeTurn: null,
      pendingPermissions: [],
    });
  });

  it("stops the first agent's session when voice moves to a second agent", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, cwd } = await startDaemon(server);
    const second = await ctx.client.createAgent({ provider: "claude", cwd });
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    const response = await ctx.client.setVoiceMode(true, second.id);

    expect(response).toMatchObject({ accepted: true, agentId: second.id });
    await server.nextClientEvent("session.close");
    await vi.waitFor(() => expect(server.upgradeRequests).toHaveLength(2), WAIT);
    await server.nextClientEvent("session.start");
  });

  it("turns voice off and reports why when the vendor ends the conversation", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, received } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    server.sendClosed("content", 3);

    await vi.waitFor(() => {
      expect(received).toContainEqual(
        expect.objectContaining({
          type: "activity_log",
          payload: expect.objectContaining({
            type: "error",
            metadata: { voiceEnded: true, reasonCode: "content_blocked" },
          }),
        }),
      );
    }, WAIT);
    const again = await ctx.client.setVoiceMode(true, agent.id);
    expect(again).toMatchObject({ accepted: true, enabled: true });
  });

  it("refuses a second client session on an agent that already has live voice", async () => {
    const server = await startFakeServer();
    cleanups.push(() => server.close());
    const { ctx, agent } = await startDaemon(server);
    const other = new DaemonClient({ url: `ws://127.0.0.1:${ctx.daemon.port}/ws` });
    await other.connect();
    await other.fetchAgents({ subscribe: {} });
    cleanups.push(() => other.close());
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.start");

    await expect(other.setVoiceMode(true, agent.id)).rejects.toThrow(/realtime_agent_busy/);
    expect(server.upgradeRequests).toHaveLength(1);

    await ctx.client.setVoiceMode(false);
    await server.nextClientEvent("session.close");
    await expect(other.setVoiceMode(true, agent.id)).resolves.toMatchObject({ accepted: true });
  });
});
