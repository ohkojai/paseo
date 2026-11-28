import {
  VoiceEngineSchema,
  type PersistedConfig,
  type RealtimeVoiceVendorSchema,
} from "../../../persisted-config.js";
import type { z } from "zod";

export const DEFAULT_REALTIME_MODEL = "gpt-realtime-2.1-mini";
export const DEFAULT_REALTIME_VOICE = "marin";

export type VoiceEngine = z.infer<typeof VoiceEngineSchema>;
export type RealtimeVoiceVendor = z.infer<typeof RealtimeVoiceVendorSchema>;

type VoiceModeFeature = NonNullable<NonNullable<PersistedConfig["features"]>["voiceMode"]>;
type RealtimeFeature = NonNullable<VoiceModeFeature["realtime"]>;

export interface RealtimeTurnDetectionOverrides {
  threshold?: number;
  prefixPaddingMs?: number;
  silenceDurationMs?: number;
}

export interface ResolvedRealtimeVoiceConfig {
  engine: VoiceEngine;
  // Voice mode as a whole, shared with the cascaded engine.
  voiceModeEnabled: boolean;
  // `features.voiceMode.realtime.enabled`: a kill switch that applies only to this engine.
  enabled: boolean;
  vendor: RealtimeVoiceVendor;
  model: string;
  voice: string;
  // Secret. Never log it or put it in readiness or diagnostic output.
  apiKey?: string;
  baseUrl?: string;
  turnDetection?: RealtimeTurnDetectionOverrides;
  idleTimeoutMs?: number;
  maxSessionMs?: number;
}

export type RealtimeVoiceReadinessReasonCode =
  | "ready"
  | "disabled"
  | "realtime_vendor_unsupported"
  | "realtime_api_key_missing";

export interface RealtimeVoiceReadiness {
  enabled: boolean;
  available: boolean;
  reasonCode: RealtimeVoiceReadinessReasonCode;
  message: string;
}

const SUPPORTED_VENDORS: ReadonlySet<RealtimeVoiceVendor> = new Set(["openai"]);

function firstString(...values: (string | undefined)[]): string | undefined {
  return values.map((value) => value?.trim()).find((value) => Boolean(value));
}

function parseEngine(value: string | undefined): VoiceEngine | undefined {
  const parsed = VoiceEngineSchema.safeParse(value?.trim().toLowerCase());
  return parsed.success ? parsed.data : undefined;
}

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "n", "off"].includes(normalized)) return false;
  return undefined;
}

// An OpenAI key and the endpoint it was written for travel together, as in the cascaded resolver.
function resolveConnection(
  realtime: RealtimeFeature | undefined,
  voiceMode: VoiceModeFeature | undefined,
  env: NodeJS.ProcessEnv,
): { apiKey?: string; baseUrl?: string } {
  const sites = [
    realtime,
    voiceMode?.stt?.provider === "openai" ? voiceMode.stt : undefined,
    voiceMode?.tts?.provider === "openai" ? voiceMode.tts : undefined,
  ];
  const source = sites.find((site) => firstString(site?.apiKey));
  const apiKey = firstString(source?.apiKey, env.OPENAI_API_KEY);
  const baseUrl = firstString(
    realtime?.baseUrl,
    source ? source.baseUrl : undefined,
    env.OPENAI_BASE_URL,
  );
  return {
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

function resolveGuardOverrides(
  realtime: RealtimeFeature | undefined,
): Pick<ResolvedRealtimeVoiceConfig, "turnDetection" | "idleTimeoutMs" | "maxSessionMs"> {
  const { turnDetection, idleTimeoutMs, maxSessionMs } = realtime ?? {};
  return {
    ...(turnDetection ? { turnDetection } : {}),
    ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
    ...(maxSessionMs !== undefined ? { maxSessionMs } : {}),
  };
}

export function resolveRealtimeVoiceConfig(params: {
  env: NodeJS.ProcessEnv;
  persisted: PersistedConfig;
}): ResolvedRealtimeVoiceConfig {
  const { env, persisted } = params;
  const voiceMode = persisted.features?.voiceMode;
  const realtime = voiceMode?.realtime;
  const connection = resolveConnection(realtime, voiceMode, env);
  return {
    engine: parseEngine(env.PASEO_VOICE_ENGINE) ?? voiceMode?.engine ?? "cascaded",
    voiceModeEnabled: parseBoolean(env.PASEO_VOICE_MODE_ENABLED) ?? voiceMode?.enabled ?? false,
    enabled: realtime?.enabled !== false,
    vendor: realtime?.vendor ?? "openai",
    model: firstString(env.PASEO_REALTIME_MODEL, realtime?.model) ?? DEFAULT_REALTIME_MODEL,
    voice: firstString(env.PASEO_REALTIME_VOICE, realtime?.voice) ?? DEFAULT_REALTIME_VOICE,
    ...connection,
    ...resolveGuardOverrides(realtime),
  };
}

export function evaluateRealtimeVoiceReadiness(
  config: ResolvedRealtimeVoiceConfig,
): RealtimeVoiceReadiness {
  if (!config.voiceModeEnabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Voice mode is off. Turn it on in Settings > Voice.",
    };
  }
  if (!config.enabled) {
    return {
      enabled: false,
      available: false,
      reasonCode: "disabled",
      message: "Realtime voice is disabled in daemon config.",
    };
  }
  if (!SUPPORTED_VENDORS.has(config.vendor)) {
    return {
      enabled: true,
      available: false,
      reasonCode: "realtime_vendor_unsupported",
      message: `Realtime voice is unavailable: vendor "${config.vendor}" is not supported by this daemon.`,
    };
  }
  if (!config.apiKey) {
    return {
      enabled: true,
      available: false,
      reasonCode: "realtime_api_key_missing",
      message: "Realtime voice is unavailable: no OpenAI API key is configured.",
    };
  }
  return {
    enabled: true,
    available: true,
    reasonCode: "ready",
    message: "Realtime voice is ready.",
  };
}
