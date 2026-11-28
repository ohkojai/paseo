// Paid smoke test for the OpenAI realtime vendor session. It SPENDS REAL MONEY (cents per run).
// Run: npx tsx packages/server/scripts/realtime-smoke.ts --probes 1,2,3,4 [--config <config.json>]
// Caps per run: 4 min wall clock, 12 response.created events, one attempt per probe, no retries.
import { readFileSync, existsSync, mkdirSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import type { PersistedConfig } from "../src/server/persisted-config.js";
import { Pcm16Upsampler16To24 } from "../src/server/session/voice/realtime/audio-resample.js";
import { resolveRealtimeVoiceConfig } from "../src/server/session/voice/realtime/realtime-config.js";
import { OpenAIRealtimeSession } from "../src/server/session/voice/realtime/vendor/openai-realtime.js";
import {
  RealtimeVendorError,
  type RealtimeToolDefinition,
  type RealtimeVendorConnectConfig,
  type RealtimeVendorEvent,
} from "../src/server/session/voice/realtime/vendor/realtime-vendor.js";

const MINI_MODEL = "gpt-realtime-2.1-mini";
const FULL_MODEL = "gpt-realtime-2.1";
const WALL_CLOCK_CAP_MS = 4 * 60 * 1000;
const MAX_RESPONSES = 12;
const CHUNK_MS = 100;
const SAMPLE_RATE_HZ = 24000;
const TRAILING_SILENCE_MS = 1300;
const TTS_URL = "https://api.openai.com/v1/audio/speech";

// Server event names that openai-realtime.ts maps; anything else seen on the wire is reported.
const MAPPED_RAW_EVENTS: ReadonlySet<string> = new Set([
  "session.updated",
  "input_audio_buffer.speech_started",
  "input_audio_buffer.speech_stopped",
  "conversation.item.input_audio_transcription.completed",
  "response.output_audio.delta",
  "response.output_audio_transcript.done",
  "response.created",
  "response.done",
  "error",
]);

// Rough USD per 1M tokens (audio rates; text tokens are billed lower, so this is an upper bound).
const PRICE_PER_MILLION: Record<string, { input: number; output: number }> = {
  [MINI_MODEL]: { input: 10, output: 20 },
  [FULL_MODEL]: { input: 32, output: 64 },
};
const TTS_USD_PER_MILLION_CHARS = 15;

const CLIPS = {
  hello: "Hello, can you hear me?",
  runTests: "Please ask the agent to run the tests.",
  stop: "Stop, wait.",
  twoPlusTwo: "Also, what is two plus two?",
} as const;
type ClipName = keyof typeof CLIPS;

const INSTRUCTIONS = [
  "You are the voice of the user's coding agent. You are a thin spoken front end.",
  "For anything about the code or the project, call the ask_agent tool with the user's request.",
  "Never state repository facts from your own knowledge.",
  "Before calling ask_agent, announce the delegation in a few words.",
  "System messages report what the agent did; when asked to respond, tell the user in one short sentence.",
  "Keep spoken replies short.",
].join(" ");

const ASK_AGENT_TOOL: RealtimeToolDefinition = {
  name: "ask_agent",
  description:
    "Send a request to the user's coding agent. Returns immediately; results arrive later.",
  parameters: {
    type: "object",
    properties: { request: { type: "string", description: "What the agent should do." } },
    required: ["request"],
  },
};

type ProbeStatus = "pass" | "fail" | "observed";

interface ProbeOutcome {
  status: ProbeStatus;
  observed: Record<string, unknown>;
}

interface TapeEntry {
  t: number;
  s: string;
  k: "vendor" | "raw" | "client";
  type: string;
  d?: Record<string, unknown>;
}

interface AudioAggregate {
  vendorChunks: number;
  vendorBytes: number;
  rawChunks: number;
  firstT: number;
  lastT: number;
  responseId: string | null;
}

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

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function emitLine(value: unknown): void {
  writeSync(1, `${redact(JSON.stringify(value))}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function flatten(value: unknown, depth: number, prefix = ""): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(value)) {
    out[prefix || "$"] = `array(${value.length})`;
    if (depth > 0) {
      value.slice(0, 4).forEach((item, index) => {
        if (typeof item === "object" && item !== null) {
          Object.assign(out, flatten(item, depth - 1, `${prefix}[${index}]`));
        }
      });
    }
    return out;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const childPath = prefix ? `${prefix}.${key}` : key;
      if (key === "instructions" || key === "delta" || key === "audio") {
        out[childPath] = `<${typeof child === "string" ? child.length : "?"} chars>`;
      } else if (typeof child === "object" && child !== null) {
        if (depth > 0) {
          Object.assign(out, flatten(child, depth - 1, childPath));
        } else {
          out[childPath] = Array.isArray(child) ? `array(${child.length})` : "{...}";
        }
      } else if (typeof child === "string" && child.length > 160) {
        out[childPath] = `<${child.length} chars>`;
      } else {
        out[childPath] = child;
      }
    }
    return out;
  }
  out[prefix || "$"] = value;
  return out;
}

class Tape {
  readonly entries: TapeEntry[] = [];
  readonly audio = new Map<string, AudioAggregate>();
  private readonly startedAt = performance.now();
  private readonly watchers = new Set<() => void>();

  now(): number {
    return Math.round(performance.now() - this.startedAt);
  }

  push(s: string, k: TapeEntry["k"], type: string, d?: Record<string, unknown>): void {
    this.entries.push({ t: this.now(), s, k, type, ...(d ? { d } : {}) });
    for (const watcher of Array.from(this.watchers)) {
      watcher();
    }
  }

  pushAudio(s: string, k: "vendor" | "raw", itemId: string, bytes: number, responseId: string) {
    const key = `${s}:${itemId}`;
    const t = this.now();
    let agg = this.audio.get(key);
    if (!agg) {
      agg = {
        vendorChunks: 0,
        vendorBytes: 0,
        rawChunks: 0,
        firstT: t,
        lastT: t,
        responseId: responseId || null,
      };
      this.audio.set(key, agg);
      this.push(s, k, "audio.first", { itemId, responseId, bytes });
    } else if (k === "vendor" && agg.vendorChunks === 0) {
      this.push(s, k, "audio.first", { itemId, responseId, bytes });
    }
    agg.lastT = t;
    if (k === "vendor") {
      agg.vendorChunks += 1;
      agg.vendorBytes += bytes;
    } else {
      agg.rawChunks += 1;
    }
  }

  find(match: (entry: TapeEntry) => boolean, from = 0): TapeEntry | undefined {
    for (let index = from; index < this.entries.length; index += 1) {
      if (match(this.entries[index])) {
        return this.entries[index];
      }
    }
    return undefined;
  }

  filter(match: (entry: TapeEntry) => boolean, from = 0): TapeEntry[] {
    return this.entries.slice(from).filter(match);
  }

  mark(): number {
    return this.entries.length;
  }

  waitFor(
    match: (entry: TapeEntry) => boolean,
    timeoutMs: number,
    from = 0,
  ): Promise<TapeEntry | undefined> {
    const existing = this.find(match, from);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve) => {
      const finish = (entry: TapeEntry | undefined): void => {
        clearTimeout(timer);
        this.watchers.delete(watcher);
        // eslint-disable-next-line promise/no-multiple-resolved -- timer and watcher race; resolve is idempotent
        resolve(entry);
      };
      const watcher = (): void => {
        const found = this.find(match, from);
        if (found) {
          finish(found);
        }
      };
      const timer = setTimeout(() => finish(undefined), timeoutMs);
      this.watchers.add(watcher);
    });
  }

  async quiet(quietMs: number, maxMs: number): Promise<void> {
    const deadline = performance.now() + maxMs;
    let lastCount = this.entries.length;
    let lastChange = performance.now();
    while (performance.now() < deadline) {
      await sleep(100);
      if (this.entries.length !== lastCount) {
        lastCount = this.entries.length;
        lastChange = performance.now();
      } else if (performance.now() - lastChange >= quietMs) {
        return;
      }
    }
  }

  compact(from = 0): unknown[] {
    const out: Array<{ t: number; tEnd?: number; n?: number; text: string; d?: unknown }> = [];
    for (const entry of this.entries.slice(from)) {
      const text = `${entry.s}/${entry.k}/${entry.type}`;
      const last = out[out.length - 1];
      if (last && last.text === text && !entry.d) {
        last.n = (last.n ?? 1) + 1;
        last.tEnd = entry.t;
        continue;
      }
      out.push({ t: entry.t, text, ...(entry.d ? { d: entry.d } : {}) });
    }
    return out;
  }

  audioSummary(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, agg] of this.audio) {
      out[key] = {
        ...agg,
        audioMs: Math.round((agg.vendorBytes / 2 / SAMPLE_RATE_HZ) * 1000),
      };
    }
    return out;
  }
}

interface RunState {
  apiKey: string;
  clipDir: string;
  responsesCreated: number;
  rawTypes: Map<string, number>;
  usage: Map<string, { inputTokens: number; outputTokens: number }>;
  ttsChars: number;
  openSessions: Set<OpenAIRealtimeSession>;
  startedAt: number;
  finished: boolean;
}

const silentLogger = pino({ level: "silent" });

function abortRun(run: RunState, reason: string): never {
  emitLine({
    abort: reason,
    responsesCreated: run.responsesCreated,
    elapsedMs: Math.round(performance.now() - run.startedAt),
  });
  for (const session of run.openSessions) {
    session.close();
  }
  process.exit(3);
}

class ProbeContext {
  readonly tape = new Tape();
  private model: string = MINI_MODEL;

  constructor(readonly run: RunState) {}

  useModel(model: string): void {
    this.model = model;
  }

  connectConfig(overrides: Partial<RealtimeVendorConnectConfig> = {}): RealtimeVendorConnectConfig {
    return {
      model: this.model,
      instructions: INSTRUCTIONS,
      tools: [ASK_AGENT_TOOL],
      voice: "marin",
      vad: { mode: "server_vad" },
      audioFormat: { encoding: "pcm16", sampleRateHz: SAMPLE_RATE_HZ },
      ...overrides,
    };
  }

  newSession(label: string, apiKey = this.run.apiKey): OpenAIRealtimeSession {
    const { run } = this;
    const session = new OpenAIRealtimeSession({ apiKey, logger: silentLogger });
    run.openSessions.add(session);

    const originalHandle = session["handleMessage"].bind(session);
    session["handleMessage"] = (raw: string): void => {
      this.recordRaw(label, raw);
      originalHandle(raw);
    };
    session.onEvent((event) => this.recordVendor(label, event));
    return session;
  }

  private recordRaw(label: string, raw: string): void {
    const { run, tape } = this;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      tape.push(label, "raw", "<non-json>", { length: raw.length });
      return;
    }
    const type = typeof parsed.type === "string" ? parsed.type : "<no type>";
    run.rawTypes.set(type, (run.rawTypes.get(type) ?? 0) + 1);
    if (type === "response.created") {
      run.responsesCreated += 1;
      if (run.responsesCreated > MAX_RESPONSES) {
        abortRun(run, "response.created cap exceeded");
      }
    }
    if (type === "response.output_audio.delta") {
      const delta = typeof parsed.delta === "string" ? parsed.delta : "";
      tape.pushAudio(
        label,
        "raw",
        String(parsed.item_id ?? "?"),
        Math.floor((delta.length * 3) / 4),
        String(parsed.response_id ?? ""),
      );
      return;
    }
    if (type === "response.done") {
      this.recordUsage(parsed);
    }
    const depth = type.startsWith("session.") ? 4 : 3;
    const { type: _omit, ...rest } = parsed;
    tape.push(label, "raw", type, flatten(rest, depth));
  }

  private recordUsage(parsed: Record<string, unknown>): void {
    const response = parsed.response as { usage?: Record<string, unknown> } | undefined;
    const usage = response?.usage;
    if (!usage) {
      return;
    }
    const current = this.run.usage.get(this.model) ?? { inputTokens: 0, outputTokens: 0 };
    current.inputTokens += Number(usage.input_tokens ?? 0);
    current.outputTokens += Number(usage.output_tokens ?? 0);
    this.run.usage.set(this.model, current);
  }

  private recordVendor(label: string, event: RealtimeVendorEvent): void {
    const { tape } = this;
    switch (event.type) {
      case "audio":
        tape.pushAudio(label, "vendor", event.itemId, event.pcm24k.length, event.responseId);
        return;
      case "toolCall":
        tape.push(label, "vendor", "toolCall", {
          callId: event.callId,
          name: event.name,
          args: event.args,
          rawArgs: event.rawArgs,
        });
        return;
      case "error":
        tape.push(label, "vendor", "error", {
          recoverable: event.recoverable,
          code: event.code,
          message: event.message,
          clientEventType: event.clientEventType,
        });
        return;
      case "closed":
        tape.push(label, "vendor", "closed", {
          code: event.code,
          reason: event.reason,
          byClient: event.byClient,
        });
        return;
      case "inputTranscript":
      case "outputTranscript":
        tape.push(label, "vendor", event.type, { itemId: event.itemId, text: event.text });
        return;
      case "responseDone":
        tape.push(label, "vendor", "responseDone", {
          responseId: event.responseId,
          status: event.status,
        });
        return;
      case "responseCreated":
        tape.push(label, "vendor", "responseCreated", { responseId: event.responseId });
        return;
      default:
        tape.push(label, "vendor", event.type, { itemId: event.itemId });
    }
  }

  /** Rejects as `RealtimeVendorError`; callers record the failure and move on (no retry). */
  async connect(
    session: OpenAIRealtimeSession,
    label: string,
    config: RealtimeVendorConnectConfig = this.connectConfig(),
  ): Promise<void> {
    this.tape.push(label, "client", "connect", { model: config.model, voice: config.voice });
    await session.connect(config);
    this.tape.push(label, "client", "connected");
  }

  async clip(name: ClipName): Promise<Buffer> {
    const file = path.join(this.run.clipDir, `${name}.pcm`);
    if (existsSync(file)) {
      return readFileSync(file);
    }
    const text = CLIPS[name];
    const response = await fetch(TTS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.run.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        voice: "alloy",
        input: text,
        response_format: "pcm",
      }),
    });
    if (!response.ok) {
      const body = redact((await response.text()).slice(0, 300));
      throw new Error(`TTS failed for clip "${name}": HTTP ${response.status} ${body}`);
    }
    const pcm = Buffer.from(await response.arrayBuffer());
    this.run.ttsChars += text.length;
    writeFileSync(file, pcm);
    return pcm;
  }

  /** Streams PCM16 in real-time 100 ms chunks followed by silence so server VAD ends the turn. */
  async stream(params: {
    session: OpenAIRealtimeSession;
    label: string;
    pcm: Buffer;
    rateHz?: number;
    transform?: (chunk: Buffer) => Buffer;
    trailingSilenceMs?: number;
  }): Promise<void> {
    const { session, label, pcm, transform } = params;
    const rateHz = params.rateHz ?? SAMPLE_RATE_HZ;
    const chunkBytes = ((rateHz * CHUNK_MS) / 1000) * 2;
    const silence = Buffer.alloc(
      Math.ceil((params.trailingSilenceMs ?? TRAILING_SILENCE_MS) / CHUNK_MS) * chunkBytes,
    );
    const total = Buffer.concat([pcm, silence]);
    const speechChunks = Math.ceil(pcm.length / chunkBytes);
    this.tape.push(label, "client", "audioIn.start", { rateHz, speechChunks });
    const startedAt = performance.now();
    const chunkCount = Math.ceil(total.length / chunkBytes);
    for (let index = 0; index < chunkCount; index += 1) {
      const chunk = total.subarray(index * chunkBytes, (index + 1) * chunkBytes);
      session.sendAudio(transform ? transform(chunk) : chunk);
      if (index + 1 === speechChunks) {
        this.tape.push(label, "client", "audioIn.speechEnd");
      }
      const wait = startedAt + (index + 1) * CHUNK_MS - performance.now();
      if (wait > 0) {
        await sleep(wait);
      }
    }
    this.tape.push(label, "client", "audioIn.end");
  }

  closeAll(): void {
    for (const session of this.run.openSessions) {
      session.close();
    }
    this.run.openSessions.clear();
  }
}

function row(entry: TapeEntry): Record<string, unknown> {
  return Object.assign({ t: entry.t }, entry.d);
}

function rowWithType(entry: TapeEntry): Record<string, unknown> {
  return Object.assign({ t: entry.t, type: entry.type }, entry.d);
}

function isV(type: string, label?: string): (entry: TapeEntry) => boolean {
  return (entry) =>
    entry.k === "vendor" && entry.type === type && (label === undefined || entry.s === label);
}

function isRaw(type: string, label?: string): (entry: TapeEntry) => boolean {
  return (entry) =>
    entry.k === "raw" && entry.type === type && (label === undefined || entry.s === label);
}

function firstOf(tape: Tape, type: string, from = 0): TapeEntry | undefined {
  return tape.find(isV(type), from);
}

function transcriptOf(entry: TapeEntry | undefined): string | null {
  const text = entry?.d?.text;
  return typeof text === "string" ? text : null;
}

function errorsFrom(tape: Tape, from = 0): Array<Record<string, unknown>> {
  return tape.filter(isV("error"), from).map((entry) => row(entry));
}

function rawErrorsFrom(tape: Tape, from = 0): Array<Record<string, unknown>> {
  return tape.filter(isRaw("error"), from).map((entry) => row(entry));
}

function describeConnectError(error: unknown): Record<string, unknown> {
  if (error instanceof RealtimeVendorError) {
    return {
      code: error.code,
      httpStatus: error.httpStatus,
      retryAfterMs: error.retryAfterMs,
      message: errorText(error),
    };
  }
  return { message: errorText(error) };
}

function withinMs(entry: TapeEntry | undefined, other: TapeEntry | undefined): number | null {
  return entry && other ? entry.t - other.t : null;
}

function before(a: TapeEntry | undefined, b: TapeEntry | undefined): boolean | null {
  if (!a || !b) {
    return null;
  }
  return a.t <= b.t;
}

function normalizeWords(text: string | null): string[] {
  return (text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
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

async function runVoiceTurn(
  ctx: ProbeContext,
  session: OpenAIRealtimeSession,
  label: string,
  clipName: ClipName,
): Promise<number> {
  const mark = ctx.tape.mark();
  await ctx.stream({ session, label, pcm: await ctx.clip(clipName) });
  return mark;
}

// --- Probes -------------------------------------------------------------------------------

async function probe1(ctx: ProbeContext): Promise<ProbeOutcome> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a");
  } catch (error) {
    return { status: "fail", observed: { connectError: describeConnectError(error) } };
  }
  await ctx.tape.quiet(600, 2000);
  const rawOrder = ctx.tape.filter((entry) => entry.k === "raw").map((entry) => entry.type);
  const created = rawOrder.indexOf("session.created");
  const updated = rawOrder.indexOf("session.updated");
  return {
    status: updated >= 0 ? "pass" : "fail",
    observed: {
      rawEventOrder: rawOrder,
      sessionCreatedBeforeUpdated: created >= 0 && updated >= 0 ? created < updated : null,
      errors: rawErrorsFrom(ctx.tape),
    },
  };
}

async function probe2(ctx: ProbeContext): Promise<ProbeOutcome> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a");
  } catch (error) {
    return { status: "fail", observed: { connectError: describeConnectError(error) } };
  }
  const mark = await runVoiceTurn(ctx, session, "a", "hello");
  await ctx.tape.waitFor(isV("responseDone"), 30_000, mark);
  await ctx.tape.quiet(500, 1500);
  const { tape } = ctx;
  const speechEndSent = tape.find((e) => e.type === "audioIn.speechEnd", mark);
  const speechStarted = firstOf(tape, "speechStarted", mark);
  const speechStopped = firstOf(tape, "speechStopped", mark);
  const inputTranscript = firstOf(tape, "inputTranscript", mark);
  const responseCreated = firstOf(tape, "responseCreated", mark);
  const firstAudio = tape.find(isV("audio.first"), mark);
  const outputTranscript = firstOf(tape, "outputTranscript", mark);
  const done = firstOf(tape, "responseDone", mark);
  const words = normalizeWords(transcriptOf(inputTranscript));
  return {
    status:
      words.includes("hear") && firstAudio && done?.d?.status === "completed" ? "pass" : "fail",
    observed: {
      speechStartedT: speechStarted?.t ?? null,
      speechStoppedT: speechStopped?.t ?? null,
      inputTranscriptT: inputTranscript?.t ?? null,
      inputTranscript: transcriptOf(inputTranscript),
      responseCreatedT: responseCreated?.t ?? null,
      firstAudioT: firstAudio?.t ?? null,
      outputTranscript: transcriptOf(outputTranscript),
      responseDoneStatus: done?.d?.status ?? null,
      inputTranscriptBeforeResponseCreated: before(inputTranscript, responseCreated),
      inputTranscriptBeforeFirstAudio: before(inputTranscript, firstAudio),
      msFromSpeechEndSentToFirstAudio: withinMs(firstAudio, speechEndSent),
      msFromSpeechStoppedToFirstAudio: withinMs(firstAudio, speechStopped),
      audio: tape.audioSummary(),
      errors: errorsFrom(tape),
    },
  };
}

interface ToolTurnResult {
  outcome: ProbeOutcome;
  session: OpenAIRealtimeSession | null;
}

async function toolTurn(ctx: ProbeContext, opts: { answer: boolean }): Promise<ToolTurnResult> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a");
  } catch (error) {
    return {
      session: null,
      outcome: { status: "fail", observed: { connectError: describeConnectError(error) } },
    };
  }
  const { tape } = ctx;
  const mark = await runVoiceTurn(ctx, session, "a", "runTests");
  const call = await tape.waitFor(isV("toolCall"), 30_000, mark);
  const firstDone = await tape.waitFor(isV("responseDone"), 5_000, mark);
  const preambleAudio = tape.find(isV("audio.first"), mark);
  const preambleTranscript = tape.find(isV("outputTranscript"), mark);
  const observed: Record<string, unknown> = {
    toolCall: call?.d ?? null,
    toolCallT: call?.t ?? null,
    responseDoneBeforeToolCall: before(firstDone, call),
    inputTranscript: transcriptOf(firstOf(tape, "inputTranscript", mark)),
    preambleSpoken: Boolean(preambleAudio),
    preambleTranscript: transcriptOf(preambleTranscript),
  };
  if (!call || call.d?.name !== "ask_agent" || typeof call.d?.callId !== "string") {
    observed.errors = errorsFrom(tape, mark);
    return { session, outcome: { status: "fail", observed } };
  }
  const args = call.d.args as Record<string, unknown> | null;
  observed.requestArg = typeof args?.request === "string" ? args.request : null;
  if (opts.answer) {
    const ackMark = tape.mark();
    tape.push("a", "client", "function_call_output");
    session.createItem({
      type: "function_call_output",
      callId: call.d.callId,
      output: JSON.stringify({ status: "started" }),
    });
    tape.push("a", "client", "createResponse");
    session.createResponse();
    await tape.waitFor(isV("responseDone"), 30_000, ackMark);
    await tape.quiet(500, 1500);
    const ackAudio = tape.find(isV("audio.first"), ackMark);
    observed.ack = {
      spoken: Boolean(ackAudio),
      transcript: transcriptOf(firstOf(tape, "outputTranscript", ackMark)),
      status: firstOf(tape, "responseDone", ackMark)?.d?.status ?? null,
      errors: errorsFrom(tape, ackMark),
    };
  }
  return { session, outcome: { status: "pass", observed } };
}

async function probe3And4(ctx: ProbeContext): Promise<{ p3: ProbeOutcome; p4: ProbeOutcome }> {
  const turn = await toolTurn(ctx, { answer: true });
  if (!turn.session || turn.outcome.status === "fail") {
    return {
      p3: turn.outcome,
      p4: { status: "fail", observed: { skipped: "step 3 did not produce a usable session" } },
    };
  }
  const { tape } = ctx;
  const session = turn.session;
  await tape.quiet(1000, 3000);

  const silentMark = tape.mark();
  tape.push("a", "client", "createItem(system: agent finished)");
  session.createItem({
    type: "message",
    role: "system",
    text: "Agent finished: all 42 tests passed.",
  });
  await sleep(3000);
  const autoResponse = tape.find(isV("responseCreated"), silentMark);
  const itemErrors = errorsFrom(tape, silentMark);
  const itemRaw = tape.filter(
    (e) => e.k === "raw" && e.type.startsWith("conversation.item"),
    silentMark,
  );

  const plainMark = tape.mark();
  tape.push("a", "client", "createResponse()");
  session.createResponse();
  await tape.waitFor(isV("responseDone"), 30_000, plainMark);
  await tape.quiet(500, 1500);
  const plainTranscript = transcriptOf(firstOf(tape, "outputTranscript", plainMark));

  const instrMark = tape.mark();
  tape.push("a", "client", "createItem(system: lint)");
  session.createItem({
    type: "message",
    role: "system",
    text: "Agent finished a second task: the linter reported no issues.",
  });
  tape.push("a", "client", "createResponse(instructions)");
  session.createResponse({ instructions: "Announce the result in one short sentence." });
  await tape.waitFor(isV("responseDone"), 30_000, instrMark);
  await tape.quiet(500, 1500);
  const instrTranscript = transcriptOf(firstOf(tape, "outputTranscript", instrMark));

  return {
    p3: turn.outcome,
    p4: {
      status: !autoResponse && plainTranscript ? "pass" : "fail",
      observed: {
        responseStartedByItself: Boolean(autoResponse),
        itemCreateErrors: itemErrors,
        itemCreateRawEvents: itemRaw.map((e) => rowWithType(e)),
        plainCreateResponse: {
          transcript: plainTranscript,
          status: firstOf(tape, "responseDone", plainMark)?.d?.status ?? null,
          errors: errorsFrom(tape, plainMark),
        },
        createResponseWithInstructions: {
          transcript: instrTranscript,
          status: firstOf(tape, "responseDone", instrMark)?.d?.status ?? null,
          errors: errorsFrom(tape, instrMark),
        },
      },
    },
  };
}

// Audio is generated roughly 9x faster than real time, so only a very long answer keeps a
// response active long enough to inject into or interrupt. No tools: the model must not delegate.
const LONG_ANSWER_REQUEST =
  "Give a very long, detailed spoken explanation, at least twenty sentences, of how unit tests differ from integration tests and end to end tests. Do not call any tools.";
const LONG_ANSWER_INSTRUCTIONS =
  "You are a talkative voice assistant. When a system message asks for a long explanation, speak at length.";

function longAnswerConfig(ctx: ProbeContext): RealtimeVendorConnectConfig {
  return ctx.connectConfig({ tools: [], instructions: LONG_ANSWER_INSTRUCTIONS });
}

async function startLongResponse(
  ctx: ProbeContext,
  session: OpenAIRealtimeSession,
): Promise<{ mark: number; firstAudio: TapeEntry | undefined }> {
  const mark = ctx.tape.mark();
  session.createItem({ type: "message", role: "system", text: LONG_ANSWER_REQUEST });
  ctx.tape.push("a", "client", "createResponse(long)");
  session.createResponse();
  const firstAudio = await ctx.tape.waitFor(isV("audio.first"), 20_000, mark);
  return { mark, firstAudio };
}

async function probe5(ctx: ProbeContext): Promise<ProbeOutcome> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a", longAnswerConfig(ctx));
  } catch (error) {
    return { status: "fail", observed: { connectError: describeConnectError(error) } };
  }
  const { tape } = ctx;
  const { mark, firstAudio } = await startLongResponse(ctx, session);
  if (!firstAudio) {
    return {
      status: "fail",
      observed: { reason: "no audio from the long response", errors: errorsFrom(tape, mark) },
    };
  }
  await sleep(800);
  const injectMark = tape.mark();
  tape.push("a", "client", "createItem(system) while active");
  session.createItem({ type: "message", role: "system", text: "Agent finished: build succeeded." });
  tape.push("a", "client", "createResponse() while active");
  session.createResponse();
  await tape.quiet(4000, 35_000);
  const created = tape.filter(isV("responseCreated"), mark);
  const done = tape.filter(isV("responseDone"), mark);
  return {
    status: "observed",
    observed: {
      responsesCreated: created.map((e) => row(e)),
      responsesDone: done.map((e) => row(e)),
      errorsAfterInjection: errorsFrom(tape, injectMark),
      rawErrorsAfterInjection: rawErrorsFrom(tape, injectMark),
      itemEventsAfterInjection: tape
        .filter((e) => e.k === "raw" && e.type.startsWith("conversation.item"), injectMark)
        .map((e) => rowWithType(e)),
      outputTranscripts: tape.filter(isV("outputTranscript"), mark).map((e) => row(e)),
      audio: tape.audioSummary(),
    },
  };
}

async function probe6(ctx: ProbeContext): Promise<ProbeOutcome> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a", longAnswerConfig(ctx));
  } catch (error) {
    return { status: "fail", observed: { connectError: describeConnectError(error) } };
  }
  const { tape } = ctx;
  const { mark, firstAudio } = await startLongResponse(ctx, session);
  if (!firstAudio) {
    return {
      status: "fail",
      observed: { reason: "no audio from the long response", errors: errorsFrom(tape, mark) },
    };
  }
  const itemId = String(firstAudio.d?.itemId ?? "");
  await sleep(500);
  const bargeMark = tape.mark();
  await ctx.stream({ session, label: "a", pcm: await ctx.clip("stop") });
  const firstDone = await tape.waitFor(isV("responseDone"), 10_000, mark);
  await tape.quiet(800, 3000);
  const autoTruncated = tape.filter(
    (e) => e.k === "raw" && e.type === "conversation.item.truncated",
    bargeMark,
  );
  const truncateMark = tape.mark();
  tape.push("a", "client", "truncate", { itemId, audioEndMs: 1000 });
  let truncateThrew: string | null = null;
  try {
    session.truncate(itemId, 1000);
  } catch (error) {
    truncateThrew = errorText(error);
  }
  await tape.quiet(1500, 4000);
  const truncateRaw = tape
    .filter((e) => e.k === "raw" && e.type === "conversation.item.truncated", truncateMark)
    .map((e) => row(e));
  const truncateErrors = rawErrorsFrom(tape, truncateMark);
  await tape.waitFor(
    (e) =>
      e.k === "vendor" && e.type === "responseDone" && e !== firstDone && e.t > (firstDone?.t ?? 0),
    20_000,
    mark,
  );
  return {
    status: "observed",
    observed: {
      speechStartedAfterBarge: Boolean(firstOf(tape, "speechStarted", bargeMark)),
      speechStartedT: firstOf(tape, "speechStarted", bargeMark)?.t ?? null,
      bargeStartedT: tape.find((e) => e.type === "audioIn.start", bargeMark)?.t ?? null,
      firstResponseDoneStatus: firstDone?.d?.status ?? null,
      firstResponseDoneT: firstDone?.t ?? null,
      vendorAutoTruncatedBeforeOurCall: autoTruncated.map((e) => row(e)),
      truncateCallThrew: truncateThrew,
      truncateAcceptedEvents: truncateRaw,
      truncateErrors,
      inputTranscript: transcriptOf(firstOf(tape, "inputTranscript", bargeMark)),
      responsesCreated: tape.filter(isV("responseCreated"), mark).length,
      responseStatuses: tape.filter(isV("responseDone"), mark).map((e) => e.d?.status),
      audio: tape.audioSummary(),
    },
  };
}

async function probe7(ctx: ProbeContext): Promise<ProbeOutcome> {
  const clip24 = await ctx.clip("hello");
  const clip16 = decimate24kTo16k(clip24);
  const results: Record<string, unknown> = {};
  let correct = false;

  const rawSession = ctx.newSession("raw16");
  try {
    await ctx.connect(rawSession, "raw16");
    const mark = ctx.tape.mark();
    await ctx.stream({ session: rawSession, label: "raw16", pcm: clip16, rateHz: 16000 });
    await ctx.tape.waitFor(isV("inputTranscript"), 12_000, mark);
    await ctx.tape.quiet(1500, 4000);
    results.unresampled16k = {
      inputTranscript: transcriptOf(firstOf(ctx.tape, "inputTranscript", mark)),
      speechStarted: Boolean(firstOf(ctx.tape, "speechStarted", mark)),
      responsesCreated: ctx.tape.filter(isV("responseCreated"), mark).length,
      errors: errorsFrom(ctx.tape, mark),
    };
  } catch (error) {
    results.unresampled16k = { connectError: describeConnectError(error) };
  }
  rawSession.close();
  await sleep(300);

  const upSession = ctx.newSession("up16");
  try {
    await ctx.connect(upSession, "up16");
    const mark = ctx.tape.mark();
    const upsampler = new Pcm16Upsampler16To24();
    await ctx.stream({
      session: upSession,
      label: "up16",
      pcm: clip16,
      rateHz: 16000,
      transform: (chunk) => upsampler.push(chunk),
    });
    await ctx.tape.waitFor(isV("inputTranscript"), 12_000, mark);
    await ctx.tape.quiet(1500, 4000);
    const text = transcriptOf(firstOf(ctx.tape, "inputTranscript", mark));
    correct = normalizeWords(text).includes("hear");
    results.upsampled16kTo24k = {
      inputTranscript: text,
      transcriptLooksCorrect: correct,
      responsesCreated: ctx.tape.filter(isV("responseCreated"), mark).length,
      errors: errorsFrom(ctx.tape, mark),
    };
  } catch (error) {
    results.upsampled16kTo24k = { connectError: describeConnectError(error) };
  }
  return { status: correct ? "pass" : "fail", observed: results };
}

async function probe8(ctx: ProbeContext): Promise<ProbeOutcome> {
  const results: Record<string, unknown> = {};
  const { tape } = ctx;

  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a");
    const mark = tape.mark();
    const unknownEventId = session["send"]("probe.not_a_real_event", {});
    await tape.quiet(1200, 4000);
    results.unknownClientEvent = {
      sentEventId: unknownEventId,
      rawErrors: rawErrorsFrom(tape, mark),
      normalized: errorsFrom(tape, mark),
    };

    const truncMark = tape.mark();
    const truncEventId = session["send"]("conversation.item.truncate", {
      item_id: "item_does_not_exist",
      content_index: 0,
      audio_end_ms: 100,
    });
    await tape.quiet(1200, 4000);
    results.truncateUnknownItem = {
      sentEventId: truncEventId,
      rawErrors: rawErrorsFrom(tape, truncMark),
      normalized: errorsFrom(tape, truncMark),
    };

    const badItemMark = tape.mark();
    const badItemEventId = session["send"]("conversation.item.create", {
      item: { type: "message", role: "not_a_role", content: [{ type: "input_text", text: "x" }] },
    });
    await tape.quiet(1200, 4000);
    results.invalidItemShape = {
      sentEventId: badItemEventId,
      rawErrors: rawErrorsFrom(tape, badItemMark),
      normalized: errorsFrom(tape, badItemMark),
    };
  } catch (error) {
    results.invalidEvents = { connectError: describeConnectError(error) };
  }
  session.close();
  await sleep(300);

  const badKey = ctx.newSession("badkey", "sk-invalid");
  try {
    await ctx.connect(badKey, "badkey");
    results.invalidApiKey = { unexpected: "connect succeeded" };
  } catch (error) {
    results.invalidApiKey = {
      ...describeConnectError(error),
      rawEvents: tape.filter((e) => e.s === "badkey" && e.k === "raw").map((e) => e.type),
    };
  }

  const badVoice = ctx.newSession("badvoice");
  const voiceMark = tape.mark();
  try {
    await ctx.connect(badVoice, "badvoice", ctx.connectConfig({ voice: "not-a-real-voice" }));
    results.unsupportedVoice = { unexpected: "connect succeeded" };
  } catch (error) {
    results.unsupportedVoice = {
      ...describeConnectError(error),
      rawErrors: rawErrorsFrom(tape, voiceMark),
    };
  }
  return { status: "observed", observed: results };
}

async function probe9(ctx: ProbeContext): Promise<ProbeOutcome> {
  const turn = await toolTurn(ctx, { answer: false });
  if (!turn.session || turn.outcome.status === "fail") {
    return turn.outcome;
  }
  const { tape } = ctx;
  await tape.quiet(500, 1500);
  const mark = tape.mark();
  await ctx.stream({ session: turn.session, label: "a", pcm: await ctx.clip("twoPlusTwo") });
  await tape.waitFor(isV("responseDone"), 20_000, mark);
  await tape.quiet(2500, 8000);
  return {
    status: "observed",
    observed: {
      firstTurn: turn.outcome.observed,
      secondUtterance: {
        inputTranscript: transcriptOf(firstOf(tape, "inputTranscript", mark)),
        responseCreated: Boolean(firstOf(tape, "responseCreated", mark)),
        responseStatuses: tape.filter(isV("responseDone"), mark).map((e) => e.d?.status),
        outputTranscript: transcriptOf(firstOf(tape, "outputTranscript", mark)),
        toolCallsAgain: tape.filter(isV("toolCall"), mark).map((e) => e.d),
        errors: errorsFrom(tape, mark),
        rawErrors: rawErrorsFrom(tape, mark),
      },
    },
  };
}

async function probe10(ctx: ProbeContext): Promise<ProbeOutcome> {
  const session = ctx.newSession("a");
  try {
    await ctx.connect(session, "a");
  } catch (error) {
    return { status: "fail", observed: { connectError: describeConnectError(error) } };
  }
  const { tape } = ctx;
  const mark = tape.mark();
  await sleep(20_000);
  const events = tape.filter((e) => e.k !== "client", mark);
  const responses = events.filter((e) => e.type === "response.created").length;
  const errors = events.filter((e) => e.type === "error" || e.type === "closed").length;
  return {
    status: responses === 0 && errors === 0 ? "pass" : "fail",
    observed: {
      idleMs: 20_000,
      eventsDuringIdle: events.map((e) => rowWithType(e)),
    },
  };
}

async function probe11(ctx: ProbeContext): Promise<ProbeOutcome> {
  ctx.useModel(FULL_MODEL);
  const turn = await toolTurn(ctx, { answer: false });
  return { status: turn.outcome.status, observed: { model: FULL_MODEL, ...turn.outcome.observed } };
}

// --- Runner -------------------------------------------------------------------------------

function loadApiKey(configPath: string): string {
  let persisted: PersistedConfig = {} as PersistedConfig;
  if (existsSync(configPath)) {
    persisted = JSON.parse(readFileSync(configPath, "utf8")) as PersistedConfig;
  }
  const resolved = resolveRealtimeVoiceConfig({
    env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY },
    persisted,
  });
  if (!resolved.apiKey) {
    throw new Error("No OpenAI API key found in the config or OPENAI_API_KEY.");
  }
  return resolved.apiKey;
}

interface ProbeDefinition {
  steps: number[];
  name: string;
  run: (ctx: ProbeContext) => Promise<Array<{ step: number; name: string; outcome: ProbeOutcome }>>;
}

function single(step: number, name: string, fn: (ctx: ProbeContext) => Promise<ProbeOutcome>) {
  return {
    steps: [step],
    name,
    run: async (ctx: ProbeContext) => [{ step, name, outcome: await fn(ctx) }],
  } satisfies ProbeDefinition;
}

const PROBES: ProbeDefinition[] = [
  single(1, "connect + session.update", probe1),
  single(2, "24 kHz speech in, audio out", probe2),
  {
    steps: [3, 4],
    name: "tool round trip, then late system-message result",
    run: async (ctx) => {
      const { p3, p4 } = await probe3And4(ctx);
      return [
        { step: 3, name: "tool call round trip", outcome: p3 },
        { step: 4, name: "late result as system message", outcome: p4 },
      ];
    },
  },
  single(5, "injection while a response is active", probe5),
  single(6, "barge-in + truncate", probe6),
  single(7, "input rate: 16 kHz raw vs resampled", probe7),
  single(8, "error shapes, invalid key, unsupported voice", probe8),
  single(9, "pending function call while user keeps talking", probe9),
  single(10, "idle behavior", probe10),
  single(11, "gpt-realtime-2.1 connect + tool call", probe11),
];

function parseProbeList(value: string): number[] {
  if (value === "all") {
    return Array.from({ length: 11 }, (_unused, index) => index + 1);
  }
  return value.split(",").map((part) => {
    const step = Number(part);
    if (!Number.isInteger(step) || step < 1 || step > 11) {
      throw new Error(`Unknown probe "${part}"`);
    }
    return step;
  });
}

function parseArgs(argv: string[]): { probes: Set<number>; configPath: string } {
  const probes = new Set<number>();
  let configPath = path.join(homedir(), ".paseo-realtime-voice", "config.json");
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--probes") {
      const value = argv[index + 1] ?? "";
      index += 1;
      for (const step of parseProbeList(value)) {
        probes.add(step);
      }
    } else if (argv[index] === "--config") {
      configPath = argv[index + 1] ?? configPath;
      index += 1;
    }
  }
  if (probes.size === 0) {
    throw new Error("Pass --probes 1,2,3 (or all). Each run spends money; caps are per run.");
  }
  return { probes, configPath };
}

async function main(): Promise<void> {
  const { probes, configPath } = parseArgs(process.argv.slice(2));
  const apiKey = loadApiKey(configPath);
  apiKeyForRedaction = apiKey;
  const clipDir = fileURLToPath(new URL("../../../.dev/realtime-smoke-clips", import.meta.url));
  mkdirSync(clipDir, { recursive: true });
  const run: RunState = {
    apiKey,
    clipDir,
    responsesCreated: 0,
    rawTypes: new Map(),
    usage: new Map(),
    ttsChars: 0,
    openSessions: new Set(),
    startedAt: performance.now(),
    finished: false,
  };
  const deadline = setTimeout(() => abortRun(run, "wall-clock cap reached"), WALL_CLOCK_CAP_MS);
  let failures = 0;

  for (const definition of PROBES) {
    if (!definition.steps.some((step) => probes.has(step))) {
      continue;
    }
    const ctx = new ProbeContext(run);
    let results: Awaited<ReturnType<ProbeDefinition["run"]>>;
    try {
      results = await definition.run(ctx);
    } catch (error) {
      results = definition.steps.map((step) => ({
        step,
        name: definition.name,
        outcome: { status: "fail" as const, observed: { threw: errorText(error) } },
      }));
    }
    ctx.closeAll();
    for (const { step, name, outcome } of results) {
      if (outcome.status === "fail") failures += 1;
      emitLine({
        step,
        name,
        status: outcome.status,
        observed: outcome.observed,
        events: step === results[0].step ? ctx.tape.compact() : "see previous step",
      });
    }
    await sleep(300);
  }

  clearTimeout(deadline);
  run.finished = true;
  let usd = 0;
  const usage: Record<string, unknown> = {};
  for (const [model, tokens] of run.usage) {
    const price = PRICE_PER_MILLION[model];
    const cost = price
      ? (tokens.inputTokens * price.input + tokens.outputTokens * price.output) / 1_000_000
      : 0;
    usd += cost;
    usage[model] = { ...tokens, estimatedUsdUpperBound: Number(cost.toFixed(4)) };
  }
  usd += (run.ttsChars * TTS_USD_PER_MILLION_CHARS) / 1_000_000;
  emitLine({
    summary: {
      probesRequested: [...probes].sort((a, b) => a - b),
      failures,
      responsesCreated: run.responsesCreated,
      elapsedMs: Math.round(performance.now() - run.startedAt),
      rawEventTypesSeen: Object.fromEntries([...run.rawTypes].sort()),
      rawEventTypesNotMapped: [...run.rawTypes.keys()]
        .filter((t) => !MAPPED_RAW_EVENTS.has(t))
        .sort(),
      usage,
      ttsChars: run.ttsChars,
      estimatedTotalUsdUpperBound: Number(usd.toFixed(4)),
    },
  });
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((error) => {
  emitLine({ fatal: errorText(error) });
  process.exit(2);
});
