import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import { createVoiceRuntime, type VoiceSessionAdapter } from "@/voice/voice-runtime";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { REALTIME_VOICE_VAD_CONFIG } from "@/voice/realtime-voice-config";
import { resolveComposerVoiceMode, stopRealtimeVoice } from "@/composer/input/state";

const CUE_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
const THINKING_TONE_MIN_SILENCE_MS = 1500;
const SEGMENT_MIME_TYPE = "audio/pcm;rate=24000;bits=16";

// Resolved before fake timers install so cue loading never waits on real module IO.
const preloadedCue = await loadThinkingCue();
const loadPreloadedCue = async () => preloadedCue;

function createAudioEngineMock(): AudioEngine {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    startCapture: vi.fn().mockResolvedValue(undefined),
    stopCapture: vi.fn().mockResolvedValue(undefined),
    toggleMute: vi.fn().mockReturnValue(true),
    isMuted: vi.fn().mockReturnValue(false),
    play: vi.fn().mockResolvedValue(0.1),
    stop: vi.fn(),
    clearQueue: vi.fn(),
    isPlaying: vi.fn().mockReturnValue(false),
  };
}

function createSessionAdapter(serverId = "server-1"): VoiceSessionAdapter {
  return {
    serverId,
    setVoiceMode: vi.fn(async (_enabled, agentId) => ({
      agentId: agentId ?? null,
      hostSupportsRealtimeVoice: true,
    })),
    sendVoiceAudioChunk: vi.fn().mockResolvedValue(undefined),
    audioPlayed: vi.fn().mockResolvedValue(undefined),
    abortRequest: vi.fn().mockResolvedValue(undefined),
    setAssistantAudioPlaying: vi.fn(),
  };
}

function createAudioPayload(args: {
  id: string;
  groupId: string;
  chunkIndex: number;
  isLastChunk: boolean;
  isVoiceMode?: boolean;
}) {
  return {
    id: args.id,
    groupId: args.groupId,
    chunkIndex: args.chunkIndex,
    isLastChunk: args.isLastChunk,
    isVoiceMode: args.isVoiceMode ?? true,
    format: "pcm",
    audio: Buffer.from(`chunk-${args.chunkIndex}`).toString("base64"),
  } as const;
}

function createServerInfo(options?: { realtimeVoice?: boolean }): DaemonServerInfo {
  return {
    serverId: "server-1",
    hostname: "host",
    version: "1.0.0",
    capabilities: {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: true, reason: "" },
      },
    },
    ...(options?.realtimeVoice ? { features: { realtimeVoice: true } } : {}),
  };
}

function createRuntime(options?: {
  engine?: AudioEngine;
  getServerInfo?: (serverId: string) => DaemonServerInfo | null;
  voiceEngine?: string | null | Error;
  thinkingToneEnabled?: boolean;
}) {
  const engine = options?.engine ?? createAudioEngineMock();
  const activateKeepAwake = vi.fn().mockResolvedValue(undefined);
  const deactivateKeepAwake = vi.fn().mockResolvedValue(undefined);
  const runtime = createVoiceRuntime({
    engine,
    getServerInfo: options?.getServerInfo ?? (() => createServerInfo({ realtimeVoice: true })),
    getVoiceEngine: async () => {
      if (options?.voiceEngine instanceof Error) {
        throw options.voiceEngine;
      }
      return options?.voiceEngine ?? null;
    },
    isThinkingToneEnabled: () => options?.thinkingToneEnabled ?? false,
    activateKeepAwake,
    deactivateKeepAwake,
    loadThinkingCue: loadPreloadedCue,
  });

  return { runtime, engine, activateKeepAwake, deactivateKeepAwake };
}

describe("voice runtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts voice when adapter is ready", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");

    expect(engine.initialize).toHaveBeenCalled();
    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1");
    expect(engine.startCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      phase: "listening",
      isVoiceMode: true,
      activeServerId: "server-1",
      activeAgentId: "agent-1",
    });
  });

  it("streams continuous PCM chunks and waits after receiving a transcript", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCapturePcm(new Uint8Array(32000));
    expect(runtime.getSnapshot().phase).toBe("listening");

    expect(adapter.sendVoiceAudioChunk).toHaveBeenLastCalledWith(
      expect.any(String),
      "audio/pcm;rate=16000;bits=16",
    );

    runtime.onTranscriptionResult("server-1", "hello");
    expect(runtime.getSnapshot().phase).toBe("waiting");
  });

  it("moves from listening to playing on the first assistant audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine: _engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    expect(runtime.getSnapshot().phase).toBe("playing");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(true);
  });

  it("starts playback on the first chunk before isLastChunk arrives", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
      expect(runtime.getSnapshot().phase).toBe("playing");
      expect(adapter.audioPlayed).not.toHaveBeenCalled();
    });

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.play).toHaveBeenCalledTimes(1);
    resolvePlay(0.1);

    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });
  });

  it("acknowledges chunks only after they are consumed and finishes after the final chunk", async () => {
    const adapter = createSessionAdapter();
    const playResolvers: Array<(duration: number) => void> = [];
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          playResolvers.push(resolve);
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();
    playResolvers.length = 0;

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });
    expect(adapter.audioPlayed).not.toHaveBeenCalled();

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-1");
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });
  });

  it("leaves playback phase unchanged after assistant playback while the turn is still active", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalled();
  });

  it("starts the thinking tone once the wait for a reply outlasts an inter-segment gap", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS - 1);
    expect(engine.play).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(engine.play).toHaveBeenCalled();
  });

  describe("thinking tone gating", () => {
    async function waitForTone(options: Parameters<typeof createRuntime>[0]) {
      const adapter = createSessionAdapter();
      const { runtime, engine } = createRuntime(options);
      runtime.registerSession(adapter);
      await runtime.startVoice("server-1", "agent-1");
      runtime.onTurnEvent("server-1", "agent-1", "turn_started");
      await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS + 100);
      return engine;
    }

    it.each([false, true])(
      "plays the tone on the cascaded engine when the setting is %s",
      async (thinkingToneEnabled) => {
        const engine = await waitForTone({ voiceEngine: "cascaded", thinkingToneEnabled });
        expect(engine.play).toHaveBeenCalled();
      },
    );

    it("suppresses the tone on the realtime engine while the setting is off", async () => {
      const engine = await waitForTone({ voiceEngine: "realtime", thinkingToneEnabled: false });
      expect(engine.play).not.toHaveBeenCalled();
    });

    it("plays the tone on the realtime engine once the setting is on", async () => {
      const engine = await waitForTone({ voiceEngine: "realtime", thinkingToneEnabled: true });
      expect(engine.play).toHaveBeenCalled();
    });

    it.each([
      ["an unknown engine", "something-new"],
      ["an unreadable engine", new Error("config unavailable")],
      ["a missing engine", null],
    ])("treats %s as cascaded", async (_name, voiceEngine) => {
      const engine = await waitForTone({ voiceEngine, thinkingToneEnabled: false });
      expect(engine.play).toHaveBeenCalled();
    });

    it("treats a host without the realtime feature as cascaded", async () => {
      const engine = await waitForTone({
        voiceEngine: "realtime",
        thinkingToneEnabled: false,
        getServerInfo: () => createServerInfo(),
      });
      expect(engine.play).toHaveBeenCalled();
    });

    it("re-reads the engine on every start", async () => {
      const adapter = createSessionAdapter();
      let voiceEngine = "realtime";
      const engine = createAudioEngineMock();
      const runtime = createVoiceRuntime({
        engine,
        getServerInfo: () => createServerInfo({ realtimeVoice: true }),
        getVoiceEngine: async () => voiceEngine,
        isThinkingToneEnabled: () => false,
        activateKeepAwake: vi.fn().mockResolvedValue(undefined),
        deactivateKeepAwake: vi.fn().mockResolvedValue(undefined),
        loadThinkingCue: loadPreloadedCue,
      });
      runtime.registerSession(adapter);

      await runtime.startVoice("server-1", "agent-1");
      await runtime.stopVoice();
      voiceEngine = "cascaded";
      await runtime.startVoice("server-1", "agent-1");
      runtime.onTurnEvent("server-1", "agent-1", "turn_started");
      await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS + 100);

      expect(engine.play).toHaveBeenCalled();
    });
  });

  describe("voice ended by the host", () => {
    it("stops voice, the mic and the daemon voice mode for the active host", async () => {
      const adapter = createSessionAdapter();
      const { runtime, engine } = createRuntime();
      runtime.registerSession(adapter);
      await runtime.startVoice("server-1", "agent-1");

      expect(runtime.handleVoiceEndedByServer("server-1")).toBe(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
      expect(engine.stopCapture).toHaveBeenCalled();
      expect(runtime.getSnapshot()).toMatchObject({ phase: "disabled", isVoiceMode: false });
    });

    it("ignores the signal when voice is not active", () => {
      const adapter = createSessionAdapter();
      const { runtime } = createRuntime();
      runtime.registerSession(adapter);

      expect(runtime.handleVoiceEndedByServer("server-1")).toBe(false);
      expect(adapter.setVoiceMode).not.toHaveBeenCalled();
    });

    it("ignores the signal from a host other than the active one", async () => {
      const adapter = createSessionAdapter();
      const { runtime, engine } = createRuntime();
      runtime.registerSession(adapter);
      runtime.registerSession(createSessionAdapter("server-2"));
      await runtime.startVoice("server-1", "agent-1");

      expect(runtime.handleVoiceEndedByServer("server-2")).toBe(false);

      expect(engine.stopCapture).not.toHaveBeenCalled();
      expect(runtime.getSnapshot().isVoiceMode).toBe(true);
    });

    it("does not report a second end while voice is already stopping", async () => {
      const adapter = createSessionAdapter();
      const { runtime } = createRuntime();
      runtime.registerSession(adapter);
      await runtime.startVoice("server-1", "agent-1");

      expect(runtime.handleVoiceEndedByServer("server-1")).toBe(true);
      expect(runtime.handleVoiceEndedByServer("server-1")).toBe(false);
    });
  });

  it("does not restart the thinking tone from local detection jitter while waiting", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalledTimes(1);
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(REALTIME_VOICE_VAD_CONFIG.volumeThreshold + 0.05);
    runtime.handleCaptureVolume(0);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(engine.play).toHaveBeenCalledTimes(1);

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(vi.mocked(engine.play).mock.calls[0][1]?.aborted).toBe(true);

    resolvePlay(0.1);
  });

  it("does not play the thinking tone in the gap between two segments of one reply", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    const played: string[] = [];
    vi.mocked(engine.play).mockImplementation(async (source: { type: string }) => {
      played.push(source.type);
      return 0.1;
    });
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-1-chunk-0",
        groupId: "seg-1",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });

    await vi.advanceTimersByTimeAsync(400);

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-2-chunk-0",
        groupId: "seg-2",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(played).toContain(SEGMENT_MIME_TYPE);
    });

    const replyStart = played.indexOf(SEGMENT_MIME_TYPE);
    expect(replyStart).toBeGreaterThanOrEqual(0);
    expect(played.slice(replyStart).filter((type) => type === CUE_MIME_TYPE)).toEqual([]);
  });

  it("returns to listening after assistant playback once the turn is complete", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    runtime.onAssistantAudioStarted("server-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_completed");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("listening");
    expect(engine.play).toHaveBeenCalled();
  });

  it("keeps local volume alone non-authoritative for playback interruption", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(0.5);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
    expect(adapter.abortRequest).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("playing");
  });

  it("keeps the meter white state driven by server speech detection", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCaptureVolume(0.7);

    expect(runtime.getTelemetrySnapshot()).toMatchObject({
      volume: expect.any(Number),
      isSpeaking: false,
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);

    runtime.onServerSpeechStateChanged("server-1", false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
  });

  it("stops assistant playback immediately when server speech starts", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);
  });

  it("drops queued voice chunks that arrive after server speech interrupts playback", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(vi.mocked(adapter.audioPlayed).mock.calls.flat()).not.toContain("chunk-1");
  });

  it("authoritatively stops and suppresses later voice audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine, deactivateKeepAwake } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    const disable =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode).mockReturnValueOnce(disable.promise);
    const stopping = runtime.stopVoice();

    runtime.onTurnEvent("server-1", "agent-1", "turn_completed");
    runtime.onTranscriptionResult("server-1", "late transcript");
    runtime.onServerSpeechStateChanged("server-1", true);
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({ id: "late", groupId: "late", chunkIndex: 0, isLastChunk: true }),
    );
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);

    expect(runtime.getSnapshot().phase).toBe("stopping");
    expect(engine.play).not.toHaveBeenCalled();
    expect(engine.stopCapture).toHaveBeenCalledOnce();
    expect(deactivateKeepAwake).toHaveBeenCalledOnce();
    expect(adapter.setVoiceMode).toHaveBeenCalledTimes(2);

    disable.resolve({ agentId: null, hostSupportsRealtimeVoice: true });
    await stopping;

    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
    expect(engine.stopCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
    expect(runtime.shouldPlayVoiceAudio("server-1")).toBe(false);
  });

  it("releases the microphone and wake lock when the daemon rejects stopping voice mode", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine, deactivateKeepAwake } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockRejectedValue(new Error("socket closed"));

    await expect(runtime.stopVoice()).rejects.toThrow("socket closed");

    expect(engine.stopCapture).toHaveBeenCalled();
    expect(deactivateKeepAwake).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("rolls daemon voice mode back when capture fails after enabling it", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    vi.mocked(engine.startCapture).mockRejectedValue(new Error("audio focus unavailable"));
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "audio focus unavailable",
    );

    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(1, true, "agent-1");
    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(2, false);
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("returns an explicit not-ready error when the adapter is missing", async () => {
    const { runtime } = createRuntime();
    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "Voice runtime is not ready for host server-1",
    );
  });

  it("ends a start whose enable acknowledgement arrives after reconnect without enabling twice", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    const enable =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode).mockReturnValueOnce(enable.promise);
    runtime.registerSession(adapter);

    const starting = runtime.startVoice("server-1", "agent-1");
    await vi.waitFor(() => expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1"));
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    expect(runtime.getSnapshot().phase).toBe("stopping");
    expect(adapter.setVoiceMode).toHaveBeenCalledTimes(1);
    enable.resolve({ agentId: "agent-1", engine: "realtime", hostSupportsRealtimeVoice: true });

    await starting;
    await vi.waitFor(() => expect(runtime.getSnapshot().phase).toBe("disabled"));
    expect(vi.mocked(adapter.setVoiceMode).mock.calls).toEqual([[true, "agent-1"], [false]]);
    expect(engine.startCapture).not.toHaveBeenCalled();
  });

  it.each([
    { from: "realtime", to: "cascaded", during: "live", after: "overlay" },
    { from: "cascaded", to: "realtime", during: "overlay", after: "live" },
  ] as const)("retains $during during the switch from $from to $to", async (fixture) => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    const next = Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode)
      .mockResolvedValueOnce({
        agentId: "agent-1",
        engine: fixture.from,
        hostSupportsRealtimeVoice: true,
      })
      .mockResolvedValueOnce({ agentId: null, hostSupportsRealtimeVoice: true })
      .mockReturnValueOnce(next.promise);
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const modeFor = (agentId: string) =>
      resolveComposerVoiceMode(
        { ...runtime.getSnapshot(), isVoiceModeForAgent: runtime.isVoiceModeForAgent },
        "server-1",
        agentId,
      );
    const switching = runtime.startVoice("server-1", "agent-2");
    await vi.waitFor(() => expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-2"));
    expect(runtime.getSnapshot().phase).toBe("starting");
    expect(modeFor("agent-1")).toBe("none");
    expect(modeFor("agent-2")).toBe(fixture.during);
    expect(engine.stopCapture).not.toHaveBeenCalled();
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-2")).toBe(false);

    runtime.toggleMute();
    expect(engine.toggleMute).toHaveBeenCalledOnce();
    expect(runtime.getSnapshot().isMuted).toBe(true);
    vi.mocked(engine.isMuted).mockReturnValue(true);

    next.resolve({ agentId: "agent-2", engine: fixture.to, hostSupportsRealtimeVoice: true });
    await switching;
    expect(modeFor("agent-2")).toBe(fixture.after);
    expect(runtime.getSnapshot().isMuted).toBe(true);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-2")).toBe(fixture.to === "cascaded");
  });

  it("stops a hot microphone during a delayed switch without canceling either agent", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    const next = Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode)
      .mockResolvedValueOnce({
        agentId: "agent-1",
        engine: "cascaded",
        hostSupportsRealtimeVoice: true,
      })
      .mockResolvedValueOnce({ agentId: null, hostSupportsRealtimeVoice: true })
      .mockReturnValueOnce(next.promise);
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const switching = runtime.startVoice("server-1", "agent-2");
    await vi.waitFor(() => expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-2"));
    const cancelAgent = vi.fn();
    const stopping = stopRealtimeVoice({
      voice: runtime,
      isAgentRunning: true,
      client: { cancelAgent },
      voiceAgentId: "agent-2",
      voiceServerId: "server-1",
    });
    expect(engine.stopCapture).toHaveBeenCalledOnce();
    expect(cancelAgent).not.toHaveBeenCalled();

    next.resolve({ agentId: "agent-2", engine: "cascaded", hostSupportsRealtimeVoice: true });
    await Promise.all([switching, stopping]);
    expect(runtime.getSnapshot().phase).toBe("disabled");
    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
    expect(engine.startCapture).toHaveBeenCalledOnce();
    expect(cancelAgent).not.toHaveBeenCalled();
  });

  it("does not resync a switch in progress after a late turn event and reconnect", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");
    const switching =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode)
      .mockResolvedValueOnce({ agentId: null, hostSupportsRealtimeVoice: true })
      .mockReturnValueOnce(switching.promise);

    const starting = runtime.startVoice("server-1", "agent-2");
    await vi.waitFor(() => expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-2"));
    runtime.onTurnEvent("server-1", "agent-2", "turn_started");
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    expect(runtime.getSnapshot().phase).toBe("stopping");
    expect(adapter.setVoiceMode).toHaveBeenCalledTimes(3);
    switching.resolve({ agentId: "agent-2", engine: "realtime", hostSupportsRealtimeVoice: true });

    await starting;
    await vi.waitFor(() => expect(runtime.getSnapshot().phase).toBe("disabled"));
    expect(vi.mocked(adapter.setVoiceMode).mock.calls).toEqual([
      [true, "agent-1"],
      [false],
      [true, "agent-2"],
      [false],
    ]);
  });

  it.each(["disconnect", "host end"])(
    "keeps a newer start running when capture finishes after %s",
    async (end) => {
      const adapter = createSessionAdapter();
      const { runtime, engine, activateKeepAwake } = createRuntime();
      const firstCapture = Promise.withResolvers<void>();
      vi.mocked(engine.startCapture).mockReturnValueOnce(firstCapture.promise);
      runtime.registerSession(adapter);

      const starting = runtime.startVoice("server-1", "agent-1");
      await vi.waitFor(() => expect(engine.startCapture).toHaveBeenCalledOnce());
      if (end === "disconnect") {
        runtime.updateSessionConnection("server-1", false);
        runtime.updateSessionConnection("server-1", true);
      } else {
        expect(runtime.handleVoiceEndedByServer("server-1")).toBe(true);
      }
      await vi.waitFor(() => expect(runtime.getSnapshot().phase).toBe("disabled"));

      const firstSignal = vi.mocked(engine.startCapture).mock.calls[0][0];
      expect(firstSignal?.aborted).toBe(true);
      expect(engine.stopCapture).toHaveBeenCalledOnce();
      expect(activateKeepAwake).not.toHaveBeenCalled();
      await runtime.startVoice("server-1", "agent-2");
      firstCapture.resolve();
      await starting;

      expect(runtime.getSnapshot()).toMatchObject({ phase: "listening", activeAgentId: "agent-2" });
      expect(engine.stopCapture).toHaveBeenCalledOnce();
      expect(activateKeepAwake).toHaveBeenCalledOnce();
      expect(vi.mocked(adapter.setVoiceMode).mock.calls).toEqual([
        [true, "agent-1"],
        [false],
        [true, "agent-2"],
      ]);
    },
  );

  it("releases a late wake lock before acquiring it for a newer start", async () => {
    const adapter = createSessionAdapter();
    const { runtime, activateKeepAwake, deactivateKeepAwake } = createRuntime();
    const wake = Promise.withResolvers<void>();
    activateKeepAwake.mockReturnValueOnce(wake.promise);
    runtime.registerSession(adapter);

    const starting = runtime.startVoice("server-1", "agent-1");
    await vi.waitFor(() => expect(activateKeepAwake).toHaveBeenCalledOnce());
    await runtime.stopVoice();
    expect(deactivateKeepAwake).toHaveBeenCalledOnce();
    const next = runtime.startVoice("server-1", "agent-2");
    wake.resolve();
    await Promise.all([starting, next]);

    expect(deactivateKeepAwake).toHaveBeenCalledTimes(2);
    expect(activateKeepAwake).toHaveBeenCalledTimes(2);
    expect(deactivateKeepAwake.mock.invocationCallOrder[1]).toBeLessThan(
      activateKeepAwake.mock.invocationCallOrder[1],
    );
    expect(runtime.getSnapshot()).toMatchObject({ phase: "listening", activeAgentId: "agent-2" });
  });

  it("resyncs voice mode after connection recovers", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockClear();

    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    await Promise.resolve();

    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1");
  });

  it("releases local audio resources and clears the engine policy when reconnect fails", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine, deactivateKeepAwake } = createRuntime();
    vi.mocked(adapter.setVoiceMode).mockResolvedValueOnce({
      agentId: "agent-1",
      engine: "cascaded",
      hostSupportsRealtimeVoice: true,
    });
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(true);
    const disable =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode)
      .mockRejectedValueOnce(new Error("reconnect refused"))
      .mockReturnValueOnce(disable.promise);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      runtime.updateSessionConnection("server-1", false);
      runtime.updateSessionConnection("server-1", true);
      await vi.waitFor(() => expect(engine.stopCapture).toHaveBeenCalledOnce());

      expect(deactivateKeepAwake).toHaveBeenCalledOnce();
      expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);
      expect(runtime.getSnapshot().phase).toBe("stopping");
      disable.resolve({ agentId: null, hostSupportsRealtimeVoice: true });
      await vi.waitFor(() => expect(runtime.getSnapshot().phase).toBe("disabled"));
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    { host: "current production daemon", engine: undefined, supportsRealtime: true, cancel: false },
    { host: "realtime session", engine: "realtime", supportsRealtime: true, cancel: false },
    { host: "cascaded session", engine: "cascaded", supportsRealtime: true, cancel: true },
    { host: "legacy cascaded daemon", engine: undefined, supportsRealtime: false, cancel: true },
    { host: "unidentified daemon", engine: undefined, supportsRealtime: null, cancel: false },
  ] as const)("stops voice with the expected cancellation policy for a $host", async (fixture) => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime({ voiceEngine: new Error("daemon.read denied") });
    vi.mocked(adapter.setVoiceMode).mockResolvedValueOnce({
      agentId: "agent-1",
      engine: fixture.engine,
      hostSupportsRealtimeVoice: fixture.supportsRealtime,
    });
    const cancelAgent = vi.fn().mockResolvedValue(undefined);
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    await stopRealtimeVoice({
      voice: runtime,
      isAgentRunning: true,
      client: { cancelAgent },
      voiceAgentId: "agent-1",
      voiceServerId: "server-1",
    });

    expect(cancelAgent.mock.calls).toEqual(fixture.cancel ? [["agent-1"]] : []);
    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
  });

  it.each([
    { engine: "realtime", detectedEngine: null, supportsRealtime: null, live: true },
    { engine: "cascaded", detectedEngine: "realtime", supportsRealtime: true, live: false },
    { engine: undefined, detectedEngine: "realtime", supportsRealtime: true, live: true },
    { engine: undefined, detectedEngine: "realtime", supportsRealtime: null, live: false },
    { engine: undefined, detectedEngine: "realtime", supportsRealtime: false, live: false },
    { engine: undefined, detectedEngine: null, supportsRealtime: true, live: false },
  ] as const)(
    "publishes live UI after engine $engine on capability $supportsRealtime with display detection $detectedEngine",
    async ({ engine, detectedEngine, supportsRealtime, live }) => {
      const adapter = createSessionAdapter();
      const { runtime } = createRuntime({ voiceEngine: detectedEngine });
      vi.mocked(adapter.setVoiceMode).mockResolvedValueOnce({
        agentId: "agent-1",
        engine,
        hostSupportsRealtimeVoice: supportsRealtime,
      });
      runtime.registerSession(adapter);

      const starting = runtime.startVoice("server-1", "agent-1");
      expect(runtime.getSnapshot()).toMatchObject({
        phase: "starting",
        isVoiceMode: false,
        isRealtimeVoiceLive: false,
      });
      await starting;
      expect(runtime.getSnapshot().isRealtimeVoiceLive).toBe(live);

      await runtime.stopVoice();
      expect(runtime.getSnapshot().isRealtimeVoiceLive).toBe(false);
    },
  );

  it("keeps the live presentation through an unknown reconnect and clears it on cascaded acknowledgement", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    vi.mocked(adapter.setVoiceMode)
      .mockResolvedValueOnce({
        agentId: "agent-1",
        engine: "realtime",
        hostSupportsRealtimeVoice: true,
      })
      .mockResolvedValueOnce({ agentId: "agent-1", hostSupportsRealtimeVoice: null })
      .mockResolvedValueOnce({
        agentId: "agent-1",
        engine: "cascaded",
        hostSupportsRealtimeVoice: true,
      });
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    runtime.updateSessionConnection("server-1", false);
    expect(runtime.getSnapshot().isRealtimeVoiceLive).toBe(true);
    runtime.updateSessionConnection("server-1", true);
    await Promise.resolve();
    expect(runtime.getSnapshot().isRealtimeVoiceLive).toBe(true);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);

    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    await Promise.resolve();
    expect(runtime.getSnapshot().isRealtimeVoiceLive).toBe(false);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(true);
  });

  it("replaces the engine policy on reconnect and ignores another agent or host", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    const firstReconnect =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    const secondReconnect =
      Promise.withResolvers<Awaited<ReturnType<VoiceSessionAdapter["setVoiceMode"]>>>();
    vi.mocked(adapter.setVoiceMode)
      .mockResolvedValueOnce({
        agentId: "agent-1",
        engine: "cascaded",
        hostSupportsRealtimeVoice: true,
      })
      .mockReturnValueOnce(firstReconnect.promise)
      .mockReturnValueOnce(secondReconnect.promise);
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(true);
    expect(runtime.shouldCancelAgentOnStop("server-2", "agent-1")).toBe(false);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-2")).toBe(false);

    runtime.updateSessionConnection("server-1", false);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);
    runtime.updateSessionConnection("server-1", true);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    secondReconnect.resolve({
      agentId: "agent-1",
      engine: "realtime",
      hostSupportsRealtimeVoice: true,
    });
    await secondReconnect.promise;
    firstReconnect.resolve({
      agentId: "agent-1",
      engine: "cascaded",
      hostSupportsRealtimeVoice: true,
    });
    await firstReconnect.promise;

    expect(runtime.getSnapshot().isVoiceSwitching).toBe(false);
    expect(runtime.shouldCancelAgentOnStop("server-1", "agent-1")).toBe(false);
  });

  it("does not emit when the snapshot is unchanged", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const listener = vi.fn();
    const unsubscribe = runtime.subscribe(listener);

    runtime.handleCaptureVolume(0);
    runtime.handleCaptureVolume(0);

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});
