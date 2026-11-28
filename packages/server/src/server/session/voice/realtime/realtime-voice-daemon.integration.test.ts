import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentPromptInput } from "../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { createTestAgentClients } from "../../../test-utils/fake-agent-client.js";
import { createDaemonTestContext } from "../../../test-utils/daemon-test-context.js";
import { baseConfig } from "./test-utils/realtime-voice-harness.js";
import {
  startFakeOpenAIRealtimeServer,
  type FakeRealtimeClientEvent,
  type FakeRealtimeServer,
} from "./test-utils/fake-openai-realtime-server.js";
import { unwrapVoiceRequest } from "./voice-request.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function audioBase64(ms: number): string {
  return Buffer.alloc(ms * 48, 3).toString("base64");
}

function micChunk(): string {
  return Buffer.alloc(640, 1).toString("base64");
}

function promptText(prompt: AgentPromptInput): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt);
}

function createdItems(server: FakeRealtimeServer): unknown[] {
  return server.received.filter((event) => event.type === "conversation.item.create").map(itemOf);
}

function itemOf(event: FakeRealtimeClientEvent): unknown {
  return event.item;
}

function systemMessagesAbout(server: FakeRealtimeServer, word: string): unknown[] {
  return createdItems(server).filter((item) => {
    const text = JSON.stringify(item);
    return text.includes('"role":"system"') && text.toLowerCase().includes(word);
  });
}

async function startDaemon(server: FakeRealtimeServer) {
  const prompts: string[] = [];
  const systemPrompts: Array<string | undefined> = [];
  let releaseTurn: () => void = () => undefined;
  const turnGate = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const cwd = await mkdtemp(path.join(tmpdir(), "realtime-daemon-cwd-"));
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt, config) => {
        prompts.push(promptText(prompt));
        systemPrompts.push(config.systemPrompt);
      },
      beforeTurnComplete: () => turnGate,
    }),
    speech: {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
      realtime: baseConfig({ apiKey: "sk-test-key", baseUrl: server.baseUrl }),
    },
  });
  cleanups.push(async () => {
    releaseTurn();
    await ctx.cleanup();
    await rm(cwd, { recursive: true, force: true });
  });
  const agent = await ctx.client.createAgent({ provider: "claude", cwd });
  return { ctx, agent, prompts, systemPrompts, releaseTurn };
}

describe("realtime voice through the daemon", () => {
  it("runs a delegating turn over the websocket against the OpenAI vendor session", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, systemPrompts, releaseTurn } = await startDaemon(server);
    const { client } = ctx;
    const received: SessionOutboundMessage[] = [];
    cleanups.push(client.subscribeRawMessages((message) => received.push(message)));

    const response = await client.setVoiceMode(true, agent.id);
    expect(response).toMatchObject({ accepted: true, enabled: true, agentId: agent.id });
    expect((await server.nextClientEvent("session.update")).session).toMatchObject({
      model: "gpt-test",
    });
    expect(server.upgradeRequests[0].headers.authorization).toBe("Bearer sk-test-key");

    await client.sendVoiceAudioChunk(micChunk(), "audio/pcm;rate=16000");
    const append = await server.nextClientEvent("input_audio_buffer.append");
    expect(Buffer.from(append.audio as string, "base64").length).toBeGreaterThan(900);

    server.sendEvent({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    server.sendEvent({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    server.sendEvent({ type: "response.created", response: { id: "r1" } });
    for (let delta = 0; delta < 2; delta += 1) {
      server.sendEvent({
        type: "response.output_audio.delta",
        response_id: "r1",
        item_id: "a1",
        delta: audioBase64(300),
      });
    }
    server.sendEvent({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "u1",
      transcript: "run the tests",
    });
    server.sendEvent({
      type: "response.done",
      response: {
        id: "r1",
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "call-1",
            name: "ask_agent",
            arguments: '{"request":"run the tests"}',
            status: "completed",
          },
        ],
      },
    });

    await vi.waitFor(() => expect(prompts).toHaveLength(1));
    expect(unwrapVoiceRequest(prompts[0]).text).toBe("run the tests");
    expect(prompts[0]).toContain("<voice-request>");
    expect(systemPrompts[0] ?? "").not.toContain("speak");

    const states = received.flatMap((message) =>
      message.type === "voice_input_state" ? [message.payload.isSpeaking] : [],
    );
    expect(states).toEqual([true, false]);
    const audio = received.flatMap((message) =>
      message.type === "audio_output" ? [message.payload] : [],
    );
    expect(audio).toHaveLength(2);
    expect(audio[0]).toMatchObject({ format: "pcm", isVoiceMode: true });
    expect(audio.map((chunk) => chunk.isLastChunk)).toEqual([false, true]);
    // The audible reply is already playing, so the thinking-phase transcription_result is withheld.
    expect(
      received.some(
        (message) =>
          message.type === "activity_log" &&
          message.payload.type === "transcript" &&
          message.payload.content === "run the tests",
      ),
    ).toBe(true);

    await vi.waitFor(() =>
      expect(createdItems(server)).toContainEqual(
        expect.objectContaining({ type: "function_call_output", call_id: "call-1" }),
      ),
    );

    releaseTurn();
    await vi.waitFor(() => expect(systemMessagesAbout(server, "finished")).not.toHaveLength(0));
  });

  it("answers the client's stop button without interrupting the agent's run", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    cleanups.push(() => server.close());
    const { ctx, agent, prompts, releaseTurn } = await startDaemon(server);
    const { client } = ctx;
    await client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.update");
    await client.sendMessage(agent.id, "keep working");
    await vi.waitFor(() => expect(prompts).toHaveLength(1));

    server.sendEvent({ type: "response.created", response: { id: "r1" } });
    server.sendEvent({
      type: "response.output_audio.delta",
      response_id: "r1",
      item_id: "a1",
      delta: audioBase64(300),
    });
    await client.abortRequest();

    await server.nextClientEvent("response.cancel");
    const running = await client.fetchAgent(agent.id);
    expect(running?.agent.status).toBe("running");
    releaseTurn();
    await client.waitForAgentUpsert(agent.id, (snapshot) => snapshot.status === "idle");
  });

  it("refuses voice mode with the vendor's message when the connection is rejected", async () => {
    const server = await startFakeOpenAIRealtimeServer({
      rejectUpgrade: { status: 401, message: "Unauthorized" },
    });
    cleanups.push(() => server.close());
    const { ctx, agent } = await startDaemon(server);

    await expect(ctx.client.setVoiceMode(true, agent.id)).rejects.toThrow(/realtime_auth_failed/);
  });

  it("closes the vendor connection when voice mode is turned off", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    cleanups.push(() => server.close());
    const { ctx, agent } = await startDaemon(server);
    await ctx.client.setVoiceMode(true, agent.id);
    await server.nextClientEvent("session.update");

    const off = await ctx.client.setVoiceMode(false);

    expect(off).toMatchObject({ accepted: true, enabled: false });
    await vi.waitFor(() => expect(server.isClientConnected()).toBe(false));
  });
});
