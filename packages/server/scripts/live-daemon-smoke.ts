// Paid end-to-end probe of GPT-Live voice mode through the in-process daemon. It SPENDS REAL MONEY (a few cents).
// Run: npx tsx packages/server/scripts/live-daemon-smoke.ts [--sections A,B,C,D] [--config <config.json>] [--record <dir>] [--dry-run]
// --record <dir> writes the vendor audio frames and the forwarded `audio_output` chunks with their arrival
// times (vendor.pcm/vendor.jsonl, forwarded.pcm/chunks.jsonl) for scripts/live-audio-analysis.ts.
// Caps: 3 min wall clock, one live session, one attempt per section, no retries; the key is never printed.
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import type { AgentPromptInput } from "../src/server/agent/agent-sdk-types.js";
import type { SessionOutboundMessage } from "../src/server/messages.js";
import type { PersistedConfig } from "../src/server/persisted-config.js";
import {
  resolveRealtimeVoiceConfig,
  type ResolvedRealtimeVoiceConfig,
} from "../src/server/session/voice/realtime/realtime-config.js";
import { startFakeOpenAILiveServer } from "../src/server/session/voice/realtime/test-utils/fake-openai-live-server.js";
import {
  sineBurst,
  toPcm16,
} from "../src/server/session/voice/realtime/test-utils/synthetic-audio.js";
import { unwrapVoiceRequest } from "../src/server/session/voice/realtime/voice-request.js";
import { createDaemonTestContext } from "../src/server/test-utils/daemon-test-context.js";
import { createTestAgentClients } from "../src/server/test-utils/fake-agent-client.js";

const WALL_CLOCK_CAP_MS = 3 * 60 * 1000;
const MODEL = "gpt-live-1.1";
const UPSTREAM_URL = "wss://api.openai.com/v1/live/sessions";
const TTS_URL = "https://api.openai.com/v1/audio/speech";
const TTS_USD_PER_MILLION_CHARS = 15;
const LIVE_USD_PER_SECOND = 0.05 / 60;
const CHUNK_MS = 100;
const MIC_RATE_HZ = 16000;
const CHUNK_BYTES = (MIC_RATE_HZ * CHUNK_MS * 2) / 1000;
const MIN_SECTION_REMAINING_MS = 30_000;
const AGENT_FINISH_DELAY_MS = 2500;
const HOLD_MARKER = "HOLD";
const LOUD_RMS = 120;
const PCM24_BYTES_PER_MS = 48;
const QUIET_GAP_MS = 400;

const CLIPS = {
  runTests: "Please ask the agent to run the tests.",
  story: "Tell me a long story about a lighthouse keeper, in at least ten sentences.",
  waitStop: "Wait, stop.",
  yes: "Yes, go ahead.",
} as const;
type ClipName = keyof typeof CLIPS;

const dryRun = process.argv.includes("--dry-run");
const timeoutScale = dryRun ? 0.05 : 1;
const startedAt = performance.now();
let apiKeyForRedaction = "";
let ttsChars = 0;

function redact(text: string): string {
  let out = text;
  if (apiKeyForRedaction) {
    out = out.split(apiKeyForRedaction).join("[redacted]");
  }
  return out
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
    .replace(/sk-[A-Za-z0-9_*-]{6,}/g, "sk-[redacted]");
}

function now(): number {
  return Math.round(performance.now() - startedAt);
}

function emit(event: string, data: Record<string, unknown> = {}): void {
  writeSync(1, `${redact(JSON.stringify({ t: now(), event, ...data }))}\n`);
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remainingMs(): number {
  return WALL_CLOCK_CAP_MS - now();
}

function promptText(prompt: AgentPromptInput): string {
  return typeof prompt === "string" ? prompt : JSON.stringify(prompt);
}

function rmsOf(pcm: Buffer): number {
  const count = pcm.length >> 1;
  if (count === 0) return 0;
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const sample = pcm.readInt16LE(index * 2);
    sum += sample * sample;
  }
  return Math.round(Math.sqrt(sum / count));
}

// --- Config and clips ----------------------------------------------------------------------------

function parseOption(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}

function loadRealtimeConfig(): ResolvedRealtimeVoiceConfig {
  if (dryRun) {
    return resolveRealtimeVoiceConfig({
      env: { OPENAI_API_KEY: "sk-dry-run" },
      persisted: {} as PersistedConfig,
    });
  }
  const configPath = parseOption(
    "--config",
    path.join(homedir(), ".paseo-realtime-voice", "config.json"),
  );
  const persisted = existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, "utf8")) as PersistedConfig)
    : ({} as PersistedConfig);
  const resolved = resolveRealtimeVoiceConfig({
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    persisted,
  });
  if (!resolved.apiKey) {
    throw new Error("No OpenAI API key found in the config or OPENAI_API_KEY.");
  }
  return resolved;
}

function downsample24to16(pcm24: Buffer): Buffer {
  const inCount = pcm24.length >> 1;
  const outCount = Math.floor((inCount * 2) / 3);
  const out = Buffer.alloc(outCount * 2);
  for (let index = 0; index < outCount; index += 1) {
    const position = (index * 3) / 2;
    const base = Math.floor(position);
    const fraction = position - base;
    const first = pcm24.readInt16LE(base * 2);
    const second = base + 1 < inCount ? pcm24.readInt16LE((base + 1) * 2) : first;
    out.writeInt16LE(Math.round(first * (1 - fraction) + second * fraction), index * 2);
  }
  return out;
}

async function loadClip16k(clipDir: string, apiKey: string, name: ClipName): Promise<Buffer> {
  if (dryRun) {
    return toPcm16(sineBurst(3000, 220, name === "story" ? 2000 : 800, MIC_RATE_HZ));
  }
  const file = path.join(clipDir, `${name}.pcm`);
  if (existsSync(file)) {
    return downsample24to16(readFileSync(file));
  }
  const response = await fetch(TTS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "tts-1",
      voice: "alloy",
      input: CLIPS[name],
      response_format: "pcm",
    }),
  });
  if (!response.ok) {
    throw new Error(
      `TTS failed for "${name}": HTTP ${response.status} ${(await response.text()).slice(0, 200)}`,
    );
  }
  const pcm24 = Buffer.from(await response.arrayBuffer());
  ttsChars += CLIPS[name].length;
  writeFileSync(file, pcm24);
  return downsample24to16(pcm24);
}

// --- Wire proxy: forwards GPT-Live frames unchanged and records what crossed ---------------------------

interface WireEvent {
  t: number;
  dir: "c2s" | "s2c";
  type: string;
  detail?: Record<string, unknown>;
}

interface WireAudio {
  t: number;
  rms: number;
  pcm: Buffer;
}

interface Wire {
  url: string;
  events: WireEvent[];
  audio: WireAudio[];
  upgradeAuthorized: boolean;
  close(): Promise<void>;
  terminate(): void;
}

function clip(text: unknown, max = 300): string {
  return String(text ?? "").slice(0, max);
}

function summarizeClient(event: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (event.type) {
    case "session.start": {
      const session = (event.session ?? {}) as Record<string, unknown>;
      const instructions = typeof session.instructions === "string" ? session.instructions : "";
      return {
        model: session.model,
        instructionsChars: instructions.length,
        inputItems: Array.isArray(session.input) ? session.input.length : 0,
        delegation: session.delegation,
      };
    }
    case "session.commentary.append":
    case "session.thinking.append":
    case "session.instructions.append":
      return { delegationId: event.delegation_id ?? null, content: clip(event.content) };
    default:
      return undefined;
  }
}

function summarizeServer(event: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (event.type) {
    case "session.started": {
      const session = (event.session ?? {}) as Record<string, unknown>;
      return { id: session.id, expiresAt: session.expires_at };
    }
    case "session.input_transcript.delta":
    case "session.output_transcript.delta":
      return { delta: clip(event.delta), startMs: event.start_ms, endMs: event.end_ms };
    case "session.delegation.created":
      return { offsetMs: event.offset_ms, delegation: event.delegation };
    case "session.closed":
      return { reason: event.reason, usage: event.usage };
    case "error":
      return { error: event.error };
    default:
      return undefined;
  }
}

async function startWire(params: { upstreamUrl: string }): Promise<Wire> {
  const events: WireEvent[] = [];
  const audio: WireAudio[] = [];
  const sockets = new Set<WebSocket>();
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (address === null || typeof address === "string")
    throw new Error("wire proxy has no TCP address");
  const wire: Wire = {
    url: `ws://127.0.0.1:${address.port}/v1/live/sessions`,
    events,
    audio,
    upgradeAuthorized: false,
    async close() {
      this.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
    terminate() {
      for (const socket of sockets) socket.terminate();
    },
  };
  const safeCloseCode = (code: number): number =>
    code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1011;

  wss.on("connection", (client, request) => {
    const authorization = request.headers.authorization;
    wire.upgradeAuthorized =
      typeof authorization === "string" && authorization.startsWith("Bearer ");
    const upstream = new WebSocket(params.upstreamUrl, {
      headers: authorization ? { Authorization: authorization } : {},
    });
    sockets.add(client);
    sockets.add(upstream);
    const pending: Array<{ data: Buffer; isBinary: boolean }> = [];
    client.on("message", (data: Buffer, isBinary: boolean) => {
      try {
        const event = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (event.type !== "session.input_audio.append") {
          events.push({
            t: now(),
            dir: "c2s",
            type: String(event.type),
            detail: summarizeClient(event),
          });
        }
      } catch {
        events.push({ t: now(), dir: "c2s", type: "unparsed" });
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
      else pending.push({ data, isBinary });
    });
    upstream.on("open", () => {
      for (const item of pending.splice(0)) upstream.send(item.data, { binary: item.isBinary });
    });
    upstream.on("message", (data: Buffer, isBinary: boolean) => {
      try {
        const event = JSON.parse(data.toString("utf8")) as Record<string, unknown>;
        if (event.type === "session.output_audio.delta") {
          const pcm = Buffer.from(String(event.delta), "base64");
          audio.push({ t: now(), rms: rmsOf(pcm), pcm });
        } else if (event.type !== "session.usage.updated") {
          events.push({
            t: now(),
            dir: "s2c",
            type: String(event.type),
            detail: summarizeServer(event),
          });
        }
      } catch {
        events.push({ t: now(), dir: "s2c", type: "unparsed" });
      }
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    });
    upstream.on("unexpected-response", (_request, response) => {
      events.push({
        t: now(),
        dir: "s2c",
        type: "upgrade_rejected",
        detail: { status: response.statusCode },
      });
      client.close(1011);
    });
    upstream.on("close", (code) => client.close(safeCloseCode(code)));
    upstream.on("error", () => undefined);
    client.on("close", () => upstream.close());
    client.on("error", () => undefined);
  });
  return wire;
}

// --- Mic streamer: continuous 16 kHz chunks, silence between clips -----------------------------------------

interface MicSend {
  startT: number;
  endT: number;
}

interface MicItem {
  buffer: Buffer;
  first?: () => void;
  last?: () => void;
}

class Mic {
  private readonly queue: MicItem[] = [];
  private stopped = false;
  private readonly silence = Buffer.alloc(CHUNK_BYTES);

  constructor(private readonly send: (base64: string) => Promise<void>) {}

  async run(): Promise<void> {
    const origin = performance.now();
    let sent = 0;
    while (!this.stopped) {
      const item = this.queue.shift();
      item?.first?.();
      await this.send((item?.buffer ?? this.silence).toString("base64"));
      item?.last?.();
      sent += 1;
      const wait = origin + sent * CHUNK_MS - performance.now();
      if (wait > 0) await sleep(wait);
    }
  }

  speak(pcm: Buffer): Promise<MicSend> {
    return new Promise((resolve) => {
      let startT = 0;
      const count = Math.ceil(pcm.length / CHUNK_BYTES);
      for (let index = 0; index < count; index += 1) {
        const buffer = Buffer.alloc(CHUNK_BYTES);
        pcm.copy(buffer, 0, index * CHUNK_BYTES, Math.min(pcm.length, (index + 1) * CHUNK_BYTES));
        this.queue.push({
          buffer,
          ...(index === 0 ? { first: () => (startT = now()) } : {}),
          ...(index === count - 1 ? { last: () => resolve({ startT, endT: now() }) } : {}),
        });
      }
    });
  }

  stop(): void {
    this.stopped = true;
  }
}

// --- Observation -----------------------------------------------------------------------------------

interface ClientAudio {
  t: number;
  ms: number;
  rms: number;
  pcm: Buffer;
  groupId: string;
  chunkIndex: number;
  isLast: boolean;
}

interface Observed {
  audio: ClientAudio[];
  voiceStates: Array<{ t: number; isSpeaking: boolean }>;
  logs: Array<{ t: number; type: string; content: string }>;
  prompts: Array<{ t: number; raw: string; wasVoice: boolean; text: string }>;
  interrupts: number;
  agentFinishedAt: number[];
  permissionRequestedAt: number[];
  resolutions: Array<{ t: number; behavior: string }>;
}

async function waitFor(
  label: string,
  timeoutMs: number,
  check: () => boolean,
): Promise<number | null> {
  const deadline = performance.now() + timeoutMs * timeoutScale;
  while (performance.now() < deadline) {
    if (check()) return now();
    await sleep(50);
  }
  emit("timeout", { waitingFor: label });
  return null;
}

async function waitQuiet(observed: Observed, quietMs: number, maxMs: number): Promise<void> {
  const deadline = performance.now() + maxMs * timeoutScale;
  while (performance.now() < deadline) {
    const last = observed.audio.at(-1)?.t ?? Number.NEGATIVE_INFINITY;
    if (now() - last >= quietMs * Math.max(timeoutScale, 0.2)) return;
    await sleep(50);
  }
}

function audioSegments(frames: readonly ClientAudio[], originT: number) {
  const segments: Array<{ fromMs: number; toMs: number; audioMs: number; frames: number }> = [];
  for (const frame of frames) {
    const last = segments.at(-1);
    const fromMs = frame.t - originT;
    if (last && fromMs - last.toMs <= QUIET_GAP_MS) {
      last.toMs = fromMs;
      last.audioMs += frame.ms;
      last.frames += 1;
    } else {
      segments.push({ fromMs, toMs: fromMs, audioMs: frame.ms, frames: 1 });
    }
  }
  return segments;
}

function audioStats(frames: readonly ClientAudio[], windowMs: number) {
  const audioMs = frames.reduce((total, frame) => total + frame.ms, 0);
  return {
    frames: frames.length,
    audioMs: Math.round(audioMs),
    quietFrames: frames.filter((frame) => frame.rms < LOUD_RMS).length,
    windowMs: Math.round(windowMs),
    audioShareOfWindow: windowMs > 0 ? Number((audioMs / windowMs).toFixed(2)) : null,
  };
}

function wireSince(wire: Wire, fromT: number, dir: WireEvent["dir"], type?: string): WireEvent[] {
  return wire.events.filter(
    (event) => event.t >= fromT && event.dir === dir && (type === undefined || event.type === type),
  );
}

function wireLoudSegments(wire: Wire, fromT: number) {
  const loud = wire.audio.filter((frame) => frame.t >= fromT && frame.rms >= LOUD_RMS);
  const segments: Array<{ fromMs: number; toMs: number }> = [];
  for (const frame of loud) {
    const offset = frame.t - fromT;
    const last = segments.at(-1);
    if (last && offset - last.toMs <= QUIET_GAP_MS) last.toMs = offset;
    else segments.push({ fromMs: offset, toMs: offset });
  }
  return segments;
}

// --- Sections -------------------------------------------------------------------------------------

interface Harness {
  wire: Wire;
  mic: Mic;
  observed: Observed;
  clips: Record<ClipName, Buffer>;
  agentId: string;
  sendMessage(text: string): Promise<void>;
  holdGate: { release(): void };
  agentStatus(): Promise<string | null>;
}

function assistantTextSince(observed: Observed, fromT: number): string[] {
  return observed.logs
    .filter((log) => log.type === "assistant" && log.t >= fromT)
    .map((log) => log.content);
}

async function sectionA(h: Harness): Promise<void> {
  const { observed, wire } = h;
  const promptsBefore = observed.prompts.length;
  const clipSend = await h.mic.speak(h.clips.runTests);
  emit("A.clip_streamed", { startT: clipSend.startT, endT: clipSend.endT });
  const promptT = await waitFor(
    "A agent prompt",
    20_000,
    () => observed.prompts.length > promptsBefore,
  );
  const finishedBefore = observed.agentFinishedAt.length;
  const prompt = observed.prompts[promptsBefore];
  const delegation = wireSince(wire, clipSend.startT, "s2c", "session.delegation.created");
  const userDeltas = wireSince(wire, clipSend.startT, "s2c", "session.input_transcript.delta");
  let promptPath = "none";
  if (prompt !== undefined) {
    promptPath = delegation.length > 0 ? "delegation" : "fallback";
  }
  emit("A.prompt", {
    arrivedAfterClipEndMs: promptT === null ? null : promptT - clipSend.endT,
    wrapped: prompt?.wasVoice ?? null,
    text: prompt?.text ?? null,
    path: promptPath,
    delegationCreatedAfterClipEndMs: delegation[0] ? delegation[0].t - clipSend.endT : null,
    lastUserDeltaAfterClipEndMs: userDeltas.at(-1) ? userDeltas.at(-1)!.t - clipSend.endT : null,
    userTranscript: userDeltas.map((event) => event.detail?.delta).join(""),
  });
  emit("A.before_finish", {
    ...audioStats(
      observed.audio.filter((frame) => frame.t >= clipSend.startT && frame.t <= (promptT ?? now())),
      (promptT ?? now()) - clipSend.startT,
    ),
    voiceStates: observed.voiceStates.filter((state) => state.t >= clipSend.startT),
    assistantTexts: assistantTextSince(observed, clipSend.startT),
    userLogs: observed.logs.filter((log) => log.type === "transcript" && log.t >= clipSend.startT),
  });
  const finishT = await waitFor(
    "A agent turn finish",
    15_000,
    () => observed.agentFinishedAt.length > finishedBefore,
  );
  if (finishT === null) return;
  await sectionAFollowUp(h, finishT);
}

async function sectionAFollowUp(h: Harness, finishT: number): Promise<void> {
  const { observed, wire } = h;
  const isAppend = (event: WireEvent): boolean =>
    event.dir === "c2s" &&
    event.type.endsWith(".append") &&
    event.type !== "session.thinking.append";
  await waitFor("A follow-up append sent", 15_000, () =>
    wire.events.some((e) => e.t > finishT && isAppend(e)),
  );
  const append = wire.events.find((event) => event.t > finishT && isAppend(event));
  const appendT = append?.t ?? finishT;
  const followT = await waitFor("A spoken follow-up", 25_000, () =>
    observed.audio.some((frame) => frame.t > appendT),
  );
  await waitQuiet(observed, 2500, 15_000);
  const after = observed.audio.filter((frame) => frame.t > appendT);
  emit("A.follow_up", {
    appendType: append?.type ?? null,
    appendAfterFinishMs: append ? append.t - finishT : null,
    appendContent: append?.detail?.content ?? null,
    firstAudioAfterAppendMs: followT === null ? null : followT - appendT,
    ...audioStats(after, (after.at(-1)?.t ?? appendT) - appendT),
    assistantTexts: assistantTextSince(observed, appendT),
    allSentAfterFinish: wireSince(wire, finishT, "c2s").filter((event) =>
      event.type.endsWith(".append"),
    ),
  });
}

async function sectionB(h: Harness): Promise<void> {
  const { observed, wire } = h;
  const promptsBefore = observed.prompts.length;
  await h.sendMessage(`${HOLD_MARKER} keep working on the task`);
  await waitFor("B held agent run", 10_000, () => observed.prompts.length > promptsBefore);
  const storySend = await h.mic.speak(h.clips.story);
  const audioBefore = observed.audio.length;
  const speechT = await waitFor("B model starts the story", 25_000, () =>
    observed.audio
      .slice(audioBefore)
      .some((frame) => frame.t > storySend.endT && frame.rms >= LOUD_RMS),
  );
  if (speechT === null) {
    emit("B.skipped", { reason: "the model never started speaking" });
    h.holdGate.release();
    return;
  }
  await sleep(3000 * timeoutScale);
  const stillSpeaking = observed.audio.some((frame) => frame.t > now() - 800);
  const stateBefore = observed.voiceStates.length;
  const interruptSend = await h.mic.speak(h.clips.waitStop);
  await sleep(4000 * timeoutScale);
  await waitQuiet(observed, 2000, 20_000);
  const onset = interruptSend.startT;
  const frames = observed.audio.filter((frame) => frame.t >= onset);
  emit("B.interruption", {
    modelSpeakingAtOnset: stillSpeaking,
    clipOnsetT: onset,
    voiceStateEdges: observed.voiceStates
      .slice(stateBefore)
      .map((state) => ({ isSpeaking: state.isSpeaking, afterOnsetMs: state.t - onset })),
    clientAudioSegmentsAfterOnset: audioSegments(frames, onset),
    clientAudioStoppedAfterOnsetMs: frames.length === 0 ? null : frames.at(-1)!.t - onset,
    vendorLoudSegmentsAfterOnset: wireLoudSegments(wire, onset),
    userTranscriptAfterOnset: wireSince(wire, onset, "s2c", "session.input_transcript.delta")
      .map((event) => event.detail?.delta)
      .join(""),
    assistantTexts: assistantTextSince(observed, onset),
    guidesSent: wireSince(wire, onset, "c2s").filter((event) => event.type.endsWith(".append")),
  });
  const status = await h.agentStatus();
  emit("B.agent_run", {
    interrupts: observed.interrupts,
    status,
    promptsDuringB: observed.prompts.length - promptsBefore - 1,
  });
  const finishedBefore = observed.agentFinishedAt.length;
  h.holdGate.release();
  await waitFor(
    "B held run finish",
    10_000,
    () => observed.agentFinishedAt.length > finishedBefore,
  );
  await waitQuiet(observed, 3000, 25_000);
}

async function sectionC(h: Harness): Promise<void> {
  const { observed, wire } = h;
  const requestedBefore = observed.permissionRequestedAt.length;
  const resolvedBefore = observed.resolutions.length;
  await h.sendMessage("run rm -f permission.txt");
  const requestedT = await waitFor(
    "C permission request",
    10_000,
    () => observed.permissionRequestedAt.length > requestedBefore,
  );
  if (requestedT === null) return;
  const requestEventT = observed.permissionRequestedAt[requestedBefore];
  await waitFor("C announcement sent", 20_000, () =>
    wire.events.some(
      (e) => e.t >= requestEventT && e.dir === "c2s" && e.type === "session.instructions.append",
    ),
  );
  const announce = wire.events.find(
    (e) => e.t >= requestEventT && e.dir === "c2s" && e.type === "session.instructions.append",
  );
  const announceT = announce?.t ?? requestEventT;
  const firstAudioT = await waitFor("C permission announcement", 20_000, () =>
    observed.audio.some((frame) => frame.t > announceT),
  );
  await waitQuiet(observed, 1500, 15_000);
  emit("C.announcement", {
    announceSentAfterRequestMs: announce ? announce.t - requestEventT : null,
    announceContent: announce?.detail?.content ?? null,
    firstAudioAfterAnnounceMs: firstAudioT === null ? null : firstAudioT - announceT,
    ...audioStats(
      observed.audio.filter((frame) => frame.t > announceT),
      now() - announceT,
    ),
    assistantTexts: assistantTextSince(observed, requestEventT),
  });
  const yesSend = await h.mic.speak(h.clips.yes);
  const decidedT = await waitFor(
    "C allow resolution",
    20_000,
    () => observed.resolutions.length > resolvedBefore,
  );
  const isApproved = (event: WireEvent): boolean =>
    event.t > yesSend.endT &&
    event.dir === "c2s" &&
    event.type === "session.instructions.append" &&
    String(event.detail?.content).includes("Approved.");
  await waitFor("C confirmation sent", 15_000, () => wire.events.some(isApproved));
  const confirmT = wire.events.find(isApproved)?.t ?? null;
  const confirmAudioT =
    confirmT === null
      ? null
      : await waitFor("C confirmation spoken", 15_000, () =>
          observed.audio.some((frame) => frame.t > confirmT),
        );
  await waitQuiet(observed, 2500, 15_000);
  const resolutions = observed.resolutions.slice(resolvedBefore);
  emit("C.approval", {
    clipEndT: yesSend.endT,
    decidedAfterClipEndMs: decidedT === null ? null : decidedT - yesSend.endT,
    allowResolutions: resolutions.filter((resolution) => resolution.behavior === "allow").length,
    otherResolutions: resolutions.filter((resolution) => resolution.behavior !== "allow").length,
    userTranscript: wireSince(wire, yesSend.startT, "s2c", "session.input_transcript.delta")
      .map((event) => event.detail?.delta)
      .join(""),
    confirmationSentAfterDecisionMs:
      confirmT === null || decidedT === null ? null : confirmT - decidedT,
    confirmationFirstAudioAfterSentMs:
      confirmT === null || confirmAudioT === null ? null : confirmAudioT - confirmT,
    confirmationAudio: audioStats(
      observed.audio.filter((frame) => frame.t > (confirmT ?? yesSend.endT)),
      now() - (confirmT ?? yesSend.endT),
    ),
    assistantTexts: assistantTextSince(observed, yesSend.startT),
    sent: wireSince(wire, yesSend.startT, "c2s").filter((event) => event.type.endsWith(".append")),
  });
}

/** Listens to an uninterrupted story so `--record` captures long continuous speech. */
async function sectionD(h: Harness): Promise<void> {
  const { observed } = h;
  const storySend = await h.mic.speak(h.clips.story);
  const audioBefore = observed.audio.length;
  const speechT = await waitFor("D model starts the story", 25_000, () =>
    observed.audio.slice(audioBefore).some((frame) => frame.rms >= LOUD_RMS),
  );
  if (speechT === null) {
    emit("D.skipped", { reason: "the model never started speaking" });
    return;
  }
  await waitQuiet(observed, 3000, 45_000);
  const frames = observed.audio.slice(audioBefore);
  emit("D.story", {
    speechAfterClipEndMs: speechT - storySend.endT,
    ...audioStats(frames, now() - speechT),
  });
}

const SECTIONS: Record<string, { name: string; run: (h: Harness) => Promise<void> }> = {
  A: { name: "delegation and spoken follow-up", run: sectionA },
  B: { name: "interruption while the agent runs", run: sectionB },
  C: { name: "spoken permission approval", run: sectionC },
  D: { name: "uninterrupted story for audio capture", run: sectionD },
};

/** No-op without `--record <dir>`. */
function writeRecording(recordDir: string, wire: Wire, observed: Observed): void {
  if (!recordDir) return;
  const dir = path.resolve(recordDir);
  mkdirSync(dir, { recursive: true });
  let offset = 0;
  const vendorIndex = wire.audio.map((frame) => {
    const entry = { t: frame.t, offset, bytes: frame.pcm.length };
    offset += frame.pcm.length;
    return JSON.stringify(entry);
  });
  writeFileSync(path.join(dir, "vendor.pcm"), Buffer.concat(wire.audio.map((frame) => frame.pcm)));
  writeFileSync(path.join(dir, "vendor.jsonl"), `${vendorIndex.join("\n")}\n`);
  offset = 0;
  const chunkIndex = observed.audio.map((chunk) => {
    const entry = {
      t: chunk.t,
      offset,
      bytes: chunk.pcm.length,
      groupId: chunk.groupId,
      chunkIndex: chunk.chunkIndex,
      isLast: chunk.isLast,
    };
    offset += chunk.pcm.length;
    return JSON.stringify(entry);
  });
  writeFileSync(
    path.join(dir, "forwarded.pcm"),
    Buffer.concat(observed.audio.map((chunk) => chunk.pcm)),
  );
  writeFileSync(path.join(dir, "chunks.jsonl"), `${chunkIndex.join("\n")}\n`);
  emit("recorded", { dir, vendorFrames: wire.audio.length, chunks: observed.audio.length });
}

// --- Main ------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const requested = parseOption("--sections", "A,B,C")
    .split(",")
    .map((name) => name.trim().toUpperCase());
  for (const name of requested) {
    if (!SECTIONS[name]) throw new Error(`Unknown section "${name}"`);
  }
  const resolved = loadRealtimeConfig();
  apiKeyForRedaction = resolved.apiKey ?? "";
  const fake = dryRun
    ? await startFakeOpenAILiveServer({ expiresAt: Math.floor(Date.now() / 1000) + 7200 })
    : null;
  const wire = await startWire({ upstreamUrl: fake?.baseUrl ?? UPSTREAM_URL });
  const config: ResolvedRealtimeVoiceConfig = {
    ...resolved,
    engine: "realtime",
    voiceModeEnabled: true,
    enabled: true,
    model: MODEL,
    baseUrl: wire.url,
    maxSessionMs: 170_000,
    idleTimeoutMs: 100_000,
  };
  emit("config", { dryRun, model: config.model, voice: config.voice, sections: requested });

  const clipDir = fileURLToPath(new URL("../../../.dev/realtime-smoke-clips", import.meta.url));
  mkdirSync(clipDir, { recursive: true });
  const clips = {} as Record<ClipName, Buffer>;
  for (const name of Object.keys(CLIPS) as ClipName[]) {
    clips[name] = await loadClip16k(clipDir, config.apiKey ?? "", name);
  }
  emit("clips", {
    ttsChars,
    bytes: Object.fromEntries(Object.entries(clips).map(([k, v]) => [k, v.length])),
  });

  const observed: Observed = {
    audio: [],
    voiceStates: [],
    logs: [],
    prompts: [],
    interrupts: 0,
    agentFinishedAt: [],
    permissionRequestedAt: [],
    resolutions: [],
  };
  let releaseHold: () => void = () => undefined;
  const holdPromise = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  const cwd = await mkdtemp(path.join(tmpdir(), "live-daemon-smoke-"));
  const ctx = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      onStartTurn: (prompt) => {
        const raw = promptText(prompt);
        const unwrapped = unwrapVoiceRequest(raw);
        observed.prompts.push({
          t: now(),
          raw: raw.slice(0, 400),
          wasVoice: unwrapped.wasVoice,
          text: unwrapped.text,
        });
      },
      beforeTurnComplete: async (prompt) => {
        const raw = promptText(prompt);
        if (raw.includes(HOLD_MARKER)) {
          await holdPromise;
        } else if (unwrapVoiceRequest(raw).wasVoice) {
          await sleep(AGENT_FINISH_DELAY_MS * timeoutScale);
        }
        observed.agentFinishedAt.push(now());
        emit("agent_turn_finishing", { held: raw.includes(HOLD_MARKER) });
      },
      onInterrupt: () => {
        observed.interrupts += 1;
        emit("agent_interrupted");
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
  const { client } = ctx;
  const unsubscribeMessages = client.subscribeRawMessages((message: SessionOutboundMessage) => {
    switch (message.type) {
      case "voice_input_state":
        observed.voiceStates.push({ t: now(), isSpeaking: message.payload.isSpeaking });
        return;
      case "activity_log":
        observed.logs.push({
          t: now(),
          type: message.payload.type,
          content: message.payload.content,
        });
        return;
      case "audio_output": {
        const pcm = Buffer.from(message.payload.audio, "base64");
        observed.audio.push({
          t: now(),
          ms: pcm.length / PCM24_BYTES_PER_MS,
          rms: rmsOf(pcm),
          pcm,
          groupId: message.payload.groupId ?? message.payload.id,
          chunkIndex: message.payload.chunkIndex ?? 0,
          isLast: message.payload.isLastChunk ?? true,
        });
        void client.audioPlayed(message.payload.id).catch(() => undefined);
        return;
      }
      default:
        return;
    }
  });

  let finished = false;
  const mic = new Mic((base64) => client.sendVoiceAudioChunk(base64, "audio/pcm;rate=16000"));
  const cleanup = async (): Promise<void> => {
    mic.stop();
    releaseHold();
    unsubscribeMessages();
    wire.terminate();
    await ctx.cleanup().catch(() => undefined);
    await wire.close().catch(() => undefined);
    await fake?.close().catch(() => undefined);
    await rm(cwd, { recursive: true, force: true });
  };
  const cap = setTimeout(() => {
    emit("abort", { reason: "wall clock cap reached" });
    wire.terminate();
    void cleanup().finally(() => process.exit(3));
  }, WALL_CLOCK_CAP_MS);

  let failures = 0;
  try {
    const agent = await client.createAgent({ provider: "claude", cwd });
    const unsubscribeAgent = ctx.daemon.daemon.agentManager.subscribe(
      (event) => {
        if (event.type !== "agent_stream") return;
        const stream = event.event;
        if (stream.type === "permission_requested") {
          observed.permissionRequestedAt.push(now());
          emit("agent_permission_requested", { tool: stream.request.name });
        } else if (stream.type === "permission_resolved") {
          observed.resolutions.push({ t: now(), behavior: stream.resolution.behavior });
          emit("agent_permission_resolved", { behavior: stream.resolution.behavior });
        }
      },
      { agentId: agent.id, replayState: false },
    );
    const response = await client.setVoiceMode(true, agent.id);
    emit("voice_mode", { accepted: response.accepted, enabled: response.enabled });
    void mic.run();
    await sleep(1500 * Math.max(timeoutScale, 0.2));

    const harness: Harness = {
      wire,
      mic,
      observed,
      clips,
      agentId: agent.id,
      sendMessage: async (text) => {
        await client.sendMessage(agent.id, text);
      },
      holdGate: { release: releaseHold },
      agentStatus: async () => (await client.fetchAgent(agent.id))?.agent.status ?? null,
    };
    for (const name of requested) {
      const section = SECTIONS[name];
      if (remainingMs() < MIN_SECTION_REMAINING_MS * Math.max(timeoutScale, 0.2)) {
        emit("section_skipped", { section: name, reason: "not enough wall clock left" });
        continue;
      }
      emit("section_start", { section: name, name: section.name });
      try {
        await section.run(harness);
      } catch (error) {
        failures += 1;
        emit("section_error", { section: name, message: errorText(error) });
      }
      emit("section_end", { section: name });
    }

    const closeMark = now();
    await client.setVoiceMode(false);
    emit("voice_mode_off");
    await waitFor("session.closed", 8000, () =>
      wire.events.some((event) => event.t >= closeMark && event.type === "session.closed"),
    );
    unsubscribeAgent();
    const closed = wire.events.find((event) => event.type === "session.closed");
    const usageSeconds = Number(
      (closed?.detail?.usage as { seconds?: number } | undefined)?.seconds ?? 0,
    );
    const liveUsd = usageSeconds * LIVE_USD_PER_SECOND;
    const ttsUsd = (ttsChars * TTS_USD_PER_MILLION_CHARS) / 1_000_000;
    emit("wire_events", { events: wire.events });
    writeRecording(parseOption("--record", ""), wire, observed);
    emit("summary", {
      failures,
      upgradeAuthorized: wire.upgradeAuthorized,
      sessionClosed: closed?.detail ?? null,
      audioFramesTotal: observed.audio.length,
      promptsTotal: observed.prompts.length,
      interrupts: observed.interrupts,
      ttsChars,
      estimatedUsd: Number((liveUsd + ttsUsd).toFixed(4)),
      elapsedMs: now(),
    });
    finished = true;
  } finally {
    clearTimeout(cap);
    await cleanup();
  }
  process.exit(finished && failures === 0 ? 0 : 1);
}

main().catch((error: unknown) => {
  emit("fatal", { message: errorText(error) });
  process.exit(2);
});
