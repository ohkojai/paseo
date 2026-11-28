import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RealtimeVoiceSession } from "./realtime-voice-session.js";
import {
  startFakeOpenAIRealtimeServer,
  type FakeRealtimeServer,
} from "./test-utils/fake-openai-realtime-server.js";
import {
  FakeHost,
  AGENT_ID,
  SECOND,
  audioOutputs,
  baseConfig,
  voiceStates,
} from "./test-utils/realtime-voice-harness.js";
import { ManualClock } from "./test-utils/manual-clock.js";
import { OpenAIRealtimeSession } from "./vendor/openai-realtime.js";
import { unwrapVoiceRequest } from "./voice-request.js";
import type { SessionOutboundMessage } from "../../../messages.js";

const logger = pino({ level: "silent" });
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

function audioBase64(ms: number): string {
  return Buffer.alloc(ms * 48, 3).toString("base64");
}

async function startEngine(server: FakeRealtimeServer) {
  const host = new FakeHost();
  const emitted: SessionOutboundMessage[] = [];
  const clock = new ManualClock();
  const engine = new RealtimeVoiceSession({
    agentId: AGENT_ID,
    config: baseConfig(),
    createVendorSession: () =>
      new OpenAIRealtimeSession({ apiKey: "sk-test-key", baseUrl: server.baseUrl, logger }),
    host,
    contextSource: {
      getContext: async () => ({
        title: "Fix parser",
        cwd: "/work/parser",
        provider: "claude",
        model: "sonnet",
        status: { lifecycle: "idle", lastError: null },
        pendingPermissions: [],
        recentItems: [],
      }),
    },
    subscribeAgentEvents: () => () => undefined,
    emit: (message) => {
      emitted.push(message);
    },
    onEnded: () => undefined,
    logger,
    clock,
  });
  cleanups.push(() => engine.cleanup());
  await engine.start();
  return { engine, host, emitted, clock };
}

describe("RealtimeVoiceSession against the OpenAI vendor session", () => {
  it("runs a delegating turn and a barge-in end to end over the wire protocol", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    cleanups.push(() => server.close());
    const { engine, host, emitted } = await startEngine(server);

    const sessionUpdate = await server.nextClientEvent("session.update");
    expect(sessionUpdate.session).toMatchObject({
      model: "gpt-test",
      tools: expect.arrayContaining([expect.objectContaining({ name: "ask_agent" })]),
    });
    const seed = await server.nextClientEvent("conversation.item.create");
    expect(JSON.stringify(seed.item)).toContain("Fix parser");

    engine.handleAudioChunk(Buffer.alloc(640, 1).toString("base64"), "audio/pcm;rate=16000");
    const append = await server.nextClientEvent("input_audio_buffer.append");
    expect(Buffer.from(append.audio as string, "base64").length).toBeGreaterThan(900);

    server.sendEvent({ type: "input_audio_buffer.speech_started", item_id: "u1" });
    server.sendEvent({ type: "input_audio_buffer.speech_stopped", item_id: "u1" });
    server.sendEvent({ type: "response.created", response: { id: "r1" } });
    for (let delta = 0; delta < 3; delta += 1) {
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
      transcript: "fix the parser",
    });
    server.sendEvent({
      type: "response.output_audio_transcript.done",
      item_id: "a1",
      transcript: "On it.",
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
            arguments: '{"request":"fix the parser"}',
            status: "completed",
          },
        ],
      },
    });

    await vi.waitFor(() => expect(audioOutputs(emitted)).toHaveLength(3));
    expect(audioOutputs(emitted).map((chunk) => chunk.isLastChunk)).toEqual([false, false, true]);

    const output = await server.nextClientEvent("conversation.item.create");
    expect(output.item).toEqual({
      type: "function_call_output",
      call_id: "call-1",
      output: '{"status":"started"}',
    });
    await server.nextClientEvent("response.create");
    const [request] = host.callsTo("sendVoiceRequest");
    expect(unwrapVoiceRequest(request.args[1] as string).text).toBe("fix the parser");

    server.sendEvent({ type: "response.created", response: { id: "r2" } });
    server.sendEvent({
      type: "response.output_audio.delta",
      response_id: "r2",
      item_id: "a2",
      delta: audioBase64(300),
    });
    server.sendEvent({
      type: "response.output_audio.delta",
      response_id: "r2",
      item_id: "a2",
      delta: audioBase64(300),
    });
    await vi.waitFor(() => expect(audioOutputs(emitted)).toHaveLength(4));
    const [first, second] = audioOutputs(emitted);
    engine.handleAudioPlayed(first.id);
    engine.handleAudioPlayed(second.id);
    engine.handleAudioPlayed(audioOutputs(emitted)[2].id);

    server.sendEvent({ type: "input_audio_buffer.speech_started", item_id: "u2" });

    const truncate = await server.nextClientEvent("conversation.item.truncate");
    expect(truncate).toMatchObject({ item_id: "a2", content_index: 0, audio_end_ms: 0 });
    expect(voiceStates(emitted)).toEqual([true, false, true]);
    expect(host.callsTo("interruptAgent")).toEqual([]);
    expect(engine.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "fix the parser" },
      { role: "assistant", text: "On it." },
    ]);
  });

  it("reconnects and re-seeds after the server drops the socket", async () => {
    const server = await startFakeOpenAIRealtimeServer();
    cleanups.push(() => server.close());
    const { clock } = await startEngine(server);
    await server.nextClientEvent("conversation.item.create");

    server.closeClient(1011, "server error");

    await vi.waitFor(() => {
      clock.advance(SECOND);
      expect(server.upgradeRequests).toHaveLength(2);
    });
    const reseed = await server.nextClientEvent("conversation.item.create");
    expect(JSON.stringify(reseed.item)).toContain("Fix parser");
    expect((await server.nextClientEvent("session.update")).session).toMatchObject({
      model: "gpt-test",
    });
  });
});
