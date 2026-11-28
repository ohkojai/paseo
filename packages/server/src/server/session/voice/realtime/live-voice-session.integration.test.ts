import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentManagerEvent } from "../../../agent/agent-manager.js";
import type { AgentStreamEvent } from "../../../agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../../../messages.js";
import { LiveVoiceSession } from "./live-voice-session.js";
import {
  startFakeOpenAILiveServer,
  type FakeLiveServer,
} from "./test-utils/fake-openai-live-server.js";
import {
  AGENT_ID,
  FakeHost,
  MIC_FORMAT,
  SECOND,
  baseConfig,
  createCapturingLogger,
  turnCompleted,
} from "./test-utils/live-voice-harness.js";
import { ManualClock } from "./test-utils/manual-clock.js";
import { OpenAILiveSession } from "./vendor/openai-live.js";
import { unwrapVoiceRequest } from "./voice-request.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

const WAIT = { timeout: 5000, interval: 10 };

async function startEngine(server: FakeLiveServer) {
  const host = new FakeHost();
  const emitted: SessionOutboundMessage[] = [];
  const clock = new ManualClock();
  const { logger, lines } = createCapturingLogger();
  const agentListeners = new Set<(event: AgentManagerEvent) => void>();
  const engine = new LiveVoiceSession({
    agentId: AGENT_ID,
    config: baseConfig(),
    createVendorSession: () =>
      new OpenAILiveSession({ apiKey: "sk-test-key", baseUrl: server.baseUrl, logger }),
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
    subscribeAgentEvents: (listener) => {
      agentListeners.add(listener);
      return () => {
        agentListeners.delete(listener);
      };
    },
    emit: (message) => {
      emitted.push(message);
    },
    onEnded: () => undefined,
    logger,
    clock,
    random: () => 0.5,
  });
  cleanups.push(() => engine.cleanup());
  await engine.start();
  return {
    engine,
    host,
    emitted,
    clock,
    lines,
    agentEvent(event: AgentStreamEvent) {
      for (const listener of agentListeners) {
        listener({
          type: "agent_stream",
          agentId: AGENT_ID,
          event,
          seq: 1,
          epoch: "e1",
        });
      }
    },
  };
}

function transcriptTexts(engine: LiveVoiceSession): string[] {
  return engine.transcript.map(({ text }) => text);
}

describe("LiveVoiceSession against the OpenAI live vendor session", () => {
  it("starts, delegates, speaks a result as a commentary append, and closes with usage", async () => {
    const server = await startFakeOpenAILiveServer({ closeUsageSeconds: 31 });
    cleanups.push(() => server.close());
    const { engine, host, clock, lines, agentEvent } = await startEngine(server);

    const start = await server.nextClientEvent("session.start");
    expect(start.session).toMatchObject({
      model: "gpt-live-test",
      audio: { format: { type: "audio/pcm", rate: 24000 }, output: { voice: "marin" } },
      delegation: { type: "client" },
    });
    expect(JSON.stringify(start.session)).toContain("Fix parser");

    engine.handleAudioChunk(Buffer.alloc(3200, 1).toString("base64"), MIC_FORMAT);
    const audio = await server.nextClientEvent("session.input_audio.append");
    expect(Buffer.from(audio.audio as string, "base64").length).toBe(4800 - 2);

    server.sendInputTranscript("Run the tests please", 0, 1200);
    server.sendDelegationCreated("d1", 1300);
    await vi.waitFor(() => {
      clock.advance(100);
      expect(host.callsTo("sendVoiceRequest")).toHaveLength(1);
    }, WAIT);
    const [request] = host.callsTo("sendVoiceRequest");
    expect(unwrapVoiceRequest(request.args[1] as string).text).toBe("Run the tests please");

    clock.advance(3 * SECOND);
    for (const event of turnCompleted("t1", "All tests pass.")) {
      agentEvent(event);
    }
    const commentary = await server.nextClientEvent("session.commentary.append");
    expect(commentary).toMatchObject({ delegation_id: "d1" });
    expect(commentary.content).toContain("All tests pass.");

    engine.cleanup();
    await server.nextClientEvent("session.close");
    await vi.waitFor(() => {
      expect(lines).toContainEqual(expect.objectContaining({ level: 30, usageSeconds: 31 }));
    }, WAIT);
  });

  it("reconnects after the server drops the socket, seeded with the transcript tail", async () => {
    const server = await startFakeOpenAILiveServer();
    cleanups.push(() => server.close());
    const { clock, engine } = await startEngine(server);
    await server.nextClientEvent("session.start");

    server.sendInputTranscript("Run the tests", 0, 1000);
    server.sendOutputTranscript("On it.", 1100, 1500);
    await vi.waitFor(() => {
      clock.advance(100);
      expect(transcriptTexts(engine)).toEqual(["Run the tests", "On it."]);
    }, WAIT);
    clock.advance(2 * SECOND);

    server.terminateClient();

    await vi.waitFor(() => {
      clock.advance(SECOND);
      expect(server.upgradeRequests).toHaveLength(2);
    }, WAIT);
    const second = await server.nextClientEvent("session.start");
    const input = (second.session as { input: Array<{ role: string; content: unknown }> }).input;
    expect(input.map((message) => message.role)).toEqual(["developer", "user", "assistant"]);
    expect(JSON.stringify(input)).toContain("Run the tests");
    expect(JSON.stringify(input)).toContain("On it.");
  });
});
