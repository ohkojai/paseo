// Paid end-to-end probe of realtime voice through the daemon. It SPENDS REAL MONEY (a few cents).
// Run: npx tsx packages/server/scripts/realtime-daemon-smoke.ts [--config <config.json>]
// Caps: 2 min wall clock, one attempt, no retries. The key is never printed.
//
// Starts an in-process test daemon with the real OpenAI key and a scripted agent, enters realtime
// voice mode, speaks one clip, and prints JSON lines: what the client saw, the prompt the agent
// received, and the spoken follow-up after the agent finishes its turn.
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentPromptInput } from "../src/server/agent/agent-sdk-types.js";
import type { PersistedConfig } from "../src/server/persisted-config.js";
import type { SessionOutboundMessage } from "../src/server/messages.js";
import { createDaemonTestContext } from "../src/server/test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../src/server/test-utils/fake-agent-client.js";
import { resolveRealtimeVoiceConfig } from "../src/server/session/voice/realtime/realtime-config.js";
import { unwrapVoiceRequest } from "../src/server/session/voice/realtime/voice-request.js";

const WALL_CLOCK_CAP_MS = 2 * 60 * 1000;
const CHUNK_MS = 100;
const TRAILING_SILENCE_MS = 1500;
const CLIP_TEXT = "Please ask the agent to run the tests.";
const TTS_URL = "https://api.openai.com/v1/audio/speech";
const PROMPT_WAIT_MS = 40_000;
const FOLLOW_UP_WAIT_MS = 40_000;
const AGENT_FINISH_DELAY_MS = 2_500;

let apiKeyForRedaction = "";

function redact(text: string): string {
  let out = text;
  if (apiKeyForRedaction) {
    out = out.split(apiKeyForRedaction).join("[redacted]");
  }
  return out
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_*-]{6,}/g, "sk-[redacted]");
}

const startedAt = performance.now();

function emit(event: string, data: Record<string, unknown> = {}): void {
  const t = Math.round(performance.now() - startedAt);
  writeSync(1, `${redact(JSON.stringify({ t, event, ...data }))}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadPersisted(configPath: string): PersistedConfig {
  return existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, "utf8")) as PersistedConfig)
    : ({} as PersistedConfig);
}

function parseConfigPath(argv: string[]): string {
  const index = argv.indexOf("--config");
  return index >= 0 && argv[index + 1]
    ? argv[index + 1]
    : path.join(homedir(), ".paseo-realtime-voice", "config.json");
}

async function loadClip24k(apiKey: string): Promise<Buffer> {
  const clipDir = fileURLToPath(new URL("../../../.dev/realtime-smoke-clips", import.meta.url));
  mkdirSync(clipDir, { recursive: true });
  const file = path.join(clipDir, "runTests.pcm");
  if (existsSync(file)) {
    emit("clip", { source: "cache" });
    return readFileSync(file);
  }
  const response = await fetch(TTS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "tts-1",
      voice: "alloy",
      input: CLIP_TEXT,
      response_format: "pcm",
    }),
  });
  if (!response.ok) {
    throw new Error(`TTS failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  const pcm = Buffer.from(await response.arrayBuffer());
  writeFileSync(file, pcm);
  emit("clip", { source: "tts-1", chars: CLIP_TEXT.length });
  return pcm;
}

function decimate24kTo16k(pcm24k: Buffer): Buffer {
  const samples = pcm24k.length >> 1;
  const outCount = Math.floor(((samples - 1) * 2) / 3);
  const out = Buffer.alloc(outCount * 2);
  for (let index = 0; index < outCount; index += 1) {
    const position = index * 1.5;
    const base = Math.floor(position);
    const frac = position - base;
    const a = pcm24k.readInt16LE(base * 2);
    const b = pcm24k.readInt16LE((base + 1) * 2);
    out.writeInt16LE(Math.round(a * (1 - frac) + b * frac), index * 2);
  }
  return out;
}

function promptText(prompt: AgentPromptInput): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt);
}

async function waitUntil(label: string, timeoutMs: number, check: () => boolean): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(100);
  }
  emit("timeout", { waitingFor: label });
  return false;
}

async function main(): Promise<void> {
  const persisted = loadPersisted(parseConfigPath(process.argv.slice(2)));
  const resolved = resolveRealtimeVoiceConfig({
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    persisted,
  });
  if (!resolved.apiKey) {
    throw new Error("No OpenAI API key found in the config or OPENAI_API_KEY.");
  }
  apiKeyForRedaction = resolved.apiKey;
  const config = {
    ...resolved,
    engine: "realtime" as const,
    voiceModeEnabled: true,
    enabled: true,
    maxSessionMs: 110_000,
    idleTimeoutMs: 100_000,
  };
  emit("config", { model: config.model, voice: config.voice, vendor: config.vendor });

  const clip16 = decimate24kTo16k(await loadClip24k(config.apiKey ?? ""));

  const prompts: string[] = [];
  let turnFinished = false;
  let turnStarted = false;
  const cwd = await mkdtemp(path.join(tmpdir(), "realtime-daemon-smoke-"));
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        const text = promptText(prompt);
        prompts.push(text);
        turnStarted = true;
        emit("agent_prompt", {
          raw: text,
          voiceRequestWrapped: unwrapVoiceRequest(text).wasVoice,
          unwrapped: unwrapVoiceRequest(text).text,
        });
      },
      beforeTurnComplete: async () => {
        await sleep(AGENT_FINISH_DELAY_MS);
        turnFinished = true;
        emit("agent_turn_finished");
      },
    }),
    speech: {
      providers: {
        dictationStt: { provider: "local", explicit: true, enabled: false },
        voiceTurnDetection: { provider: "local", explicit: true, enabled: false },
        voiceStt: { provider: "local", explicit: true, enabled: false },
        voiceTts: { provider: "local", explicit: true, enabled: false },
      },
      realtime: config,
    },
  });

  let audioFrames = 0;
  let audioFramesAtFinish = -1;
  const assistantTexts: string[] = [];
  let assistantTextsAtFinish = -1;
  const unsubscribe = ctx.client.subscribeRawMessages((message: SessionOutboundMessage) => {
    switch (message.type) {
      case "voice_input_state":
        emit("voice_input_state", { isSpeaking: message.payload.isSpeaking });
        return;
      case "transcription_result":
        emit("transcription_result", { text: message.payload.text });
        return;
      case "activity_log":
        if (message.payload.type === "assistant") assistantTexts.push(message.payload.content);
        emit("activity_log", { type: message.payload.type, content: message.payload.content });
        return;
      case "audio_output":
        audioFrames += 1;
        if (turnFinished && audioFramesAtFinish < 0) audioFramesAtFinish = audioFrames - 1;
        if (turnFinished && assistantTextsAtFinish < 0)
          assistantTextsAtFinish = assistantTexts.length;
        void ctx.client.audioPlayed(message.payload.id);
        return;
      default:
        return;
    }
  });

  let capped = false;
  const cap = setTimeout(() => {
    capped = true;
    emit("wall_clock_cap");
    void ctx.cleanup().finally(() => process.exit(2));
  }, WALL_CLOCK_CAP_MS);

  try {
    const agent = await ctx.client.createAgent({ provider: "claude", cwd });
    const response = await ctx.client.setVoiceMode(true, agent.id);
    emit("voice_mode", { accepted: response.accepted, enabled: response.enabled });

    const chunkBytes = ((16000 * CHUNK_MS) / 1000) * 2;
    const silence = Buffer.alloc(Math.ceil(TRAILING_SILENCE_MS / CHUNK_MS) * chunkBytes);
    const total = Buffer.concat([clip16, silence]);
    const chunkCount = Math.ceil(total.length / chunkBytes);
    const streamStart = performance.now();
    emit("audio_in_start", { chunks: chunkCount });
    for (let index = 0; index < chunkCount; index += 1) {
      if (capped) break;
      const chunk = total.subarray(index * chunkBytes, (index + 1) * chunkBytes);
      await ctx.client.sendVoiceAudioChunk(chunk.toString("base64"), "audio/pcm;rate=16000");
      const wait = streamStart + (index + 1) * CHUNK_MS - performance.now();
      if (wait > 0) await sleep(wait);
    }
    emit("audio_in_end");

    const gotPrompt = await waitUntil("agent prompt", PROMPT_WAIT_MS, () => turnStarted);
    const gotFinish =
      gotPrompt && (await waitUntil("agent turn finish", 15_000, () => turnFinished));
    let followUpFrames = 0;
    let followUpTexts: string[] = [];
    if (gotFinish) {
      await waitUntil("spoken follow-up", FOLLOW_UP_WAIT_MS, () => audioFramesAtFinish >= 0);
      await sleep(3000);
      followUpFrames = audioFramesAtFinish >= 0 ? audioFrames - audioFramesAtFinish : 0;
      followUpTexts =
        assistantTextsAtFinish >= 0 ? assistantTexts.slice(assistantTextsAtFinish) : [];
    }
    emit("summary", {
      audioOutputFramesTotal: audioFrames,
      promptsReceived: prompts.length,
      promptWrapped: prompts.length > 0 && unwrapVoiceRequest(prompts[0]).wasVoice,
      agentFinished: turnFinished,
      followUpAudioFrames: followUpFrames,
      followUpAssistantTexts: followUpTexts,
    });
    await ctx.client.setVoiceMode(false);
    emit("voice_mode_off");
  } finally {
    clearTimeout(cap);
    unsubscribe();
    await ctx.cleanup().catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    emit("error", { message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  },
);
