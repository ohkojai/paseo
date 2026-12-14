import { EventEmitter } from "node:events";
import pino from "pino";
import { describe, expect, test } from "vitest";

import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { SessionOutboundMessage } from "../../messages.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../../speech/speech-provider.js";
import type {
  TurnDetectionProvider,
  TurnDetectionSession,
} from "../../speech/turn-detection-provider.js";
import type { ResolvedRealtimeVoiceConfig } from "./realtime/realtime-config.js";
import type { SpeechReadinessSnapshot, SpeechReadinessState } from "../../speech/speech-runtime.js";
import {
  VoiceSession,
  type RealtimeVoiceEngine,
  type VoiceSessionHost,
  type VoiceSessionOptions,
} from "./voice-session.js";
import { baseConfig } from "./realtime/test-utils/live-voice-harness.js";
import { RealtimeAgentClaims } from "./realtime/realtime-agent-claims.js";
import type { CreateRealtimeEngineParams } from "./realtime/realtime-engine-factory.js";
import { LiveVendorError } from "./realtime/vendor/live-vendor.js";

const AGENT_A = "11111111-1111-4111-8111-111111111111";
const AGENT_B = "22222222-2222-4222-8222-222222222222";

class ScriptedEngine implements RealtimeVoiceEngine {
  readonly calls: string[] = [];
  readonly chunks: Array<{ audio: string; format: string }> = [];
  startError: Error | null = null;

  constructor(readonly params: CreateRealtimeEngineParams) {}

  async start(): Promise<void> {
    this.calls.push("start");
    if (this.startError) throw this.startError;
  }
  handleAudioChunk(audio: string, format: string): void {
    this.chunks.push({ audio, format });
  }
  handleAbort(): void {
    this.calls.push("abort");
  }
  handleAudioPlayed(id: string): void {
    this.calls.push(`played:${id}`);
  }
  stop(reason: string): void {
    this.calls.push(`stop:${reason}`);
  }
  cleanup(): void {
    this.calls.push("cleanup");
  }
}

class IdleSession extends EventEmitter {
  readonly requiredSampleRate = 16000;
  async connect(): Promise<void> {}
  appendPcm16(): void {}
  commit(): void {}
  flush(): void {}
  reset(): void {}
  clear(): void {}
  close(): void {}
}

function cascadedStt(): SpeechToTextProvider {
  return {
    id: "local",
    createSession: () => new IdleSession() as unknown as StreamingTranscriptionSession,
  };
}

function cascadedTurnDetection(): TurnDetectionProvider {
  return { id: "local", createSession: () => new IdleSession() as unknown as TurnDetectionSession };
}

function readinessState(overrides: Partial<SpeechReadinessState> = {}): SpeechReadinessState {
  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "ready",
    retryable: false,
    missingModelIds: [],
    ...overrides,
  };
}

function readinessSnapshot(
  parts: Partial<Pick<SpeechReadinessSnapshot, "realtimeVoice" | "voiceFeature">> = {},
): SpeechReadinessSnapshot {
  return {
    generatedAt: "2026-11-27T00:00:00.000Z",
    requiredLocalModelIds: [],
    missingLocalModelIds: [],
    download: { inProgress: false, error: null },
    realtimeVoice: readinessState(),
    dictation: readinessState(),
    voiceFeature: readinessState(),
    ...parts,
  };
}

interface Setup {
  voice: VoiceSession;
  engines: ScriptedEngine[];
  emitted: SessionOutboundMessage[];
  calls: string[];
  nextStartError: { current: Error | null };
  readiness: { current: SpeechReadinessSnapshot };
  config: { current: ResolvedRealtimeVoiceConfig };
}

function setup(
  options: {
    engine?: "realtime" | "cascaded";
    cascaded?: boolean;
    claims?: RealtimeAgentClaims;
  } = {},
): Setup {
  const engines: ScriptedEngine[] = [];
  const emitted: SessionOutboundMessage[] = [];
  const calls: string[] = [];
  const nextStartError: Setup["nextStartError"] = { current: null };
  const readiness = { current: readinessSnapshot() };
  const config = { current: baseConfig({ engine: options.engine ?? "realtime" }) };
  const host: VoiceSessionHost = {
    emit: (msg) => {
      emitted.push(msg);
    },
    loadAgent: async (agentId) => {
      calls.push(`load:${agentId}`);
      return { id: agentId, config: { systemPrompt: undefined } } as unknown as ManagedAgent;
    },
    reloadAgentSession: async (agentId) => {
      calls.push(`reload:${agentId}`);
      return { id: agentId } as unknown as ManagedAgent;
    },
    rewriteClosedAgentConfig: async () => {},
    sendSpokenInput: async () => {},
    interruptAgentIfRunning: async (agentId) => {
      calls.push(`interrupt:${agentId}`);
    },
    hasActiveAgentRun: () => false,
  };
  const voiceOptions: VoiceSessionOptions = {
    host,
    logger: pino({ level: "silent" }),
    sessionId: "voice-session-realtime-test",
    tts: null,
    stt: options.cascaded ? cascadedStt() : null,
    voice: { turnDetection: options.cascaded ? cascadedTurnDetection() : null },
    voiceBridge: {
      registerVoiceSpeakHandler: (agentId) => calls.push(`register-speak:${agentId}`),
      unregisterVoiceSpeakHandler: (agentId) => calls.push(`unregister-speak:${agentId}`),
      registerVoiceCallerContext: (agentId) => calls.push(`register-context:${agentId}`),
      unregisterVoiceCallerContext: (agentId) => calls.push(`unregister-context:${agentId}`),
    },
    realtime: {
      getConfig: () => config.current,
      ...(options.claims
        ? { claimAgent: (agentId) => options.claims?.claim(agentId) ?? null }
        : {}),
      createEngine: (params) => {
        const engine = new ScriptedEngine(params);
        engine.startError = nextStartError.current;
        engines.push(engine);
        return engine;
      },
    },
    dictation: { getSpeechReadiness: () => readiness.current },
  };
  return {
    voice: new VoiceSession(voiceOptions),
    engines,
    emitted,
    calls,
    nextStartError,
    readiness,
    config,
  };
}

function responses(emitted: SessionOutboundMessage[]) {
  return emitted.flatMap((message) =>
    message.type === "set_voice_mode_response" ? [message.payload] : [],
  );
}

function audioChunk(audio: string, format = "audio/pcm;rate=16000") {
  return { type: "voice_audio_chunk" as const, audio, format, isLast: false };
}

describe("VoiceSession with the realtime engine", () => {
  test("enabling loads the agent and starts the engine without reloading it or bridging speak", async () => {
    const { voice, engines, emitted, calls } = setup();

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(engines).toHaveLength(1);
    expect(engines[0].params.agentId).toBe(AGENT_A);
    expect(engines[0].calls).toEqual(["start"]);
    expect(calls).toEqual([`load:${AGENT_A}`]);
    expect(responses(emitted)).toEqual([
      {
        requestId: "req-1",
        enabled: true,
        agentId: AGENT_A,
        accepted: true,
        error: null,
        engine: "realtime",
      },
    ]);
    expect(voice.isActiveForAgent(AGENT_A)).toBe(true);
    expect(voice.hasDemand).toBe(true);
  });

  test("readiness comes from the realtime state, not from the local model download state", async () => {
    const { voice, emitted, readiness, engines } = setup();
    readiness.current = readinessSnapshot({
      voiceFeature: readinessState({
        available: false,
        reasonCode: "model_download_in_progress",
        message: "models downloading",
        retryable: true,
      }),
    });

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(emitted)[0]).toMatchObject({ accepted: true });
    expect(engines).toHaveLength(1);
  });

  test("an unavailable realtime engine is refused with its reason", async () => {
    const { voice, emitted, readiness, engines } = setup();
    readiness.current = readinessSnapshot({
      realtimeVoice: readinessState({
        available: false,
        reasonCode: "realtime_api_key_missing",
        message: "Realtime voice is unavailable: no OpenAI API key is configured.",
      }),
    });

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(emitted)).toEqual([
      {
        requestId: "req-1",
        enabled: false,
        agentId: null,
        accepted: false,
        error: "Realtime voice is unavailable: no OpenAI API key is configured.",
        reasonCode: "realtime_api_key_missing",
        retryable: false,
        missingModelIds: [],
      },
    ]);
    expect(engines).toHaveLength(0);
    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
  });

  test("a start the vendor rejects is refused with the vendor's message and leaves voice off", async () => {
    const { voice, emitted, nextStartError, engines } = setup();
    nextStartError.current = new LiveVendorError("auth_failed", "The API key was rejected.");

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(emitted)).toEqual([
      {
        requestId: "req-1",
        enabled: false,
        agentId: null,
        accepted: false,
        error: "The API key was rejected.",
        reasonCode: "realtime_auth_failed",
        retryable: false,
      },
    ]);
    expect(engines[0].calls).toEqual(["start", "cleanup"]);
    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
    expect(voice.hasDemand).toBe(false);
  });

  test("a connection failure is retryable", async () => {
    const { voice, emitted, nextStartError } = setup();
    nextStartError.current = new LiveVendorError("connect_timeout", "Timed out connecting.");

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(emitted)[0]).toMatchObject({
      accepted: false,
      reasonCode: "realtime_connect_timeout",
      retryable: true,
    });
  });

  test("audio, abort and playback acks go to the engine; abort leaves the agent running", async () => {
    const { voice, engines, calls } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    await voice.handleAudioChunk(audioChunk("AAAA"));
    await voice.handleAbort();
    voice.handleAudioPlayed("chunk-1");

    expect(engines[0].chunks).toEqual([{ audio: "AAAA", format: "audio/pcm;rate=16000" }]);
    expect(engines[0].calls).toEqual(["start", "abort", "played:chunk-1"]);
    expect(calls.filter((call) => call.startsWith("interrupt:"))).toEqual([]);
  });

  test("disabling stops the engine and does not reload the agent", async () => {
    const { voice, engines, emitted, calls } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    await voice.handleSetVoiceMode(false, undefined, "req-2");

    expect(engines[0].calls).toEqual(["start", "stop:disabled"]);
    expect(calls).toEqual([`load:${AGENT_A}`]);
    expect(responses(emitted).at(-1)).toEqual({
      requestId: "req-2",
      enabled: false,
      agentId: null,
      accepted: true,
      error: null,
    });
    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
    expect(voice.hasDemand).toBe(false);
  });

  test("enabling a second agent stops the first and starts a new engine", async () => {
    const { voice, engines } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    await voice.handleSetVoiceMode(true, AGENT_B);

    expect(engines).toHaveLength(2);
    expect(engines[0].calls).toEqual(["start", "stop:disabled"]);
    expect(engines[1].params.agentId).toBe(AGENT_B);
    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
    expect(voice.isActiveForAgent(AGENT_B)).toBe(true);
  });

  test("enabling the same agent again keeps the running engine", async () => {
    const { voice, engines, emitted } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    await voice.handleSetVoiceMode(true, AGENT_A, "req-2");

    expect(engines).toHaveLength(1);
    expect(responses(emitted).map((response) => response.accepted)).toEqual([true, true]);
  });

  test("the engine ending itself turns voice off, reports the reason and drops stray audio", async () => {
    const { voice, engines, emitted, calls } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    engines[0].params.onEnded({ code: "idle", message: "Voice mode ended after inactivity." });

    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
    const errors = emitted.filter(
      (message) => message.type === "activity_log" && message.payload.type === "error",
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      payload: {
        content: "Voice mode ended after inactivity.",
        metadata: { voiceEnded: true, reasonCode: "idle" },
      },
    });
    expect(calls).toEqual([`load:${AGENT_A}`]);

    const before = emitted.length;
    await voice.handleAudioChunk(audioChunk("AAAA"));
    expect(emitted).toHaveLength(before);
    expect(voice.hasDemand).toBe(true);

    await voice.handleSetVoiceMode(false);
    expect(voice.hasDemand).toBe(false);
  });

  test("a stale end from a replaced engine is ignored", async () => {
    const { voice, engines } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);
    await voice.handleSetVoiceMode(true, AGENT_B);

    engines[0].params.onEnded({ code: "idle", message: "late" });

    expect(voice.isActiveForAgent(AGENT_B)).toBe(true);
  });

  test("cleanup closes the engine without reloading the agent", async () => {
    const { voice, engines, calls } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    await voice.cleanup();

    expect(engines[0].calls).toContain("cleanup");
    expect(calls).toEqual([`load:${AGENT_A}`]);
    expect(voice.isActiveForAgent(AGENT_A)).toBe(false);
  });

  test("cancel closes the engine immediately", async () => {
    const { voice, engines } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    voice.cancel();

    expect(engines[0].calls).toEqual(["start", "cleanup"]);
  });

  test("the engine's output reaches the client through the session emitter", async () => {
    const { voice, engines, emitted } = setup();
    await voice.handleSetVoiceMode(true, AGENT_A);

    engines[0].params.emit({ type: "voice_input_state", payload: { isSpeaking: true } });

    expect(emitted).toContainEqual({ type: "voice_input_state", payload: { isSpeaking: true } });
  });
});

describe("VoiceSession realtime agent claims", () => {
  function twoSessions() {
    const claims = new RealtimeAgentClaims();
    return { claims, first: setup({ claims }), second: setup({ claims }) };
  }

  test("a second session is refused while another session runs the agent's engine", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-2");

    expect(responses(second.emitted)).toEqual([
      {
        requestId: "req-2",
        enabled: false,
        agentId: null,
        accepted: false,
        error: "Voice is already active for this agent in another session",
        reasonCode: "realtime_agent_busy",
        retryable: true,
      },
    ]);
    expect(second.engines).toHaveLength(0);
    expect(second.voice.isActiveForAgent(AGENT_A)).toBe(false);
    expect(first.voice.isActiveForAgent(AGENT_A)).toBe(true);
    expect(first.engines[0].calls).toEqual(["start"]);
  });

  test("a different agent is not blocked", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);

    await second.voice.handleSetVoiceMode(true, AGENT_B, "req-1");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("turning voice off frees the agent for another session", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);
    await first.voice.handleSetVoiceMode(false);

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("switching to another agent frees the first one", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);
    await first.voice.handleSetVoiceMode(true, AGENT_B);

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("the engine ending itself frees the agent", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);
    first.engines[0].params.onEnded({ code: "idle", message: "Ended." });

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("a start the vendor rejects frees the agent", async () => {
    const { first, second } = twoSessions();
    first.nextStartError.current = new LiveVendorError("auth_failed", "Rejected.");
    await first.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-2");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("cleanup and cancel free the agent", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);
    first.voice.cancel();

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-1");
    await second.voice.cleanup();
    const third = setup({ claims: first.claims });
    await third.voice.handleSetVoiceMode(true, AGENT_A, "req-2");

    expect(responses(second.emitted)[0]).toMatchObject({ accepted: true });
    expect(responses(third.emitted)[0]).toMatchObject({ accepted: true });
  });

  test("enabling the same agent again in the owning session keeps its claim", async () => {
    const { first, second } = twoSessions();
    await first.voice.handleSetVoiceMode(true, AGENT_A);
    await first.voice.handleSetVoiceMode(true, AGENT_A);

    await second.voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(first.engines).toHaveLength(1);
    expect(responses(second.emitted)[0]).toMatchObject({
      accepted: false,
      reasonCode: "realtime_agent_busy",
    });
  });
});

describe("VoiceSession engine selection", () => {
  test("a cascaded config reloads the agent, bridges speak and never creates a realtime engine", async () => {
    const { voice, engines, calls, emitted } = setup({ engine: "cascaded", cascaded: true });

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(engines).toHaveLength(0);
    expect(calls).toEqual([
      `load:${AGENT_A}`,
      `register-speak:${AGENT_A}`,
      `register-context:${AGENT_A}`,
      `reload:${AGENT_A}`,
    ]);
    expect(responses(emitted)).toEqual([
      {
        requestId: "req-1",
        enabled: true,
        agentId: AGENT_A,
        accepted: true,
        error: null,
        engine: "cascaded",
      },
    ]);

    await voice.cleanup();
    expect(calls.slice(4)).toEqual([
      `unregister-speak:${AGENT_A}`,
      `unregister-context:${AGENT_A}`,
      `reload:${AGENT_A}`,
    ]);
  });

  test("a cascaded config still checks the voice feature readiness", async () => {
    const { voice, engines, emitted, readiness } = setup({ engine: "cascaded", cascaded: true });
    readiness.current = readinessSnapshot({
      voiceFeature: readinessState({
        available: false,
        reasonCode: "model_download_in_progress",
        message: "models downloading",
        retryable: true,
      }),
    });

    await voice.handleSetVoiceMode(true, AGENT_A, "req-1");

    expect(engines).toHaveLength(0);
    expect(responses(emitted)[0]).toMatchObject({
      accepted: false,
      reasonCode: "model_download_in_progress",
    });
  });

  test("switching from the realtime engine to the cascaded one stops the engine first", async () => {
    const { voice, engines, calls, config } = setup({ cascaded: true });
    await voice.handleSetVoiceMode(true, AGENT_A);
    config.current = baseConfig({ engine: "cascaded" });

    await voice.handleSetVoiceMode(true, AGENT_A);

    expect(engines[0].calls).toEqual(["start", "stop:disabled"]);
    expect(calls).toContain(`reload:${AGENT_A}`);
    await voice.cleanup();
  });
});
