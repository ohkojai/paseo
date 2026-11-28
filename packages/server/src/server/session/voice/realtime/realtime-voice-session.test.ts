import { describe, expect, it } from "vitest";
import { Pcm16Upsampler16To24 } from "./audio-resample.js";
import { ASSISTANT_CHUNK_TARGET_MS } from "./assistant-playback.js";
import { VAD_RESPONSE_GRACE_MS } from "./realtime-voice-session.js";
import {
  AGENT_ID,
  SECOND,
  activityLogs,
  audioDelta,
  audioOutputs,
  base64Audio,
  createHarness,
  inputTranscript,
  outputTranscript,
  permissionRequested,
  responseCreated,
  responseDone,
  speakReply,
  speechStarted,
  speechStopped,
  toolCall,
  transcriptionResults,
  turnCompleted,
  voiceStates,
  type Harness,
} from "./test-utils/realtime-voice-harness.js";
import { unwrapVoiceRequest } from "./voice-request.js";

const MIC_FORMAT = "audio/pcm;rate=16000;bits=16";

async function startedHarness(): Promise<Harness> {
  const h = createHarness();
  await h.start();
  return h;
}

describe("RealtimeVoiceSession start and seed", () => {
  it("connects with instructions, the delegation tools, config and VAD overrides", async () => {
    const h = createHarness({
      config: { turnDetection: { threshold: 0.7, silenceDurationMs: 500 } },
    });

    await h.start();

    const config = h.vendor().connectConfig;
    expect(config).toMatchObject({
      model: "gpt-test",
      voice: "marin",
      vad: { mode: "server_vad", threshold: 0.7, silenceDurationMs: 500 },
      audioFormat: { encoding: "pcm16", sampleRateHz: 24000 },
    });
    expect(config?.instructions).toContain('"Fix parser"');
    expect(config?.tools.map((tool) => tool.name)).toEqual([
      "ask_agent",
      "get_agent_status",
      "get_recent_output",
      "answer_permission",
      "cancel_agent_run",
      "wait_for_user",
    ]);
  });

  it("seeds one context item with status, permissions and recent timeline, and no transcript tail", async () => {
    const h = createHarness();
    h.context.status = { lifecycle: "running", lastError: null };
    h.context.pendingPermissions = [
      { id: "req-9", provider: "claude", name: "Bash", kind: "tool", description: "ls" },
    ];

    await h.start();

    const texts = h.vendor().messageTexts;
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("Status: running");
    expect(texts[0]).toContain("req-9");
    expect(texts[0]).toContain("make the parser faster");
    expect(h.vendor().responses).toEqual([]);
  });

  it("rejects start() and releases everything when the first connection fails", async () => {
    const { FakeRealtimeVendorSession } = await import("./test-utils/fake-vendor-session.js");
    const { RealtimeVendorError } = await import("./vendor/realtime-vendor.js");
    const h = createHarness();
    const failing = new FakeRealtimeVendorSession(
      new RealtimeVendorError("quota_exhausted", "no credit"),
    );
    h.queueSession(failing);

    await expect(h.start()).rejects.toMatchObject({ code: "quota_exhausted" });

    expect(failing.closeCount).toBe(1);
    expect(h.ended).toEqual([]);
    expect(h.clock.pendingTimerCount).toBe(0);
    expect(h.agentSubscriberCount()).toBe(0);
  });

  it("refuses a second start()", async () => {
    const h = await startedHarness();

    await expect(h.start()).rejects.toThrow("already started");
  });
});

describe("RealtimeVoiceSession audio in", () => {
  it("upsamples 16 kHz mic audio to 24 kHz across chunk boundaries", async () => {
    const h = await startedHarness();
    const reference = new Pcm16Upsampler16To24();
    const chunks = [Buffer.alloc(640), Buffer.alloc(641), Buffer.alloc(639)].map((chunk, index) =>
      chunk.fill(index + 1),
    );

    for (const chunk of chunks) {
      h.engine.handleAudioChunk(chunk.toString("base64"), MIC_FORMAT);
    }

    const expected = Buffer.concat(chunks.map((chunk) => reference.push(chunk)));
    expect(Buffer.concat(h.vendor().audioSent)).toEqual(expected);
    expect(expected.length).toBeGreaterThan(1400);
  });

  it("passes 24 kHz audio through and drops formats it cannot convert", async () => {
    const h = await startedHarness();
    const native = Buffer.alloc(480, 7);

    h.engine.handleAudioChunk(native.toString("base64"), "audio/pcm;rate=24000;bits=16");
    h.engine.handleAudioChunk(native.toString("base64"), "audio/wav");
    h.engine.handleAudioChunk(native.toString("base64"), "audio/pcm;rate=44100;bits=16");
    h.engine.handleAudioChunk("", MIC_FORMAT);

    expect(h.vendor().audioSent).toEqual([native]);
  });

  it("drops mic audio before start and after cleanup", async () => {
    const h = createHarness();
    h.engine.handleAudioChunk(base64Audio(20, 16000), MIC_FORMAT);
    await h.start();
    h.engine.cleanup();
    h.engine.handleAudioChunk(base64Audio(20, 16000), MIC_FORMAT);

    expect(h.vendor().audioSent).toEqual([]);
  });
});

describe("RealtimeVoiceSession speech state and transcripts", () => {
  it("emits voice_input_state from the vendor's speech boundaries", async () => {
    const h = await startedHarness();

    h.vendorEvent(speechStarted());
    h.vendorEvent(speechStopped());

    expect(voiceStates(h.emitted)).toEqual([true, false]);
  });

  it("does not flip the client back to waiting when the transcript arrives after the reply began", async () => {
    const h = await startedHarness();

    h.vendorEvent(speechStarted("u1"));
    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(audioDelta("a1", "r1", 300));
    h.vendorEvent(audioDelta("a1", "r1", 300));
    h.vendorEvent(inputTranscript("u1", "run the tests"));
    h.vendorEvent(outputTranscript("a1", "Running them."));
    h.vendorEvent(responseDone("r1"));

    expect(transcriptionResults(h.emitted)).toEqual([]);
    expect(activityLogs(h.emitted)).toEqual([
      { type: "transcript", content: "run the tests" },
      { type: "assistant", content: "Running them." },
    ]);
  });

  it("sends the transcript as waiting before any reply and clears it before the first audio", async () => {
    const h = await startedHarness();

    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(inputTranscript("u1", "hello there"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(audioDelta("a1", "r1", 300));
    h.vendorEvent(audioDelta("a1", "r1", 300));

    const sequence = h.emitted
      .filter((message) => message.type !== "voice_input_state" && message.type !== "activity_log")
      .map((message) =>
        message.type === "transcription_result"
          ? `transcription:${message.payload.text}`
          : message.type,
      );
    expect(sequence).toEqual(["transcription:hello there", "transcription:", "audio_output"]);
  });

  it("clears a pending transcript when the reply has no audio, or when no reply comes", async () => {
    const h = await startedHarness();

    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(inputTranscript("u1", "first"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(responseDone("r1"));
    h.vendorEvent(speechStopped("u2"));
    h.vendorEvent(inputTranscript("u2", "second"));
    h.clock.advance(VAD_RESPONSE_GRACE_MS);

    expect(transcriptionResults(h.emitted)).toEqual(["first", "", "second", ""]);
  });

  it("ignores empty transcripts but keeps order: the user's utterance precedes the reply", async () => {
    const h = await startedHarness();

    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(audioDelta("a1", "r1", 100));
    h.vendorEvent(outputTranscript("a1", "Sure."));
    h.vendorEvent(responseDone("r1"));
    h.vendorEvent(inputTranscript("u1", " do it "));
    h.vendorEvent(speechStopped("u2"));
    h.vendorEvent(inputTranscript("u2", "   "));

    expect(h.engine.transcript.map(({ role, text }) => ({ role, text }))).toEqual([
      { role: "user", text: "do it" },
      { role: "assistant", text: "Sure." },
    ]);
    expect(activityLogs(h.emitted).map((entry) => entry.content)).toEqual(["Sure.", "do it"]);
  });
});

describe("RealtimeVoiceSession audio out", () => {
  it("groups chunks per assistant item, numbers them, and flags the last when the item ends", async () => {
    const h = await startedHarness();

    h.vendorEvent(responseCreated("r1"));
    for (let delta = 0; delta < 3; delta += 1) {
      h.vendorEvent(audioDelta("a1", "r1", ASSISTANT_CHUNK_TARGET_MS));
    }
    expect(audioOutputs(h.emitted).map((chunk) => chunk.chunkIndex)).toEqual([0, 1]);

    h.vendorEvent(outputTranscript("a1", "First."));
    h.vendorEvent(audioDelta("a2", "r1", 100));
    h.vendorEvent(responseDone("r1"));

    const chunks = audioOutputs(h.emitted);
    expect(chunks).toHaveLength(4);
    const [first, second, third, other] = chunks;
    expect([first, second, third].map((chunk) => chunk.groupId)).toEqual([
      first.groupId,
      first.groupId,
      first.groupId,
    ]);
    expect(other.groupId).not.toBe(first.groupId);
    expect(chunks.map((chunk) => chunk.id)).toEqual([
      `${first.groupId}:0`,
      `${first.groupId}:1`,
      `${first.groupId}:2`,
      `${other.groupId}:0`,
    ]);
    expect(chunks.map((chunk) => chunk.isLastChunk)).toEqual([false, false, true, true]);
    for (const chunk of chunks) {
      expect(chunk).toMatchObject({ format: "pcm", isVoiceMode: true });
    }
    expect(Buffer.from(first.audio, "base64")).toHaveLength(ASSISTANT_CHUNK_TARGET_MS * 48);
    expect(Buffer.from(other.audio, "base64")).toHaveLength(100 * 48);
  });

  it("ignores acknowledgements for chunks it never sent", async () => {
    const h = await startedHarness();

    expect(() => h.engine.handleAudioPlayed("nope:0")).not.toThrow();
    expect(h.vendor().truncations).toEqual([]);
  });
});

describe("RealtimeVoiceSession barge-in", () => {
  async function twoItemsInFlight(): Promise<{ h: Harness; ids: string[] }> {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));
    for (let delta = 0; delta < 3; delta += 1) {
      h.vendorEvent(audioDelta("a1", "r1", 300));
    }
    h.vendorEvent(outputTranscript("a1", "One."));
    h.vendorEvent(audioDelta("a2", "r1", 300));
    h.vendorEvent(audioDelta("a2", "r1", 300));
    return { h, ids: audioOutputs(h.emitted).map((chunk) => chunk.id) };
  }

  it("truncates each item at its acknowledged position and drops unsent audio", async () => {
    const { h, ids } = await twoItemsInFlight();
    expect(ids).toHaveLength(4);

    h.engine.handleAudioPlayed(ids[0]);
    h.engine.handleAudioPlayed(ids[1]);
    h.engine.handleAudioPlayed(ids[3]);
    h.vendorEvent(speechStarted("u2"));

    expect(h.vendor().truncations).toEqual([
      { itemId: "a1", audioEndMs: 600 },
      { itemId: "a2", audioEndMs: 300 },
    ]);
    expect(voiceStates(h.emitted)).toEqual([true]);

    h.vendorEvent(audioDelta("a2", "r1", 300));
    h.vendorEvent(audioDelta("a3", "r1", 300));
    h.vendorEvent(audioDelta("a3", "r1", 300));
    h.vendorEvent(responseDone("r1", "cancelled"));

    expect(audioOutputs(h.emitted)).toHaveLength(4);
    expect(h.vendor().truncations.slice(2)).toEqual([{ itemId: "a3", audioEndMs: 0 }]);
  });

  it("truncates at zero when nothing was acknowledged", async () => {
    const { h } = await twoItemsInFlight();

    h.vendorEvent(speechStarted("u2"));

    expect(h.vendor().truncations).toEqual([
      { itemId: "a1", audioEndMs: 0 },
      { itemId: "a2", audioEndMs: 0 },
    ]);
  });

  it("does not truncate an item the user heard completely", async () => {
    const { h, ids } = await twoItemsInFlight();

    for (const id of ids.slice(0, 3)) {
      h.engine.handleAudioPlayed(id);
    }
    h.vendorEvent(speechStarted("u2"));

    expect(h.vendor().truncations).toEqual([{ itemId: "a2", audioEndMs: 0 }]);
  });

  it("cancels only the vendor response: the agent run is never interrupted", async () => {
    const { h } = await twoItemsInFlight();

    h.vendorEvent(speechStarted("u2"));
    h.vendorEvent(responseDone("r1", "cancelled"));

    expect(h.host.callsTo("interruptAgent")).toEqual([]);
    expect(h.vendor().cancelCount).toBe(0);
  });

  it("plays the next response normally after a barge-in", async () => {
    const { h } = await twoItemsInFlight();
    h.vendorEvent(speechStarted("u2"));
    h.vendorEvent(responseDone("r1", "cancelled"));
    h.vendorEvent(speechStopped("u2"));
    const before = audioOutputs(h.emitted).length;

    speakReply(h, { responseId: "r2", itemId: "b1", text: "Back." });

    expect(audioOutputs(h.emitted).length).toBe(before + 2);
    expect(h.vendor().truncations).toHaveLength(2);
  });
});

describe("RealtimeVoiceSession stop button", () => {
  it("cancels the response, truncates at the acknowledged position and keeps the agent running", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(audioDelta("a1", "r1", 300));
    h.vendorEvent(audioDelta("a1", "r1", 300));
    const [chunk] = audioOutputs(h.emitted);
    h.engine.handleAudioPlayed(chunk.id);

    h.engine.handleAbort();

    expect(h.vendor().cancelCount).toBe(1);
    expect(h.vendor().truncations).toEqual([{ itemId: "a1", audioEndMs: 300 }]);
    expect(h.host.callsTo("interruptAgent")).toEqual([]);

    h.vendorEvent(audioDelta("a1", "r1", 300));
    h.vendorEvent(responseDone("r1", "cancelled"));
    expect(audioOutputs(h.emitted)).toHaveLength(1);
  });

  it("drops queued announcements but keeps their items in context", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));
    for (const event of turnCompleted("t1", "Parser is faster.")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toEqual([]);

    h.engine.handleAbort();
    h.vendorEvent(responseDone("r1", "cancelled"));
    h.clock.advance(10 * SECOND);

    expect(h.vendor().responses).toEqual([]);
    expect(h.vendor().messageTexts.at(-1)).toContain("finished its turn");
  });

  it("does not cancel when no response is active", async () => {
    const h = await startedHarness();

    h.engine.handleAbort();

    expect(h.vendor().cancelCount).toBe(0);
  });

  it("does not re-queue a bridge announcement the user stopped", async () => {
    const h = await startedHarness();
    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toHaveLength(1);
    h.vendorEvent(responseCreated("r1"));

    h.engine.handleAbort();
    h.vendorEvent(responseDone("r1", "cancelled"));
    h.clock.advance(10 * SECOND);

    expect(h.vendor().responses).toHaveLength(1);
  });
});

describe("RealtimeVoiceSession tool calls", () => {
  it("wraps ask_agent for the agent, answers the call, then asks the model to continue", async () => {
    const h = await startedHarness();

    h.vendorEvent(toolCall("call-1", "ask_agent", { request: "fix the parser" }));
    await h.settle();

    const [call] = h.host.callsTo("sendVoiceRequest");
    expect(call.args[0]).toBe(AGENT_ID);
    expect(unwrapVoiceRequest(call.args[1] as string)).toEqual({
      text: "fix the parser",
      wasVoice: true,
    });
    const sent = h.vendor().calls.filter((entry) => entry.kind !== "audio");
    expect(sent.slice(-2)).toEqual([
      {
        kind: "item",
        item: { type: "function_call_output", callId: "call-1", output: '{"status":"started"}' },
      },
      { kind: "response", options: undefined },
    ]);
  });

  it("answers wait_for_user without asking for a response", async () => {
    const h = await startedHarness();

    h.vendorEvent(toolCall("call-1", "wait_for_user"));
    await h.settle();

    expect(h.vendor().items.at(-1)).toEqual({
      type: "function_call_output",
      callId: "call-1",
      output: '{"status":"ok"}',
    });
    expect(h.vendor().responses).toEqual([]);
  });

  it("asks for one response after every call of a batch is answered", async () => {
    const h = await startedHarness();

    h.vendorEvent(toolCall("call-1", "get_agent_status"));
    h.vendorEvent(toolCall("call-2", "ask_agent", { request: "go" }));
    await h.settle();

    const kinds = h.vendor().calls.map((entry) => entry.kind);
    expect(kinds.slice(-3)).toEqual(["item", "item", "response"]);
    expect(h.vendor().responses).toHaveLength(1);
  });

  it("answers unknown tools with an error output and still continues", async () => {
    const h = await startedHarness();

    h.vendorEvent(toolCall("call-1", "delete_everything"));
    await h.settle();

    const output = h.vendor().items.at(-1);
    expect(output).toMatchObject({ type: "function_call_output", callId: "call-1" });
    expect(JSON.parse((output as { output: string }).output)).toMatchObject({
      error: "unknown_tool",
    });
    expect(h.vendor().responses).toHaveLength(1);
  });

  it("holds the continuation while a response is active and sends it when that response is done", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));

    h.vendorEvent(toolCall("call-1", "ask_agent", { request: "go" }));
    await h.settle();
    expect(h.vendor().responses).toEqual([]);

    h.vendorEvent(responseDone("r1"));

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("leaves the continuation to the user's own turn when they are speaking", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));

    h.vendorEvent(toolCall("call-1", "ask_agent", { request: "go" }));
    await h.settle();
    h.vendorEvent(speechStopped("u1"));
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(responseDone("r1"));
    h.clock.advance(10 * SECOND);

    expect(h.vendor().items.at(-1)).toMatchObject({ type: "function_call_output" });
    expect(h.vendor().responses).toEqual([]);
  });

  it("continues after the user's speech if the vendor started no response of its own", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));
    h.vendorEvent(toolCall("call-1", "ask_agent", { request: "go" }));
    await h.settle();

    h.vendorEvent(speechStopped("u1"));
    expect(h.vendor().responses).toEqual([]);
    h.clock.advance(VAD_RESPONSE_GRACE_MS);

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("does not send a tool output into a replacement session", async () => {
    const { FakeRealtimeVendorSession } = await import("./test-utils/fake-vendor-session.js");
    const h = await startedHarness();
    const first = h.vendor();
    h.vendorEvent(toolCall("call-1", "ask_agent", { request: "go" }));
    first.drop();
    h.queueSession(new FakeRealtimeVendorSession());

    await h.settle();
    h.clock.advance(SECOND);
    await h.settle();

    expect(h.vendor()).not.toBe(first);
    expect(h.vendor().items.some((item) => item.type === "function_call_output")).toBe(false);
    expect(h.vendor().responses).toEqual([]);
  });
});

describe("RealtimeVoiceSession agent announcements", () => {
  it("announces a finished turn when idle: silent item first, then a spoken response", async () => {
    const h = await startedHarness();

    for (const event of turnCompleted("t1", "Parser is faster.")) {
      h.agentEvent(event);
    }

    const kinds = h.vendor().calls.map((entry) => entry.kind);
    expect(kinds.slice(-2)).toEqual(["item", "response"]);
    expect(h.vendor().messageTexts.at(-1)).toContain("Parser is faster.");
    expect(h.vendor().responses[0]?.instructions).toContain("Announce briefly");
  });

  it("only queues the item while a response is active, then speaks it when that response ends", async () => {
    const h = await startedHarness();
    h.vendorEvent(responseCreated("r1"));

    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().messageTexts.at(-1)).toContain("finished its turn");
    expect(h.vendor().responses).toEqual([]);

    h.vendorEvent(responseDone("r1"));

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("holds the announcement while the user speaks and releases it after the vendor's grace", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));

    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toEqual([]);

    h.vendorEvent(speechStopped("u1"));
    expect(h.vendor().responses).toEqual([]);
    h.clock.advance(VAD_RESPONSE_GRACE_MS);

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("does not stack a response on the one the vendor starts after the user's turn", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));
    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    h.vendorEvent(speechStopped("u1"));

    h.vendorEvent(responseCreated("r1"));
    h.clock.advance(VAD_RESPONSE_GRACE_MS * 2);

    expect(h.vendor().responses).toEqual([]);

    h.vendorEvent(responseDone("r1"));
    expect(h.vendor().responses).toHaveLength(1);
  });

  it("does not race the vendor's own reply: an event just after the user stops waits for it", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStarted("u1"));
    h.vendorEvent(speechStopped("u1"));

    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().messageTexts.at(-1)).toContain("finished its turn");
    expect(h.vendor().responses).toEqual([]);

    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(responseDone("r1"));

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("speaks an event that arrived just after the user stopped once the vendor's grace passes with no reply", async () => {
    const h = await startedHarness();
    h.vendorEvent(speechStopped("u1"));
    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toEqual([]);

    h.clock.advance(VAD_RESPONSE_GRACE_MS);

    expect(h.vendor().responses).toHaveLength(1);
  });

  it("announces a permission request with its id", async () => {
    const h = await startedHarness();

    h.agentEvent(permissionRequested("req-42"));

    expect(h.vendor().messageTexts.at(-1)).toContain("request_id: req-42");
    expect(h.vendor().responses[0]?.instructions).toContain("needs permission");
  });

  it("re-queues an announcement the user cut off, once, with a reminder", async () => {
    const h = await startedHarness();
    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    h.vendorEvent(responseCreated("r1"));
    h.vendorEvent(speechStarted("u1"));
    h.vendorEvent(responseDone("r1", "cancelled"));
    expect(h.vendor().responses).toHaveLength(1);

    h.vendorEvent(speechStopped("u1"));
    h.clock.advance(VAD_RESPONSE_GRACE_MS);

    expect(h.vendor().responses).toHaveLength(2);
    expect(h.vendor().responses[1]?.instructions).toContain("Briefly remind");
  });

  it("clears the pending response when the vendor rejects it, so the next announcement is not blocked", async () => {
    const h = await startedHarness();
    for (const event of turnCompleted("t1")) {
      h.agentEvent(event);
    }
    expect(h.vendor().responses).toHaveLength(1);

    h.vendorEvent({
      type: "error",
      recoverable: true,
      code: "conversation_already_has_active_response",
      message: "active",
      clientEventType: "response.create",
    });
    for (const event of turnCompleted("t2", "More.")) {
      h.agentEvent(event);
    }

    expect(h.vendor().responses).toHaveLength(2);
  });
});
