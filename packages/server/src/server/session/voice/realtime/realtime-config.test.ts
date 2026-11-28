import { describe, expect, test } from "vitest";

import { PersistedConfigSchema } from "../../../persisted-config.js";
import {
  DEFAULT_REALTIME_MODEL,
  DEFAULT_REALTIME_VOICE,
  evaluateRealtimeVoiceReadiness,
  resolveRealtimeVoiceConfig,
} from "./realtime-config.js";

function resolve(persisted: unknown = {}, env: NodeJS.ProcessEnv = {}) {
  return resolveRealtimeVoiceConfig({ env, persisted: PersistedConfigSchema.parse(persisted) });
}

describe("resolveRealtimeVoiceConfig", () => {
  test("defaults to the cascaded engine with the mini model and marin voice", () => {
    expect(resolve()).toEqual({
      engine: "cascaded",
      voiceModeEnabled: false,
      enabled: true,
      vendor: "openai",
      model: DEFAULT_REALTIME_MODEL,
      voice: DEFAULT_REALTIME_VOICE,
    });
    expect(DEFAULT_REALTIME_MODEL).toBe("gpt-live-1.1");
    expect(DEFAULT_REALTIME_VOICE).toBe("marin");
  });

  test("reads engine and realtime settings from config", () => {
    const config = resolve({
      features: {
        voiceMode: {
          enabled: true,
          engine: "realtime",
          realtime: {
            vendor: "gemini",
            model: " custom-model ",
            voice: "cedar",
            baseUrl: "https://example.test/v1",
            idleTimeoutMs: 1000,
            maxSessionMs: 2000,
          },
        },
      },
    });
    expect(config).toMatchObject({
      engine: "realtime",
      voiceModeEnabled: true,
      vendor: "gemini",
      model: "custom-model",
      voice: "cedar",
      baseUrl: "https://example.test/v1",
      idleTimeoutMs: 1000,
      maxSessionMs: 2000,
    });
  });

  test("env overrides engine, model and voice", () => {
    const config = resolve(
      { features: { voiceMode: { engine: "cascaded", realtime: { model: "m", voice: "v" } } } },
      {
        PASEO_VOICE_ENGINE: " Realtime ",
        PASEO_REALTIME_MODEL: "env-model",
        PASEO_REALTIME_VOICE: "env-voice",
      },
    );
    expect(config).toMatchObject({ engine: "realtime", model: "env-model", voice: "env-voice" });
  });

  test("ignores an unknown engine in the environment", () => {
    const config = resolve(
      { features: { voiceMode: { engine: "realtime" } } },
      { PASEO_VOICE_ENGINE: "walkie-talkie" },
    );
    expect(config.engine).toBe("realtime");
  });

  test("env can turn voice mode on", () => {
    expect(resolve({}, { PASEO_VOICE_MODE_ENABLED: "true" }).voiceModeEnabled).toBe(true);
  });

  test("env turns on the output audio timing log, which is off by default", () => {
    expect(resolve({}, {}).audioDebug).toBeUndefined();
    expect(resolve({}, { PASEO_REALTIME_AUDIO_DEBUG: "1" }).audioDebug).toBe(true);
  });

  describe("API key", () => {
    const sites = {
      stt: { provider: "openai", apiKey: "sk-stt", baseUrl: "https://stt.test/v1" },
      tts: { provider: "openai", apiKey: "sk-tts", baseUrl: "https://tts.test/v1" },
    };

    test("prefers the realtime key over every other source", () => {
      const config = resolve(
        { features: { voiceMode: { ...sites, realtime: { apiKey: "sk-rt" } } } },
        { OPENAI_API_KEY: "sk-env", OPENAI_BASE_URL: "https://env.test/v1" },
      );
      expect(config.apiKey).toBe("sk-rt");
      expect(config.baseUrl).toBe("https://env.test/v1");
    });

    test("then the voice mode STT key with its own endpoint", () => {
      const config = resolve(
        { features: { voiceMode: sites } },
        { OPENAI_API_KEY: "sk-env", OPENAI_BASE_URL: "https://env.test/v1" },
      );
      expect(config.apiKey).toBe("sk-stt");
      expect(config.baseUrl).toBe("https://stt.test/v1");
    });

    test("then the voice mode TTS key", () => {
      const config = resolve(
        { features: { voiceMode: { tts: sites.tts } } },
        { OPENAI_API_KEY: "sk-env" },
      );
      expect(config.apiKey).toBe("sk-tts");
      expect(config.baseUrl).toBe("https://tts.test/v1");
    });

    test("then OPENAI_API_KEY", () => {
      const config = resolve({}, { OPENAI_API_KEY: " sk-env ", OPENAI_BASE_URL: "https://e/v1" });
      expect(config.apiKey).toBe("sk-env");
      expect(config.baseUrl).toBe("https://e/v1");
    });

    test("ignores keys on non-OpenAI sites", () => {
      const config = resolve({ features: { voiceMode: { stt: { provider: "local" } } } });
      expect(config.apiKey).toBeUndefined();
    });

    test("an explicit realtime baseUrl wins over the borrowed site endpoint", () => {
      const config = resolve({
        features: {
          voiceMode: { stt: sites.stt, realtime: { baseUrl: "https://rt.test/v1" } },
        },
      });
      expect(config.apiKey).toBe("sk-stt");
      expect(config.baseUrl).toBe("https://rt.test/v1");
    });

    test("is absent when nothing provides one", () => {
      expect(resolve().apiKey).toBeUndefined();
    });
  });
});

describe("evaluateRealtimeVoiceReadiness", () => {
  const ready = {
    voiceMode: { enabled: true, engine: "realtime", realtime: { apiKey: "sk-secret-value" } },
  };

  test("is ready with voice mode on and a key", () => {
    expect(evaluateRealtimeVoiceReadiness(resolve({ features: ready }))).toEqual({
      enabled: true,
      available: true,
      reasonCode: "ready",
      message: "Realtime voice is ready.",
    });
  });

  test("reports voice mode off before anything else", () => {
    const config = resolve({ features: { voiceMode: { engine: "realtime" } } });
    expect(evaluateRealtimeVoiceReadiness(config)).toMatchObject({
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Voice mode is off. Turn it on in Settings > Voice.",
    });
  });

  test("reports the engine kill switch", () => {
    const config = resolve({
      features: { voiceMode: { ...ready.voiceMode, realtime: { enabled: false, apiKey: "k" } } },
    });
    expect(evaluateRealtimeVoiceReadiness(config)).toMatchObject({
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Realtime voice is disabled in daemon config.",
    });
  });

  test("reports an unsupported vendor", () => {
    const config = resolve({
      features: { voiceMode: { ...ready.voiceMode, realtime: { vendor: "gemini", apiKey: "k" } } },
    });
    expect(evaluateRealtimeVoiceReadiness(config)).toMatchObject({
      enabled: true,
      available: false,
      reasonCode: "realtime_vendor_unsupported",
    });
  });

  test("reports a missing key", () => {
    const config = resolve({ features: { voiceMode: { enabled: true, engine: "realtime" } } });
    expect(evaluateRealtimeVoiceReadiness(config)).toEqual({
      enabled: true,
      available: false,
      reasonCode: "realtime_api_key_missing",
      message: "Realtime voice is unavailable: no OpenAI API key is configured.",
    });
  });

  test("never includes the key", () => {
    const readiness = evaluateRealtimeVoiceReadiness(resolve({ features: ready }));
    expect(JSON.stringify(readiness)).not.toContain("sk-secret-value");
  });
});
