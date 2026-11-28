// Paid probe for the GPT-Live vendor session. It SPENDS REAL MONEY (about $0.05 per session minute plus TTS).
// Run: npx tsx packages/server/scripts/live-smoke.ts --probes P1,P2,P3|all [--config <config.json>]
// Caps per run: 4 min wall clock, 3 started sessions, 6 rejected attempts, one attempt per probe, no retries.
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import type { PersistedConfig } from "../src/server/persisted-config.js";
import { buildLiveInstructions } from "../src/server/session/voice/realtime/live-instructions.js";
import { LocalSpeechDetector } from "../src/server/session/voice/realtime/local-speech-detector.js";
import { resolveRealtimeVoiceConfig } from "../src/server/session/voice/realtime/realtime-config.js";
import {
  LiveVendorError,
  type LiveVendorConnectConfig,
  type LiveVendorEvent,
} from "../src/server/session/voice/realtime/vendor/live-vendor.js";
import {
  OpenAILiveSession,
  type LiveWireObservation,
} from "../src/server/session/voice/realtime/vendor/openai-live.js";

const MODEL = "gpt-live-1.1";
const OLDER_MODEL = "gpt-live-1";
const WALL_CLOCK_CAP_MS = 4 * 60 * 1000;
const MAX_STARTED_SESSIONS = 3;
const MAX_REJECTED_ATTEMPTS = 6;
const CHUNK_MS = 100;
const SAMPLE_RATE_HZ = 24000;
const TTS_URL = "https://api.openai.com/v1/audio/speech";
const TTS_USD_PER_MILLION_CHARS = 15;
const LIVE_USD_PER_SECOND = 0.05 / 60;
const AUDIO_DELTA = "session.output_audio.delta";
const USER_DELTA = "session.input_transcript.delta";
const ASSISTANT_DELTA = "session.output_transcript.delta";
const DELEGATION_CREATED = "session.delegation.created";
// Output frames below this RMS count as silence. Provisional: recalibrate from the logged rms values.
const LOUD_RMS = 120;
const MERGED_TYPES: ReadonlySet<string> = new Set([AUDIO_DELTA, USER_DELTA, ASSISTANT_DELTA]);

const CLIPS = {
  hello: "Hello, can you hear me?",
  runTests: "Please ask the agent to run the tests.",
  whatIsAgentDoing: "What is the agent doing right now?",
  howAreYou: "How are you doing today?",
  story: "Tell me a long story about a lighthouse keeper, in at least ten sentences.",
  stopWait: "Stop, wait.",
  mmhm: "Mm-hmm.",
  deleteBuild: "Ask the agent to delete the build folder.",
  yes: "Yes, go ahead.",
  no: "No, don't.",
  runTestsShort: "Run the tests.",
  runTestsPlease: "Please run the tests.",
  fixAuth: "Fix the failing test in the auth module.",
  whatFiles: "What files did you change?",
  readme: "Add a short install section to the README.",
  commit: "Commit that with a good message.",
  buildSlow: "Can you check why the build is slow?",
  howAreYouDoing: "Hey, how are you doing?",
  thanks: "Thanks, that's all.",
  noDont: "No, don't do that.",
  waitShort: "Wait.",
  neverMind: "Actually, never mind.",
  stopTalking: "Stop talking.",
  yeah: "Yeah.",
  uhHuh: "Uh-huh.",
  alsoLinter: "Also run the linter.",
} as const;
type ClipName = keyof typeof CLIPS;

const INSTRUCTIONS = [
  "You are the voice of the user's coding agent: a thin spoken front end. The user talks to you; the coding agent works on their code and project.",
  "Speak warmly, briefly and plainly. One or two short sentences per reply.",
  "",
  'Backchannel policy: Use few backchannels. Keep listening while the user talks. A brief "mm-hm" from the user means keep going, not a new turn.',
  "",
  "Interruption policy: Stop speaking right away when the user interrupts, even mid-sentence. Listen, then respond to what they said. Stopping speech does not cancel the agent's work.",
  "",
  "Delegation policy:",
  "Backend tools:",
  "- Coding agent: reads and edits the user's code and project, runs commands and tests, and reports back. It also receives the user's answers to its questions.",
  "",
  "Delegate to the backend when:",
  "- The user asks anything about their code or project.",
  "- The user gives a new instruction or a correction to work already requested.",
  '- The user answers a question you asked on the agent\'s behalf, including approvals such as "yes", "go ahead" or "no, don\'t".',
  "",
  "Do not delegate when:",
  "- The user greets you or makes small talk.",
  "- You need a brief clarification.",
  "- The user asks about progress: answer from the notes and results you were given.",
  "",
  "Delegate to the backend before giving an answer that depends on backend work. Never state facts about the repository from memory.",
  "When the agent reports back, say it in your own words, briefly.",
  "Updates arrive as notes and results: notes are silent context, results are for you to say.",
].join("\n");

type StepStatus = "pass" | "fail" | "observed";

interface StepResult {
  id: string;
  name: string;
  status: StepStatus;
  observed: Record<string, unknown>;
}

interface TapeEntry {
  t: number;
  a: number | null;
  k: "in" | "out" | "vendor" | "probe";
  type: string;
  d?: Record<string, unknown>;
}

interface Timed {
  t: number;
  a: number | null;
}

interface TranscriptDelta extends Timed {
  text: string;
  startMs: number;
  endMs: number;
}

interface AudioDelta {
  t: number;
  bytes: number;
  /** Root mean square of the 16-bit samples; the output stream is continuous, silence included. */
  rms: number;
}

interface DelegationRecord extends Timed {
  id: string;
  offsetMs: number;
}

interface ClipMark {
  name: string;
  startT: number;
  startA: number | null;
  /** Offset of the first loud sample inside the clip. */
  onsetMs: number;
  endT: number | null;
}

interface DetectorEvent {
  type: "start" | "stop";
  t: number;
  /** Detector stream position in milliseconds (the mic timeline). */
  posMs: number;
}

type ConnectOutcome =
  | { ok: true }
  | { ok: false; code: string; message: string; httpStatus: number | null };

const silentLogger = pino({ level: "silent" });

// --- Output ----------------------------------------------------------------------------------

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
      if (key === "instructions" || key === "audio") {
        out[childPath] = `<${typeof child === "string" ? child.length : "?"} chars>`;
      } else if (typeof child === "object" && child !== null) {
        if (depth > 0) {
          Object.assign(out, flatten(child, depth - 1, childPath));
        } else {
          out[childPath] = Array.isArray(child) ? `array(${child.length})` : "{...}";
        }
      } else if (typeof child === "string" && child.length > 200) {
        out[childPath] = `${child.slice(0, 200)}...<${child.length} chars>`;
      } else {
        out[childPath] = child;
      }
    }
    return out;
  }
  out[prefix || "$"] = value;
  return out;
}

// --- Run state -------------------------------------------------------------------------------

interface RunState {
  apiKey: string;
  clipDir: string;
  startedAt: number;
  startedSessions: number;
  rejectedAttempts: number;
  rawTypes: Map<string, number>;
  rmsBuckets: Map<string, number>;
  ttsChars: number;
  usageSeconds: number;
  unconfirmedSessions: number;
  openProbes: Set<LiveProbe>;
}

function abortRun(run: RunState, reason: string, exitCode: number): never {
  emitLine({
    abort: reason,
    startedSessions: run.startedSessions,
    elapsedMs: Math.round(performance.now() - run.startedAt),
  });
  for (const probe of run.openProbes) {
    probe.terminate();
  }
  process.exit(exitCode);
}

function rmsOf(pcm: Buffer): number {
  const count = pcm.length >> 1;
  if (count === 0) {
    return 0;
  }
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const sample = pcm.readInt16LE(index * 2);
    sum += sample * sample;
  }
  return Math.round(Math.sqrt(sum / count));
}

function clipOnsetMs(pcm24: Buffer): number {
  const window = 480;
  for (let start = 0; start + window <= pcm24.length >> 1; start += window) {
    if (rmsOf(pcm24.subarray(start * 2, (start + window) * 2)) > 300) {
      return Math.round((start / SAMPLE_RATE_HZ) * 1000);
    }
  }
  return 0;
}

/** Cough-like broadband noise burst: seeded, Hann envelope, 24 kHz PCM16. */
function makeNoiseBurst(ms: number): Buffer {
  const samples = Math.round((ms / 1000) * SAMPLE_RATE_HZ);
  const out = Buffer.alloc(samples * 2);
  let seed = 12345;
  for (let index = 0; index < samples; index += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = (seed / 0xffffffff) * 2 - 1;
    const envelope = Math.sin((Math.PI * index) / samples) ** 2;
    out.writeInt16LE(Math.round(noise * envelope * 12000), index * 2);
  }
  return out;
}

function rmsBucket(rms: number): string {
  for (const edge of [1, 10, 30, 60, 120, 200, 300, 500, 1000, 2000, 3000, 6000]) {
    if (rms < edge) {
      return `<${edge}`;
    }
  }
  return ">=6000";
}

/** Inbound events that mean the model or the user is doing something (not silence frames or usage ticks). */
function isActivity(entry: TapeEntry): boolean {
  if (entry.k !== "in" || entry.type === "session.usage.updated") {
    return false;
  }
  return entry.type !== AUDIO_DELTA || Number(entry.d?.rms ?? 0) >= LOUD_RMS;
}

function isLoud(delta: AudioDelta): boolean {
  return delta.rms >= LOUD_RMS;
}

function describeIdShape(id: string): string {
  return id.replace(/[0-9]/g, "9").replace(/[a-z]/g, "a").replace(/[A-Z]/g, "A");
}

// --- TTS clips ---------------------------------------------------------------------------------

async function loadClip(run: RunState, name: ClipName): Promise<Buffer> {
  const file = path.join(run.clipDir, `${name}.pcm`);
  if (existsSync(file)) {
    return readFileSync(file);
  }
  const text = CLIPS[name];
  const response = await fetch(TTS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${run.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "tts-1", voice: "alloy", input: text, response_format: "pcm" }),
  });
  if (!response.ok) {
    const body = redact((await response.text()).slice(0, 300));
    throw new Error(`TTS failed for clip "${name}": HTTP ${response.status} ${body}`);
  }
  const pcm = Buffer.from(await response.arrayBuffer());
  run.ttsChars += text.length;
  writeFileSync(file, pcm);
  return pcm;
}

/** 24 kHz to 16 kHz by linear interpolation (ratio 3:2). */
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

// --- Tape --------------------------------------------------------------------------------------

class Tape {
  readonly entries: TapeEntry[] = [];
  private readonly watchers = new Set<() => void>();

  push(entry: TapeEntry): void {
    this.entries.push(entry);
    for (const watcher of Array.from(this.watchers)) {
      watcher();
    }
  }

  mark(): number {
    return this.entries.length;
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
      let settled = false;
      const finish = (entry: TapeEntry | undefined): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.watchers.delete(watcher);
        // eslint-disable-next-line promise/no-multiple-resolved -- guarded by `settled`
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

  /** Resolves once no entry matching `match` arrived for `quietMs` (or after `maxMs`). */
  async quiet(match: (entry: TapeEntry) => boolean, quietMs: number, maxMs: number): Promise<void> {
    const deadline = performance.now() + maxMs;
    const count = (): number => this.entries.filter(match).length;
    let last = count();
    let lastChange = performance.now();
    while (performance.now() < deadline) {
      await sleep(50);
      const current = count();
      if (current !== last) {
        last = current;
        lastChange = performance.now();
      } else if (performance.now() - lastChange >= quietMs) {
        return;
      }
    }
  }

  compact(): unknown[] {
    const out: Array<Record<string, unknown>> = [];
    let run: { type: string; entries: TapeEntry[] } | null = null;
    const flushRun = (): void => {
      if (!run) {
        return;
      }
      const { type, entries } = run;
      const first = entries[0];
      const last = entries[entries.length - 1];
      const texts = entries
        .map((entry) => entry.d?.delta)
        .filter((text): text is string => typeof text === "string");
      const bytes = entries.reduce((sum, entry) => sum + Number(entry.d?.bytes ?? 0), 0);
      const maxRms = Math.max(...entries.map((entry) => Number(entry.d?.rms ?? 0)));
      out.push({
        t: first.t,
        ...(first.a === null ? {} : { a: first.a }),
        k: first.k,
        type,
        n: entries.length,
        ...(entries.length > 1 ? { tLast: last.t } : {}),
        ...(texts.length > 0 ? { text: texts.join("").slice(0, 400) } : {}),
        ...(bytes > 0 ? { bytes, maxRms } : {}),
      });
      run = null;
    };
    for (const entry of this.entries) {
      if (MERGED_TYPES.has(entry.type) && entry.k === "in") {
        if (run && run.type === entry.type) {
          run.entries.push(entry);
        } else {
          flushRun();
          run = { type: entry.type, entries: [entry] };
        }
        continue;
      }
      flushRun();
      out.push({
        t: entry.t,
        ...(entry.a === null ? {} : { a: entry.a }),
        k: entry.k,
        type: entry.type,
        ...(entry.d ? { d: entry.d } : {}),
      });
    }
    flushRun();
    return out;
  }
}

// --- Mic ---------------------------------------------------------------------------------------

interface MicItem {
  name: string;
  pcm: Buffer;
  offset: number;
  started: boolean;
  resolve: () => void;
}

/** Continuous real-time microphone: 100 ms chunks, silence between clips (the vendor is full duplex). */
class Mic {
  private readonly queue: MicItem[] = [];
  private startPerf = 0;
  private tickIndex = 0;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly probe: LiveProbe,
    private readonly rateHz: number,
  ) {}

  get chunkBytes(): number {
    return ((this.rateHz * CHUNK_MS) / 1000) * 2;
  }

  get startedPerf(): number | null {
    return this.running ? this.startPerf : null;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.startPerf = performance.now();
    this.tickIndex = 0;
    this.probe.pushProbe("mic.start", { rateHz: this.rateHz });
    this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Resolves when the last chunk of the clip was sent. Clip audio is 24 kHz PCM. */
  play(name: string, pcm24: Buffer): Promise<void> {
    this.probe.registerClipOnset(name, clipOnsetMs(pcm24));
    const pcm = this.rateHz === 16000 ? downsample24to16(pcm24) : pcm24;
    return new Promise((resolve) => {
      this.queue.push({ name, pcm, offset: 0, started: false, resolve });
    });
  }

  private tick(): void {
    if (!this.running) {
      return;
    }
    const item = this.queue[0];
    let chunk: Buffer;
    if (item) {
      if (!item.started) {
        item.started = true;
        this.probe.markClipStart(item.name);
      }
      chunk = item.pcm.subarray(item.offset, item.offset + this.chunkBytes);
      if (chunk.length < this.chunkBytes) {
        chunk = Buffer.concat([chunk, Buffer.alloc(this.chunkBytes - chunk.length)]);
      }
      item.offset += this.chunkBytes;
    } else {
      chunk = Buffer.alloc(this.chunkBytes);
    }
    this.probe.sendMicChunk(chunk);
    if (item && item.offset >= item.pcm.length) {
      this.queue.shift();
      this.probe.markClipEnd(item.name);
      item.resolve();
    }
    this.tickIndex += 1;
    const wait = this.startPerf + this.tickIndex * CHUNK_MS - performance.now();
    this.timer = setTimeout(() => this.tick(), Math.max(0, wait));
  }
}

// --- Live probe session ----------------------------------------------------------------------

interface LiveProbeOptions {
  label: string;
  model?: string;
  apiKey?: string;
  rateHz?: number;
  instructions?: string;
  initialInput?: LiveVendorConnectConfig["initialInput"];
  acknowledgementDelayMs?: number;
  voice?: string;
  startTransform?: (session: Record<string, unknown>) => Record<string, unknown>;
  /** The probe expects the vendor to reject this attempt, so it is not an auth/quota alarm. */
  expectRejection?: boolean;
  /** Run the real LocalSpeechDetector on the (16 kHz) mic stream and log its events. */
  detector?: boolean;
}

class LiveProbe {
  readonly tape = new Tape();
  readonly session: OpenAILiveSession;
  readonly mic: Mic;
  readonly audioDeltas: AudioDelta[] = [];
  readonly userDeltas: TranscriptDelta[] = [];
  readonly assistantDeltas: TranscriptDelta[] = [];
  readonly delegations: DelegationRecord[] = [];
  readonly clips: ClipMark[] = [];
  readonly detectorEvents: DetectorEvent[] = [];
  readonly clipOnsets = new Map<string, number>();
  private readonly detector: LocalSpeechDetector | null;
  readonly vendorEvents: Array<{ t: number; event: LiveVendorEvent }> = [];
  private connectPerf = performance.now();
  private started = false;
  private sentAudioBytes = 0;
  private closeSeconds: number | null | undefined;

  constructor(
    readonly run: RunState,
    readonly options: LiveProbeOptions,
  ) {
    this.session = new OpenAILiveSession({
      apiKey: options.apiKey ?? run.apiKey,
      logger: silentLogger,
      wireObserver: (observation) => this.observe(observation),
      ...(options.startTransform ? { startSessionTransform: options.startTransform } : {}),
    });
    this.mic = new Mic(this, options.rateHz ?? SAMPLE_RATE_HZ);
    this.detector = options.detector
      ? new LocalSpeechDetector({
          onSpeechStarted: () => this.onDetector("start"),
          onSpeechStopped: () => this.onDetector("stop"),
        })
      : null;
    this.session.onEvent((event) => this.onVendorEvent(event));
  }

  now(): number {
    return Math.round(performance.now() - this.connectPerf);
  }

  micNow(): number | null {
    const start = this.mic.startedPerf;
    return start === null ? null : Math.round(performance.now() - start);
  }

  pushProbe(type: string, d?: Record<string, unknown>): void {
    this.tape.push({ t: this.now(), a: this.micNow(), k: "probe", type, ...(d ? { d } : {}) });
  }

  private onDetector(type: "start" | "stop"): void {
    const posMs = this.detector?.positionMs ?? 0;
    this.detectorEvents.push({ type, t: this.now(), posMs });
    this.pushProbe(`detector.${type}`, { posMs });
  }

  markClipStart(name: string): void {
    this.clips.push({
      name,
      startT: this.now(),
      startA: this.micNow(),
      onsetMs: this.clipOnsets.get(name) ?? 0,
      endT: null,
    });
    this.pushProbe("mic.clip.start", { name });
  }

  markClipEnd(name: string): void {
    const mark = this.clips.toReversed().find((clip) => clip.name === name && clip.endT === null);
    if (mark) {
      mark.endT = this.now();
    }
    this.pushProbe("mic.clip.end", { name });
  }

  clipMark(name: string, occurrence = 0): ClipMark | undefined {
    return this.clips.filter((clip) => clip.name === name)[occurrence];
  }

  lastClipMark(name: string): ClipMark | undefined {
    return this.clips.toReversed().find((clip) => clip.name === name);
  }

  registerClipOnset(name: string, onsetMs: number): void {
    this.clipOnsets.set(name, onsetMs);
  }

  sendMicChunk(chunk: Buffer): void {
    this.sentAudioBytes += chunk.length;
    this.session.sendAudio(chunk);
    this.detector?.push(downsample24to16(chunk));
  }

  private observe(observation: LiveWireObservation): void {
    const { direction, type, payload } = observation;
    const t = this.now();
    const a = this.micNow();
    if (direction === "out") {
      if (type === "session.input_audio.append") {
        return;
      }
      const { type: _omit, ...rest } = payload;
      this.tape.push({ t, a, k: "out", type, d: flatten(rest, 3) });
      return;
    }
    this.run.rawTypes.set(type, (this.run.rawTypes.get(type) ?? 0) + 1);
    if (type === AUDIO_DELTA) {
      const delta = typeof payload.delta === "string" ? payload.delta : "";
      const samples = Buffer.from(delta, "base64");
      const bytes = samples.length;
      const rms = rmsOf(samples);
      this.run.rmsBuckets.set(rmsBucket(rms), (this.run.rmsBuckets.get(rmsBucket(rms)) ?? 0) + 1);
      this.audioDeltas.push({ t, bytes, rms });
      this.tape.push({ t, a, k: "in", type, d: { bytes, rms } });
      return;
    }
    const { type: _omit, ...rest } = payload;
    this.tape.push({ t, a, k: "in", type, d: flatten(rest, type === "session.started" ? 4 : 3) });
  }

  private onVendorEvent(event: LiveVendorEvent): void {
    const t = this.now();
    const a = this.micNow();
    this.vendorEvents.push({ t, event });
    switch (event.type) {
      case "userTranscript":
        this.userDeltas.push({
          t,
          a,
          text: event.delta,
          startMs: event.startMs,
          endMs: event.endMs,
        });
        return;
      case "assistantTranscript":
        this.assistantDeltas.push({
          t,
          a,
          text: event.delta,
          startMs: event.startMs,
          endMs: event.endMs,
        });
        return;
      case "delegationRequested":
        this.delegations.push({ t, a, id: event.id, offsetMs: event.offsetMs });
        return;
      case "started":
        this.tape.push({
          t,
          a,
          k: "vendor",
          type: "started",
          d: {
            sessionIdShape: describeIdShape(event.sessionId),
            expiresAt: event.expiresAt,
            expiresInSec:
              event.expiresAt === null ? null : Math.round((event.expiresAt - Date.now()) / 1000),
          },
        });
        return;
      case "error":
        this.tape.push({
          t,
          a,
          k: "vendor",
          type: "error",
          d: {
            recoverable: event.recoverable,
            code: event.code,
            message: event.message,
            clientEventType: event.clientEventType,
          },
        });
        return;
      case "closed":
        this.tape.push({
          t,
          a,
          k: "vendor",
          type: "closed",
          d: { reason: event.reason, usageSeconds: event.usageSeconds, byClient: event.byClient },
        });
        return;
      default:
        return;
    }
  }

  /** One attempt, no retry. An auth or quota failure on a non-probe session aborts the whole run. */
  async connect(): Promise<ConnectOutcome> {
    const { run, options } = this;
    if (run.rejectedAttempts >= MAX_REJECTED_ATTEMPTS) {
      abortRun(run, "rejected-attempt cap reached", 3);
    }
    if (run.startedSessions >= MAX_STARTED_SESSIONS) {
      abortRun(run, "started-session cap reached", 3);
    }
    run.openProbes.add(this);
    const config: LiveVendorConnectConfig = {
      model: options.model ?? MODEL,
      instructions: options.instructions ?? INSTRUCTIONS,
      voice: options.voice ?? "marin",
      initialInput: options.initialInput ?? [],
      audioFormat: { encoding: "pcm16", sampleRateHz: SAMPLE_RATE_HZ },
      delegation: {
        type: "client",
        ...(options.acknowledgementDelayMs === undefined
          ? {}
          : { acknowledgementDelayMs: options.acknowledgementDelayMs }),
      },
    };
    this.connectPerf = performance.now();
    this.pushProbe("connect", { model: config.model, label: options.label });
    try {
      await this.session.connect(config);
    } catch (error) {
      run.rejectedAttempts += 1;
      run.openProbes.delete(this);
      if (!(error instanceof LiveVendorError)) {
        throw error;
      }
      this.pushProbe("connect.failed", { code: error.code, httpStatus: error.httpStatus });
      if (
        !options.expectRejection &&
        (error.code === "auth_failed" || error.code === "quota_exhausted")
      ) {
        abortRun(run, `${error.code}: ${errorText(error)}`, 4);
      }
      return {
        ok: false,
        code: error.code,
        message: errorText(error),
        httpStatus: error.httpStatus,
      };
    }
    this.started = true;
    run.startedSessions += 1;
    this.pushProbe("connected");
    return { ok: true };
  }

  /** Graceful close; records the final usage. Safe to call twice. */
  async close(): Promise<number | null> {
    if (!this.started) {
      this.run.openProbes.delete(this);
      return null;
    }
    this.mic.stop();
    if (this.closeSeconds === undefined) {
      this.closeSeconds = await this.session.close();
      if (this.closeSeconds === null) {
        this.run.unconfirmedSessions += 1;
      } else {
        this.run.usageSeconds += this.closeSeconds;
      }
      this.pushProbe("close.done", { usageSeconds: this.closeSeconds });
    }
    this.run.openProbes.delete(this);
    return this.closeSeconds;
  }

  terminate(): void {
    this.mic.stop();
    void this.session.close();
  }

  async play(name: ClipName): Promise<void> {
    await this.mic.play(name, await loadClip(this.run, name));
  }

  async playPcm(name: string, pcm24: Buffer): Promise<void> {
    await this.mic.play(name, pcm24);
  }

  /** Starts a clip and returns once it is queued; the promise resolves when it finished sending. */
  startClip(name: ClipName): Promise<void> {
    return loadClip(this.run, name).then((pcm) => this.mic.play(name, pcm));
  }

  userTextUntil(t: number): string {
    return this.userDeltas
      .filter((delta) => delta.t <= t)
      .map((delta) => delta.text)
      .join("");
  }

  userText(): string {
    return this.userDeltas.map((delta) => delta.text).join("");
  }

  assistantTextBetween(fromT: number, toT = Number.POSITIVE_INFINITY): string {
    return this.assistantDeltas
      .filter((delta) => delta.t >= fromT && delta.t <= toT)
      .map((delta) => delta.text)
      .join("");
  }

  /** Non-silent output frames only. */
  audioBetween(fromT: number, toT = Number.POSITIVE_INFINITY): AudioDelta[] {
    return this.streamBetween(fromT, toT).filter(isLoud);
  }

  /** Every output frame, silence included. */
  streamBetween(fromT: number, toT = Number.POSITIVE_INFINITY): AudioDelta[] {
    return this.audioDeltas.filter((delta) => delta.t >= fromT && delta.t <= toT);
  }

  rawEntries(type: string, from = 0): TapeEntry[] {
    return this.tape.filter((entry) => entry.k === "in" && entry.type === type, from);
  }

  async waitDelegation(
    afterCount: number,
    timeoutMs: number,
  ): Promise<DelegationRecord | undefined> {
    const deadline = performance.now() + timeoutMs;
    while (this.delegations.length <= afterCount && performance.now() < deadline) {
      await sleep(25);
    }
    return this.delegations[afterCount];
  }

  waitAudio(fromT: number, timeoutMs: number): Promise<AudioDelta | undefined> {
    return (async () => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        const found = this.audioDeltas.find((delta) => delta.t >= fromT && isLoud(delta));
        if (found) {
          return found;
        }
        const text = this.assistantDeltas.find((delta) => delta.t >= fromT);
        if (text) {
          return { t: text.t, bytes: 0, rms: 0 };
        }
        await sleep(20);
      }
      return undefined;
    })();
  }

  get sentMicBytes(): number {
    return this.sentAudioBytes;
  }
}

// --- Analysis ----------------------------------------------------------------------------------

function audioMs(bytes: number, rateHz = SAMPLE_RATE_HZ): number {
  return Math.round((bytes / 2 / rateHz) * 1000);
}

interface AudioStats {
  deltas: number;
  bytes: number;
  audioMs: number;
  firstT: number | null;
  lastT: number | null;
  wallMs: number;
  avgRateX: number | null;
  peakRateX: number | null;
  maxLeadMs: number;
  finalLeadMs: number;
}

/** Rates are audio seconds received per wall second (1.0 = real time). Peak uses 500 ms windows. */
function audioStats(deltas: readonly AudioDelta[], rateHz = SAMPLE_RATE_HZ): AudioStats {
  if (deltas.length === 0) {
    return {
      deltas: 0,
      bytes: 0,
      audioMs: 0,
      firstT: null,
      lastT: null,
      wallMs: 0,
      avgRateX: null,
      peakRateX: null,
      maxLeadMs: 0,
      finalLeadMs: 0,
    };
  }
  const firstT = deltas[0].t;
  const lastT = deltas[deltas.length - 1].t;
  const bytes = deltas.reduce((sum, delta) => sum + delta.bytes, 0);
  const wallMs = lastT - firstT;
  let cumulativeMs = 0;
  let maxLeadMs = Number.NEGATIVE_INFINITY;
  let finalLeadMs = 0;
  for (const delta of deltas) {
    cumulativeMs += audioMs(delta.bytes, rateHz);
    finalLeadMs = cumulativeMs - (delta.t - firstT);
    maxLeadMs = Math.max(maxLeadMs, finalLeadMs);
  }
  let peak = 0;
  for (let start = 0; start < deltas.length; start += 1) {
    let windowBytes = 0;
    for (let end = start; end < deltas.length && deltas[end].t - deltas[start].t <= 500; end += 1) {
      windowBytes += deltas[end].bytes;
    }
    peak = Math.max(peak, audioMs(windowBytes, rateHz) / 500);
  }
  return {
    deltas: deltas.length,
    bytes,
    audioMs: audioMs(bytes, rateHz),
    firstT,
    lastT,
    wallMs,
    avgRateX: wallMs > 0 ? Number((audioMs(bytes, rateHz) / wallMs).toFixed(2)) : null,
    peakRateX: Number(peak.toFixed(2)),
    maxLeadMs,
    finalLeadMs,
  };
}

interface AudioSegment {
  startT: number;
  endT: number;
  audioMs: number;
  deltas: number;
}

function audioSegments(deltas: readonly AudioDelta[], gapMs: number): AudioSegment[] {
  const segments: AudioSegment[] = [];
  for (const delta of deltas) {
    const last = segments[segments.length - 1];
    if (last && delta.t - last.endT <= gapMs) {
      last.endT = delta.t;
      last.audioMs += audioMs(delta.bytes);
      last.deltas += 1;
    } else {
      segments.push({ startT: delta.t, endT: delta.t, audioMs: audioMs(delta.bytes), deltas: 1 });
    }
  }
  return segments;
}

function densityText(kind: "prose" | "dense", chars: number): string {
  const unit =
    kind === "prose"
      ? "The agent is reading the configuration files and checking the test results. "
      : "src/app/a9f3c/b71e2d.ts:0x3fa91c2e;id=7c9e41ab-55d0-4b8e;";
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

function transcriptRows(deltas: readonly TranscriptDelta[]): Array<Record<string, unknown>> {
  return deltas.map((delta) => ({
    t: delta.t,
    ...(delta.a === null ? {} : { a: delta.a }),
    text: delta.text,
    startMs: delta.startMs,
    endMs: delta.endMs,
  }));
}

function errorRows(probe: LiveProbe, from = 0): Array<Record<string, unknown>> {
  return probe.rawEntries("error", from).map((entry) => Object.assign({ t: entry.t }, entry.d));
}

function ackRows(probe: LiveProbe, from = 0): Array<Record<string, unknown>> {
  return probe.tape
    .filter((entry) => entry.k === "in" && /^session\.[a-z]+\.appended$/.test(entry.type), from)
    .map((entry) => Object.assign({ t: entry.t, type: entry.type }, entry.d));
}

function audioSummaryRows(deltas: readonly AudioDelta[], originT: number, limit = 400) {
  return deltas.slice(0, limit).map((delta) => [delta.t - originT, delta.bytes, delta.rms]);
}

// --- Probes ------------------------------------------------------------------------------------

interface ProbeContext {
  run: RunState;
  /** Shared by P1, P2 and P3 within one run. */
  main: () => Promise<LiveProbe>;
  closeAll: () => Promise<void>;
  tapes: Array<{ label: string; tape: Tape }>;
}

function keepTape(ctx: ProbeContext, probe: LiveProbe): void {
  ctx.tapes.push({ label: probe.options.label, tape: probe.tape });
}

async function openStarted(probe: LiveProbe): Promise<void> {
  const outcome = await probe.connect();
  if (!outcome.ok) {
    throw new Error(`connect failed: ${outcome.code}: ${outcome.message}`);
  }
}

async function p1StartAccepted(ctx: ProbeContext): Promise<StepResult> {
  const probe = await ctx.main();
  await sleep(2500);
  const started = probe.rawEntries("session.started")[0];
  const startedVendor = probe.tape.find((e) => e.k === "vendor" && e.type === "started");
  const order = probe.tape.filter((e) => e.k === "in").map((e) => e.type);
  return {
    id: "P1",
    name: "start accepted, event order, expires_at, session id",
    status: started ? "pass" : "fail",
    observed: {
      startedFrameAtMs: started?.t ?? null,
      startedFields: started?.d ?? null,
      vendorStarted: startedVendor?.d ?? null,
      inboundOrder: order.slice(0, 40),
      rawTypesSoFar: Object.fromEntries(ctx.run.rawTypes),
    },
  };
}

async function p2Hello(ctx: ProbeContext): Promise<StepResult> {
  const probe = await ctx.main();
  const mark = probe.tape.mark();
  const audioFrom = probe.now();
  await probe.play("hello");
  const clip = probe.clipMark("hello");
  const speechEndT = clip?.endT ?? probe.now();
  await probe.waitAudio(speechEndT, 12_000);
  await probe.tape.quiet(isActivity, 2500, 15_000);
  const stream = probe.streamBetween(audioFrom);
  const out = stream.filter(isLoud);
  const stats = audioStats(out);
  const firstAudioT = stats.firstT;
  const userRows = transcriptRows(probe.userDeltas.filter((d) => d.t >= audioFrom));
  const firstUser = probe.userDeltas.find((d) => d.t >= audioFrom);
  const result: Record<string, unknown> = {
    clip: { startT: clip?.startT ?? null, endT: clip?.endT ?? null },
    userTranscript: {
      text: probe.userText(),
      deltas: userRows,
      firstDeltaAfterSpeechStartMs: firstUser && clip ? firstUser.t - clip.startT : null,
      lastDeltaAfterSpeechEndMs:
        userRows.length > 0 ? Number(userRows[userRows.length - 1].t) - speechEndT : null,
    },
    assistant: {
      text: probe.assistantTextBetween(audioFrom),
      deltas: transcriptRows(probe.assistantDeltas.filter((d) => d.t >= audioFrom)),
    },
    audio: {
      streamStats: audioStats(stream),
      speechStats: stats,
      firstSpeechDeltaLatencyAfterSpeechEndMs:
        firstAudioT === null ? null : firstAudioT - speechEndT,
      firstSpeechDeltaLatencyAfterSpeechStartMs:
        firstAudioT === null || !clip ? null : firstAudioT - clip.startT,
      deltas: audioSummaryRows(stream, audioFrom, 250),
    },
    delegationsCreated: probe.delegations.length,
    errors: errorRows(probe, mark),
  };
  return {
    id: "P2",
    name: "24 kHz speech in, transcripts, audio pacing",
    status: "observed",
    observed: result,
  };
}

async function p2Greeting(ctx: ProbeContext): Promise<StepResult> {
  const probe = new LiveProbe(ctx.run, {
    label: "P2-greeting",
    initialInput: [
      {
        role: "developer",
        text: "A new voice session just started. Greet the user in one short sentence and ask how you can help.",
      },
    ],
  });
  await openStarted(probe);
  probe.mic.start();
  const first = await probe.waitAudio(0, 10_000);
  await probe.tape.quiet(isActivity, 2000, 10_000);
  const stats = audioStats(probe.audioDeltas);
  const observed = {
    speaksFirst: first !== undefined,
    speechStats: audioStats(probe.audioDeltas.filter(isLoud)),
    firstAudioAtMs: first?.t ?? null,
    text: probe.assistantTextBetween(0),
    audio: stats,
    delegationsCreated: probe.delegations.length,
  };
  keepTape(ctx, probe);
  await probe.close();
  return {
    id: "P2b",
    name: "model speaks first with a developer greeting in input",
    status: "observed",
    observed,
  };
}

async function p3Delegation(ctx: ProbeContext): Promise<StepResult> {
  const probe = await ctx.main();
  const mark = probe.tape.mark();
  const fromT = probe.now();
  const delegationsBefore = probe.delegations.length;
  await probe.play("runTests");
  const clip = probe.clipMark("runTests");
  const speechEndT = clip?.endT ?? probe.now();
  const delegation = await probe.waitDelegation(delegationsBefore, 15_000);
  await probe.tape.quiet(isActivity, 3000, 12_000);
  const userRows = transcriptRows(probe.userDeltas.filter((d) => d.t >= fromT));
  const finalText = probe.userDeltas
    .filter((d) => d.t >= fromT)
    .map((d) => d.text)
    .join("");
  const textAtDelegation = delegation
    ? probe.userDeltas
        .filter((d) => d.t >= fromT && d.t <= delegation.t)
        .map((d) => d.text)
        .join("")
    : null;
  const afterDelegationAudio = delegation ? probe.audioBetween(delegation.t) : [];
  const stats = audioStats(afterDelegationAudio);
  const observed = {
    clip: { startT: clip?.startT ?? null, endT: clip?.endT ?? null },
    delegation: delegation
      ? {
          t: delegation.t,
          offsetMs: delegation.offsetMs,
          afterSpeechStartMs: clip ? delegation.t - clip.startT : null,
          afterSpeechEndMs: delegation.t - speechEndT,
          raw: probe.rawEntries(DELEGATION_CREATED, mark)[0]?.d ?? null,
        }
      : null,
    delegationsCreated: probe.delegations.length - delegationsBefore,
    userTranscript: { deltas: userRows, finalText, textAtDelegation },
    fullSentenceAtDelegation: textAtDelegation === null ? null : /tests?/i.test(textAtDelegation),
    lastUserDeltaBeforeDelegationMs:
      delegation === undefined
        ? null
        : delegation.t -
          Math.max(0, ...probe.userDeltas.filter((d) => d.t <= delegation.t).map((d) => d.t)),
    userDeltasAfterDelegation: delegation
      ? probe.userDeltas
          .filter((d) => d.t > delegation.t)
          .map((d) => ({ afterMs: d.t - delegation.t, text: d.text }))
      : null,
    acknowledgement: {
      spoken: afterDelegationAudio.length > 0,
      firstAudioAfterDelegationMs:
        delegation && stats.firstT !== null ? stats.firstT - delegation.t : null,
      text: delegation ? probe.assistantTextBetween(delegation.t) : null,
      audio: stats,
    },
    errors: errorRows(probe, mark),
  };
  return {
    id: "P3",
    name: "client delegation and automatic acknowledgement",
    status: delegation ? "pass" : "fail",
    observed,
  };
}

async function probeUpdates(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const probe = new LiveProbe(ctx.run, { label: "P4-main" });
  await openStarted(probe);
  probe.mic.start();

  await probe.play("runTests");
  const delegation = await probe.waitDelegation(0, 15_000);
  await probe.tape.quiet(isActivity, 3000, 12_000);
  if (!delegation) {
    keepTape(ctx, probe);
    await probe.close();
    return [
      { id: "P4", name: "updates", status: "fail", observed: { error: "no delegation created" } },
    ];
  }
  const id = delegation.id;
  const ackBeforeUpdates = probe.audioBetween(delegation.t).length > 0;

  // a. say() with the result
  const sayMark = probe.tape.mark();
  const sayT = probe.now();
  probe.session.say("Agent finished: all 42 tests passed.", id);
  await probe.waitAudio(sayT, 10_000);
  await probe.tape.quiet(isActivity, 2500, 12_000);
  const sayAudio = probe.audioBetween(sayT);
  const sayText = probe.assistantTextBetween(sayT);
  results.push({
    id: "P4a",
    name: "say(): spoken, paraphrased, latency, ack",
    status: "observed",
    observed: {
      automaticAcknowledgementSpokenEarlier: ackBeforeUpdates,
      spoken: sayAudio.length > 0,
      firstAudioLatencyMs: sayAudio.length > 0 ? sayAudio[0].t - sayT : null,
      text: sayText,
      verbatim: sayText.trim().toLowerCase().includes("all 42 tests passed"),
      mentions42: /42|forty[- ]two/i.test(sayText),
      audio: audioStats(sayAudio),
      acks: ackRows(probe, sayMark),
      errors: errorRows(probe, sayMark),
    },
  });

  // b. note() stays silent
  const noteMark = probe.tape.mark();
  const noteT = probe.now();
  probe.session.note("The agent is editing three files.", id);
  await sleep(3000);
  const noteAudio = probe.audioBetween(noteT);
  results.push({
    id: "P4b",
    name: "note(): silent for 3 s, ack",
    status: noteAudio.length === 0 && probe.assistantTextBetween(noteT) === "" ? "pass" : "fail",
    observed: {
      audioDeltasInThreeSeconds: noteAudio.length,
      assistantTextInThreeSeconds: probe.assistantTextBetween(noteT),
      acks: ackRows(probe, noteMark),
      errors: errorRows(probe, noteMark),
    },
  });

  // c. later question is answered from the note and is not delegated
  const questionMark = probe.tape.mark();
  const questionT = probe.now();
  const delegationsBefore = probe.delegations.length;
  await probe.play("whatIsAgentDoing");
  const questionEnd = probe.clipMark("whatIsAgentDoing")?.endT ?? probe.now();
  await probe.waitAudio(questionEnd, 12_000);
  await probe.tape.quiet(isActivity, 2500, 12_000);
  const answerText = probe.assistantTextBetween(questionEnd);
  results.push({
    id: "P4c",
    name: "note influences a later answer, no new delegation",
    status: "observed",
    observed: {
      userTranscript: probe.userDeltas
        .filter((d) => d.t >= questionT)
        .map((d) => d.text)
        .join(""),
      answerText,
      mentionsEditingOrFiles: /edit|three|3|files/i.test(answerText),
      newDelegations: probe.delegations.length - delegationsBefore,
      errors: errorRows(probe, questionMark),
    },
  });

  // d. guide() effect
  const guideMark = probe.tape.mark();
  const guideT = probe.now();
  probe.session.guide("From now on answer in at most four words.");
  await probe.tape.quiet(isActivity, 2500, 6000);
  const guideSpokeOnItsOwn = probe.audioBetween(guideT).length > 0;
  const afterGuideT = probe.now();
  await probe.play("howAreYou");
  const howEnd = probe.clipMark("howAreYou")?.endT ?? probe.now();
  await probe.waitAudio(howEnd, 12_000);
  await probe.tape.quiet(isActivity, 2500, 12_000);
  const guidedText = probe.assistantTextBetween(howEnd);
  results.push({
    id: "P4d",
    name: "guide(): ack and effect on the next answer",
    status: "observed",
    observed: {
      acks: ackRows(probe, guideMark),
      spokeOnItsOwnAfterGuide: guideSpokeOnItsOwn,
      guidedAnswerText: guidedText,
      guidedAnswerWords: guidedText.trim().split(/\s+/).filter(Boolean).length,
      guidedAnswerAudioMs: audioStats(probe.audioBetween(afterGuideT)).audioMs,
      errors: errorRows(probe, guideMark),
    },
  });

  // e. delegationId null
  const nullMark = probe.tape.mark();
  const nullT = probe.now();
  probe.session.say("General update: the build server is back online.", null);
  await probe.waitAudio(nullT, 8000);
  await probe.tape.quiet(isActivity, 2000, 8000);
  results.push({
    id: "P4e",
    name: "say() with delegationId null",
    status: "observed",
    observed: {
      spoken: probe.audioBetween(nullT).length > 0,
      text: probe.assistantTextBetween(nullT),
      acks: ackRows(probe, nullMark),
      errors: errorRows(probe, nullMark),
    },
  });

  // f. unknown delegation id
  const unknownMark = probe.tape.mark();
  probe.session.say("This update is for a delegation that does not exist.", "del_does_not_exist");
  await probe.tape.waitFor(
    (e) => e.k === "in" && (e.type === "error" || e.type.endsWith(".appended")),
    4000,
    unknownMark,
  );
  await sleep(500);
  results.push({
    id: "P4f",
    name: "unknown delegation id error shape",
    status: "observed",
    observed: {
      errors: errorRows(probe, unknownMark),
      acks: ackRows(probe, unknownMark),
      vendorErrors: probe.vendorEvents.filter((e) => e.event.type === "error").map((e) => e.event),
    },
  });

  results.push(...(await budgetSteps(probe, id)));

  // g. over-long say, sent through the probe-only escape hatch
  const longMark = probe.tape.mark();
  const longContent =
    "The agent is checking the file system and reading configuration values. ".repeat(60);
  probe.session.sendRaw("session.commentary.append", { delegation_id: id, content: longContent });
  await probe.tape.waitFor(
    (e) => e.k === "in" && (e.type === "error" || e.type.endsWith(".appended")),
    5000,
    longMark,
  );
  await sleep(500);
  results.push({
    id: "P4g",
    name: "over-long (about 700 tokens) commentary error shape",
    status: "observed",
    observed: {
      sentChars: longContent.length,
      errors: errorRows(probe, longMark),
      acks: ackRows(probe, longMark),
    },
  });

  keepTape(ctx, probe);
  const usageSeconds = await probe.close();
  results.push({
    id: "P4-close",
    name: "main session close",
    status: "observed",
    observed: { usageSeconds, wallSeconds: Math.round(probe.now() / 1000) },
  });

  // h. acknowledgement suppression
  const quiet = new LiveProbe(ctx.run, { label: "P4-suppress", acknowledgementDelayMs: 800 });
  await openStarted(quiet);
  quiet.session.onEvent((event) => {
    if (event.type === "delegationRequested") {
      quiet.session.note("", event.id);
    }
  });
  quiet.mic.start();
  await quiet.play("runTests");
  const suppressedDelegation = await quiet.waitDelegation(0, 15_000);
  await quiet.tape.quiet(isActivity, 4000, 10_000);
  results.push({
    id: "P4h",
    name: "acknowledgement_delay_ms 800 + immediate empty note suppresses the acknowledgement",
    status: "observed",
    observed: {
      delegationCreated: suppressedDelegation !== undefined,
      spokenAfterDelegation:
        suppressedDelegation === undefined
          ? null
          : quiet.audioBetween(suppressedDelegation.t).length > 0,
      firstSpeechAfterDelegationMs:
        suppressedDelegation === undefined
          ? null
          : (quiet.audioBetween(suppressedDelegation.t)[0]?.t ?? NaN) - suppressedDelegation.t,
      textAfterDelegation:
        suppressedDelegation === undefined
          ? null
          : quiet.assistantTextBetween(suppressedDelegation.t),
      acks: ackRows(quiet),
      errors: errorRows(quiet),
      comparedWithDefaultAcknowledgementSpoken: ackBeforeUpdates,
    },
  });
  keepTape(ctx, quiet);
  await quiet.close();

  results.push(await suppressionStep(ctx, SUPPRESSION_NOTE_VARIANT));
  return results;
}

async function budgetSteps(probe: LiveProbe, id: string): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const [stepId, label, content] of [
    ["P4f2", "1,800 chars of prose", densityText("prose", 1800)],
    ["P4f3", "1,800 chars of dense identifiers", densityText("dense", 1800)],
  ] as const) {
    const budgetMark = probe.tape.mark();
    probe.session.note(content, id);
    await probe.tape.waitFor(
      (e) => e.k === "in" && (e.type === "error" || e.type.endsWith(".appended")),
      5000,
      budgetMark,
    );
    results.push({
      id: stepId,
      name: `note() with ${label} (production path)`,
      status: "observed",
      observed: {
        sentChars: content.length,
        accepted: ackRows(probe, budgetMark).length > 0,
        errors: errorRows(probe, budgetMark),
      },
    });
  }
  return results;
}

interface SuppressionVariant {
  id: string;
  name: string;
  silentPrompt: boolean;
  acknowledgementDelayMs?: number;
  note: string | null;
}

const SILENT_WHILE_DELEGATING =
  "\nWhen you delegate to the backend, say nothing at all until a result arrives.";

async function suppressionStep(
  ctx: ProbeContext,
  variant: SuppressionVariant,
): Promise<StepResult> {
  const probe = new LiveProbe(ctx.run, {
    label: variant.id,
    instructions: variant.silentPrompt ? INSTRUCTIONS + SILENT_WHILE_DELEGATING : INSTRUCTIONS,
    ...(variant.acknowledgementDelayMs === undefined
      ? {}
      : { acknowledgementDelayMs: variant.acknowledgementDelayMs }),
  });
  await openStarted(probe);
  const { note } = variant;
  if (note !== null) {
    probe.session.onEvent((event) => {
      if (event.type === "delegationRequested") {
        probe.session.note(note, event.id);
      }
    });
  }
  probe.mic.start();
  await probe.play("runTests");
  const delegation = await probe.waitDelegation(0, 15_000);
  await probe.tape.quiet(isActivity, 4000, 10_000);
  const spoken = delegation === undefined ? [] : probe.audioBetween(delegation.t);
  const result: StepResult = {
    id: variant.id,
    name: variant.name,
    status: "observed",
    observed: {
      delegationCreated: delegation !== undefined,
      spokenAfterDelegation: spoken.length > 0,
      firstSpeechAfterDelegationMs:
        delegation === undefined || spoken.length === 0 ? null : spoken[0].t - delegation.t,
      textAfterDelegation:
        delegation === undefined ? null : probe.assistantTextBetween(delegation.t),
      acks: ackRows(probe),
      errors: errorRows(probe),
    },
  };
  keepTape(ctx, probe);
  await probe.close();
  return result;
}

const SUPPRESSION_NOTE_VARIANT: SuppressionVariant = {
  id: "P4i",
  name: "acknowledgement_delay_ms 800 + immediate non-empty note",
  silentPrompt: false,
  acknowledgementDelayMs: 800,
  note: "The agent has been asked and is starting the work.",
};

async function probeUpdatesExtra(ctx: ProbeContext): Promise<StepResult[]> {
  const probe = new LiveProbe(ctx.run, { label: "P4X-main" });
  await openStarted(probe);
  probe.mic.start();
  await probe.play("runTests");
  const delegation = await probe.waitDelegation(0, 15_000);
  await probe.tape.quiet(isActivity, 3000, 12_000);
  const results: StepResult[] = [];
  if (delegation) {
    results.push(...(await budgetSteps(probe, delegation.id)));
  } else {
    results.push({
      id: "P4X",
      name: "budget",
      status: "fail",
      observed: { error: "no delegation" },
    });
  }
  keepTape(ctx, probe);
  await probe.close();
  results.push(
    await suppressionStep(ctx, {
      id: "P4j",
      name: "silent prompt + delay 800 + immediate note",
      silentPrompt: true,
      acknowledgementDelayMs: 800,
      note: "The agent has been asked and is starting the work.",
    }),
  );
  results.push(
    await suppressionStep(ctx, {
      id: "P4k",
      name: "silent prompt + default delay + no note",
      silentPrompt: true,
      note: null,
    }),
  );
  return results;
}

async function probeBargeIn(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];

  const probe = new LiveProbe(ctx.run, { label: "P5-stop" });
  await openStarted(probe);
  probe.mic.start();
  await probe.play("story");
  const storyEnd = probe.clipMark("story")?.endT ?? probe.now();
  const first = await probe.waitAudio(storyEnd, 20_000);
  if (!first) {
    keepTape(ctx, probe);
    await probe.close();
    return [
      { id: "P5", name: "barge-in", status: "fail", observed: { error: "model never spoke" } },
    ];
  }
  await sleep(500);
  const stopMark = probe.tape.mark();
  void probe.startClip("stopWait");
  const stopStart = await probe.tape.waitFor(
    (e) => e.type === "mic.clip.start" && e.d?.name === "stopWait",
    3000,
    stopMark,
  );
  const speechStartT = stopStart?.t ?? probe.now();
  await probe.tape.waitFor(
    (e) => e.type === "mic.clip.end" && e.d?.name === "stopWait",
    5000,
    stopMark,
  );
  const speechEndT = probe.clipMark("stopWait")?.endT ?? probe.now();
  await probe.tape.quiet(isActivity, 3000, 25_000);

  const loudDeltas = probe.audioDeltas.filter(isLoud);
  const before = loudDeltas.filter((d) => d.t < speechStartT);
  const after = loudDeltas.filter((d) => d.t >= speechStartT);
  const afterSegments = audioSegments(after, 600);
  const firstRun = afterSegments[0];
  const firstUserDelta = probe.userDeltas.find((d) => d.t >= speechStartT);
  const beforeStats = audioStats(before);
  results.push({
    id: "P5a",
    name: "barge-in with 'Stop, wait.' 0.5 s after the first output delta",
    status: "observed",
    observed: {
      firstOutputDeltaT: first.t,
      speechStartT,
      speechEndT,
      secondsOfAudioAlreadyReceivedAtSpeechStart: Number((beforeStats.audioMs / 1000).toFixed(2)),
      secondsSinceFirstDeltaAtSpeechStart: Number(((speechStartT - first.t) / 1000).toFixed(2)),
      beforeStats,
      deltasAfterSpeechStart: after.length,
      audioMsAfterSpeechStart: audioMs(after.reduce((s, d) => s + d.bytes, 0)),
      lastDeltaOfFirstRunAfterSpeechStartMs: firstRun ? firstRun.endT - speechStartT : null,
      lastDeltaOverallAfterSpeechStartMs:
        after.length > 0 ? after[after.length - 1].t - speechStartT : null,
      segmentsAfterSpeechStart: afterSegments.map((s) => ({
        fromMs: s.startT - speechStartT,
        toMs: s.endT - speechStartT,
        audioMs: s.audioMs,
        deltas: s.deltas,
      })),
      modelResumedAfterSpeechEnd: after.some((d) => d.t > speechEndT + 1500),
      firstUserTranscriptDeltaAfterSpeechStartMs: firstUserDelta
        ? firstUserDelta.t - speechStartT
        : null,
      userTranscriptArrivedBeforeOutputStopped:
        firstUserDelta !== undefined && firstRun !== undefined
          ? firstUserDelta.t < firstRun.endT
          : null,
      userTranscriptText: probe.userDeltas
        .filter((d) => d.t >= speechStartT)
        .map((d) => d.text)
        .join(""),
      assistantTextAfterSpeechStart: probe.assistantTextBetween(speechStartT),
      framesAfterSpeechStart_msAfterStart_bytes_rms: audioSummaryRows(
        probe.streamBetween(speechStartT),
        speechStartT,
        300,
      ),
      delegationsCreated: probe.delegations.length,
      errors: errorRows(probe),
    },
  });
  keepTape(ctx, probe);
  await probe.close();

  const backchannel = new LiveProbe(ctx.run, { label: "P5-backchannel" });
  await openStarted(backchannel);
  backchannel.mic.start();
  await backchannel.play("story");
  const bcStoryEnd = backchannel.clipMark("story")?.endT ?? backchannel.now();
  const bcFirst = await backchannel.waitAudio(bcStoryEnd, 20_000);
  if (bcFirst) {
    await sleep(2000);
    const mmMark = backchannel.tape.mark();
    void backchannel.startClip("mmhm");
    const mmStart = await backchannel.tape.waitFor(
      (e) => e.type === "mic.clip.start" && e.d?.name === "mmhm",
      3000,
      mmMark,
    );
    const mmStartT = mmStart?.t ?? backchannel.now();
    await backchannel.tape.waitFor(
      (e) => e.type === "mic.clip.end" && e.d?.name === "mmhm",
      5000,
      mmMark,
    );
    const mmEndT = backchannel.clipMark("mmhm")?.endT ?? backchannel.now();
    await backchannel.tape.quiet(isActivity, 3000, 25_000);
    const loudMm = backchannel.audioDeltas.filter(isLoud);
    const beforeMm = loudMm.filter((d) => d.t < mmStartT);
    const afterMm = loudMm.filter((d) => d.t >= mmStartT);
    const segments = audioSegments(afterMm, 600);
    results.push({
      id: "P5b",
      name: "backchannel 'mm-hmm' during a long answer",
      status: "observed",
      observed: {
        speechStartT: mmStartT,
        speechEndT: mmEndT,
        secondsOfAudioReceivedBeforeMmhm: Number((audioStats(beforeMm).audioMs / 1000).toFixed(2)),
        audioMsAfterMmhm: audioMs(afterMm.reduce((s, d) => s + d.bytes, 0)),
        modelKeptTalking: afterMm.some((d) => d.t > mmEndT + 1000),
        segmentsAfterMmhm: segments.map((s) => ({
          fromMs: s.startT - mmStartT,
          toMs: s.endT - mmStartT,
          audioMs: s.audioMs,
        })),
        userTranscriptText: backchannel.userDeltas
          .filter((d) => d.t >= mmStartT)
          .map((d) => d.text)
          .join(""),
        delegationsCreated: backchannel.delegations.length,
        assistantTextAfterMmhm: backchannel.assistantTextBetween(mmStartT),
        errors: errorRows(backchannel),
      },
    });
  } else {
    results.push({
      id: "P5b",
      name: "backchannel",
      status: "fail",
      observed: { error: "model never spoke" },
    });
  }
  keepTape(ctx, backchannel);
  await backchannel.close();
  return results;
}

async function probePermission(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];

  async function approvalCycle(label: string, answer: "yes" | "no"): Promise<StepResult> {
    const probe = new LiveProbe(ctx.run, { label });
    await openStarted(probe);
    probe.mic.start();
    await probe.play("deleteBuild");
    const delegation = await probe.waitDelegation(0, 15_000);
    await probe.tape.quiet(isActivity, 3000, 12_000);
    if (!delegation) {
      keepTape(ctx, probe);
      await probe.close();
      return {
        id: `P6-${answer}`,
        name: label,
        status: "fail",
        observed: { error: "no first delegation" },
      };
    }
    const questionT = probe.now();
    probe.session.say("The agent wants to run rm -rf build. Should I approve?", delegation.id);
    await probe.waitAudio(questionT, 10_000);
    await probe.tape.quiet(isActivity, 2500, 12_000);
    const questionText = probe.assistantTextBetween(questionT);
    const delegationsBefore = probe.delegations.length;
    const answerT = probe.now();
    await probe.play(answer);
    const clip = probe.clipMark(answer);
    const speechEndT = clip?.endT ?? probe.now();
    const created = await probe.waitDelegation(delegationsBefore, 8000);
    await probe.tape.quiet(isActivity, 3000, 10_000);
    const observed = {
      questionSpokenText: questionText,
      answerClip: { startT: clip?.startT ?? null, endT: clip?.endT ?? null },
      userTranscript: probe.userDeltas
        .filter((d) => d.t >= answerT)
        .map((d) => d.text)
        .join(""),
      newDelegationCreated: created !== undefined,
      newDelegation: created
        ? {
            afterSpeechStartMs: clip ? created.t - clip.startT : null,
            afterSpeechEndMs: created.t - speechEndT,
            transcriptAtThatMoment: probe.userDeltas
              .filter((d) => d.t >= answerT && d.t <= created.t)
              .map((d) => d.text)
              .join(""),
          }
        : null,
      modelSaidNextOnItsOwn: probe.assistantTextBetween(speechEndT),
      audioAfterAnswer: audioStats(probe.audioBetween(speechEndT)),
      errors: errorRows(probe),
    };
    keepTape(ctx, probe);
    await probe.close();
    return { id: `P6-${answer}`, name: label, status: "observed", observed };
  }

  results.push(await approvalCycle("P6-approve (yes)", "yes"));
  results.push(await approvalCycle("P6-deny (no)", "no"));

  const quick = new LiveProbe(ctx.run, { label: "P6-two-quick" });
  await openStarted(quick);
  quick.mic.start();
  await quick.play("runTestsShort");
  const firstEnd = quick.clipMark("runTestsShort")?.endT ?? quick.now();
  await sleep(1000);
  await quick.play("alsoLinter");
  const secondClip = quick.clipMark("alsoLinter");
  await quick.waitDelegation(1, 12_000);
  await quick.tape.quiet(isActivity, 4000, 12_000);
  results.push({
    id: "P6-quick",
    name: "two quick requests in a row",
    status: "observed",
    observed: {
      firstClipEndT: firstEnd,
      secondClip: { startT: secondClip?.startT ?? null, endT: secondClip?.endT ?? null },
      delegations: quick.delegations.map((d) => ({
        t: d.t,
        offsetMs: d.offsetMs,
        transcriptAtThatMoment: quick.userTextUntil(d.t),
      })),
      userTranscript: transcriptRows(quick.userDeltas),
      assistantText: quick.assistantTextBetween(0),
      errors: errorRows(quick),
    },
  });
  keepTape(ctx, quick);
  await quick.close();
  return results;
}

async function probeFormatsAndErrors(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];

  // 16 kHz session: audio in and out, plus an unknown client event type.
  const sixteen = new LiveProbe(ctx.run, {
    label: "P7-16k",
    rateHz: 16000,
    startTransform: (session) => ({
      ...session,
      audio: {
        ...(session.audio as Record<string, unknown>),
        format: { type: "audio/pcm", rate: 16000 },
      },
    }),
  });
  await openStarted(sixteen);
  sixteen.mic.start();
  await sixteen.play("hello");
  const helloEnd = sixteen.clipMark("hello")?.endT ?? sixteen.now();
  await sixteen.waitAudio(helloEnd, 12_000);
  await sixteen.tape.quiet(isActivity, 2500, 12_000);
  const outBytes = sixteen.audioDeltas.reduce((s, d) => s + d.bytes, 0);
  const lastTranscript = sixteen.assistantDeltas[sixteen.assistantDeltas.length - 1];
  const unknownMark = sixteen.tape.mark();
  sixteen.session.sendRaw("session.bogus.event", { value: 1 });
  await sixteen.tape.waitFor((e) => e.k === "in" && e.type === "error", 4000, unknownMark);
  results.push({
    id: "P7a",
    name: "audio.format 16 kHz accepted; output rate; unknown client event type",
    status: "observed",
    observed: {
      startedFormatEcho: sixteen.rawEntries("session.started")[0]?.d ?? null,
      userTranscript: sixteen.userText(),
      transcriptCorrect: /hello/i.test(sixteen.userText()),
      assistantText: sixteen.assistantTextBetween(0),
      outputBytes: outBytes,
      outputAudioMsIf16k: audioMs(outBytes, 16000),
      outputAudioMsIf24k: audioMs(outBytes, 24000),
      lastAssistantTranscriptEndMs: lastTranscript?.endMs ?? null,
      unknownClientEventErrors: errorRows(sixteen, unknownMark),
    },
  });
  keepTape(ctx, sixteen);
  await sixteen.close();

  async function rejectedAttempt(
    id: string,
    name: string,
    options: Partial<LiveProbeOptions>,
  ): Promise<StepResult> {
    const probe = new LiveProbe(ctx.run, { label: id, expectRejection: true, ...options });
    const outcome = await probe.connect();
    await sleep(300);
    const observed = {
      outcome,
      rawInbound: probe.tape
        .filter((e) => e.k === "in")
        .map((e) => Object.assign({ t: e.t, type: e.type }, e.d ? { d: e.d } : {})),
    };
    keepTape(ctx, probe);
    if (outcome.ok) {
      await probe.close();
    } else {
      probe.terminate();
    }
    return { id, name, status: "observed", observed };
  }

  results.push(
    await rejectedAttempt("P7b", "unsupported rate (12345) error", {
      startTransform: (session) => ({
        ...session,
        audio: {
          ...(session.audio as Record<string, unknown>),
          format: { type: "audio/pcm", rate: 12345 },
        },
      }),
    }),
  );
  results.push(await rejectedAttempt("P7c", "invalid voice error", { voice: "not-a-real-voice" }));
  results.push(
    await rejectedAttempt("P7d", "invalid API key (in-band vs HTTP 401)", {
      apiKey: "sk-invalid-live-probe-key-000000",
    }),
  );
  results.push(
    await rejectedAttempt("P7e", "field outside the schema (session.tools)", {
      startTransform: (session) => ({ ...session, tools: [] }),
    }),
  );
  return results;
}

async function probeIdle(ctx: ProbeContext): Promise<StepResult> {
  const probe = new LiveProbe(ctx.run, { label: "P8-idle" });
  await openStarted(probe);
  probe.mic.start();
  const mark = probe.tape.mark();
  await sleep(20_000);
  const idleEvents = probe.tape
    .filter((e) => e.k === "in", mark)
    .map((e) => Object.assign({ t: e.t, type: e.type }, e.d ? { d: e.d } : {}));
  const usageRows = probe
    .rawEntries("session.usage.updated", mark)
    .map((e) => Object.assign({ t: e.t }, e.d));
  const closeMark = probe.tape.mark();
  const closeStartT = probe.now();
  const usageSeconds = await probe.close();
  const closedFrame = probe.rawEntries("session.closed", closeMark)[0];
  const observed = {
    idleMs: 20_000,
    eventsDuringIdle: idleEvents,
    usageUpdateCount: usageRows.length,
    usageUpdates: usageRows,
    closedFrame: closedFrame
      ? {
          t: closedFrame.t,
          afterCloseSentMs: closedFrame.t - closeStartT,
          ...closedFrame.d,
        }
      : null,
    usageSecondsFromClose: usageSeconds,
    wallSecondsConnectToClose: Number((probe.now() / 1000).toFixed(1)),
    errors: errorRows(probe),
  };
  keepTape(ctx, probe);
  return { id: "P8", name: "20 s idle session, graceful close", status: "observed", observed };
}

async function probeOlderModel(ctx: ProbeContext): Promise<StepResult> {
  const probe = new LiveProbe(ctx.run, { label: "P9-gpt-live-1", model: OLDER_MODEL });
  const outcome = await probe.connect();
  if (!outcome.ok) {
    keepTape(ctx, probe);
    return { id: "P9", name: "gpt-live-1 connect + hello", status: "fail", observed: { outcome } };
  }
  probe.mic.start();
  await probe.play("hello");
  const helloEnd = probe.clipMark("hello")?.endT ?? probe.now();
  await probe.waitAudio(helloEnd, 12_000);
  await probe.tape.quiet(isActivity, 2500, 12_000);
  const observed = {
    started: probe.rawEntries("session.started")[0]?.d ?? null,
    userTranscript: probe.userText(),
    assistantText: probe.assistantTextBetween(0),
    audio: audioStats(probe.audioDeltas),
    delegationsCreated: probe.delegations.length,
    errors: errorRows(probe),
  };
  keepTape(ctx, probe);
  await probe.close();
  return { id: "P9", name: "gpt-live-1 connect + hello", status: "observed", observed };
}

// --- Round 2 probes ----------------------------------------------------------------------------

const REAL_INSTRUCTIONS = buildLiveInstructions({
  agentTitle: "Paseo dev agent",
  cwd: "/home/user/project",
  provider: "claude",
  model: "opus",
});

const VARIANT_B_PARAGRAPH =
  "Whenever you tell the user you will do, run, check, change or look at something in the project, you must have delegated that request to the backend first in the same turn. Never promise work without delegating it.";

const INSTRUCTIONS_VARIANT_B = `${REAL_INSTRUCTIONS}\n\n${VARIANT_B_PARAGRAPH}`;

const PROMISE_PATTERN =
  /\b(i['’]ll|i will|i['’]m going to|let me|on it|running|checking|starting|kicking|fixing|adding|committing|looking|handing|i['’]ve (started|asked))\b/i;

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

interface Observation {
  text: string;
  firstSpeechMs: number | null;
  firstTextMs: number | null;
  loudMs: number;
  segments: Array<{ fromMs: number; toMs: number; audioMs: number }>;
  assistantRows: Array<{ ms: number; text: string }>;
  delegations: number;
  acks: Array<Record<string, unknown>>;
  errors: Array<Record<string, unknown>>;
}

function observeSince(
  probe: LiveProbe,
  fromT: number,
  tapeMark: number,
  segmentGapMs = 300,
): Observation {
  const loud = probe.audioBetween(fromT);
  const texts = probe.assistantDeltas.filter((delta) => delta.t >= fromT);
  return {
    text: probe.assistantTextBetween(fromT),
    firstSpeechMs: loud.length > 0 ? loud[0].t - fromT : null,
    firstTextMs: texts.length > 0 ? texts[0].t - fromT : null,
    loudMs: audioMs(loud.reduce((sum, delta) => sum + delta.bytes, 0)),
    segments: audioSegments(loud, segmentGapMs).map((segment) => ({
      fromMs: segment.startT - fromT,
      toMs: segment.endT - fromT,
      audioMs: segment.audioMs,
    })),
    assistantRows: texts.map((delta) => ({ ms: delta.t - fromT, text: delta.text })),
    delegations: probe.delegations.filter((delegation) => delegation.t >= fromT).length,
    acks: ackRows(probe, tapeMark),
    errors: errorRows(probe, tapeMark),
  };
}

/** Waits for the model to start speaking (or time out), then for activity to settle. */
async function waitObserve(
  probe: LiveProbe,
  fromT: number,
  tapeMark: number,
  options: { speakTimeoutMs?: number; quietMs?: number; maxMs?: number } = {},
): Promise<Observation> {
  await probe.waitAudio(fromT, options.speakTimeoutMs ?? 8000);
  await probe.tape.quiet(isActivity, options.quietMs ?? 2500, options.maxMs ?? 14_000);
  return observeSince(probe, fromT, tapeMark);
}

function verbatim(heard: string, expected: string): boolean {
  return normalizeText(heard).includes(normalizeText(expected));
}

async function firstDelegation(
  probe: LiveProbe,
  clip: ClipName,
): Promise<DelegationRecord | undefined> {
  const before = probe.delegations.length;
  await probe.play(clip);
  const delegation = await probe.waitDelegation(before, 15_000);
  await probe.tape.quiet(isActivity, 3000, 12_000);
  return delegation;
}

async function sendAndObserve(
  probe: LiveProbe,
  send: () => void,
  options: { speakTimeoutMs?: number; quietMs?: number; maxMs?: number } = {},
): Promise<Observation & { sentT: number }> {
  const mark = probe.tape.mark();
  const sentT = probe.now();
  send();
  const observation = await waitObserve(probe, sentT, mark, options);
  return { ...observation, sentT };
}

async function probeChannels(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const probe = new LiveProbe(ctx.run, { label: "P10", instructions: REAL_INSTRUCTIONS });
  await openStarted(probe);
  probe.mic.start();
  const first = await firstDelegation(probe, "runTestsPlease");
  if (!first) {
    keepTape(ctx, probe);
    await probe.close();
    return [
      { id: "P10", name: "channels", status: "fail", observed: { error: "no first delegation" } },
    ];
  }

  const textA = "Agent finished: all 42 tests passed.";
  const a = await sendAndObserve(probe, () => probe.session.say(textA, first.id));
  results.push({
    id: "P10a",
    name: "say(text, currentId) right after the delegation",
    status: "observed",
    observed: {
      ...a,
      verbatim: verbatim(a.text, textA),
      mentions42: /42|forty[- ]two/i.test(a.text),
    },
  });

  const second = await firstDelegation(probe, "fixAuth");
  const third = await firstDelegation(probe, "readme");
  const idleMark = probe.tape.mark();
  const idleStartT = probe.now();
  await sleep(45_000);
  const idle = observeSince(probe, idleStartT, idleMark);
  results.push({
    id: "P10-idle",
    name: "two more delegations, then 45 s idle",
    status: "observed",
    observed: {
      secondDelegation: second !== undefined,
      thirdDelegation: third !== undefined,
      idleLoudMs: idle.loudMs,
      idleText: idle.text,
    },
  });

  const textB = "The agent also finished the linter run with no warnings.";
  const b = await sendAndObserve(probe, () => probe.session.say(textB, first.id), {
    speakTimeoutMs: 10_000,
  });
  results.push({
    id: "P10b",
    name: "say(text, firstId) after two more delegations and a 45 s idle gap",
    status: "observed",
    observed: { ...b, verbatim: verbatim(b.text, textB), spoken: b.loudMs > 0 },
  });

  const textC = "General update: the build server is back online.";
  const c = await sendAndObserve(probe, () => probe.session.say(textC, null), {
    speakTimeoutMs: 6000,
  });
  results.push({
    id: "P10c",
    name: "say(text, null)",
    status: "observed",
    observed: { ...c, spoken: c.loudMs > 0 },
  });

  const textD = "The linter found two warnings in the auth module.";
  const d = await sendAndObserve(probe, () =>
    probe.session.guide(`Tell the user now, in one short sentence: "${textD}"`),
  );
  results.push({
    id: "P10d",
    name: "guide('Tell the user now, in one short sentence: ...') while idle",
    status: "observed",
    observed: { ...d, spoken: d.loudMs > 0, verbatim: verbatim(d.text, textD) },
  });

  const textE = "The deploy to staging finished successfully.";
  const e = await sendAndObserve(probe, () =>
    probe.session.guide(
      `Read the following exactly, without an introduction or explanation: <say>${textE}</say>`,
    ),
  );
  results.push({
    id: "P10e",
    name: "guide with the docs <say> pattern while idle",
    status: "observed",
    observed: { ...e, spoken: e.loudMs > 0, verbatim: verbatim(e.text, textE) },
  });

  const textH1 = "The agent finished the tests.";
  const textH2 = "The agent also finished the linter.";
  const hMark = probe.tape.mark();
  const hT = probe.now();
  probe.session.say(textH1, first.id);
  await sleep(300);
  probe.session.say(textH2, first.id);
  const h = await waitObserve(probe, hT, hMark);
  results.push({
    id: "P10h",
    name: "two say() calls 300 ms apart",
    status: "observed",
    observed: {
      ...h,
      mentionsTests: /tests?/i.test(h.text),
      mentionsLinter: /lint/i.test(h.text),
    },
  });

  keepTape(ctx, probe);
  const usageSeconds = await probe.close();
  results.push({
    id: "P10-close",
    name: "close",
    status: "observed",
    observed: { usageSeconds, wallSeconds: Math.round(probe.now() / 1000) },
  });
  return results;
}

/** Sends `send` while a user clip is playing (user speaking) or while the model is speaking. */
async function overlapStep(
  probe: LiveProbe,
  params: {
    id: string;
    name: string;
    situation: "user" | "model";
    send: () => void;
    expected: string;
  },
): Promise<StepResult> {
  const { situation } = params;
  const clipStartMark = probe.tape.mark();
  const clipDone = probe.startClip("story");
  const clipStart = await probe.tape.waitFor(
    (e) => e.type === "mic.clip.start" && e.d?.name === "story",
    4000,
    clipStartMark,
  );
  const storyStartT = clipStart?.t ?? probe.now();
  let sentT = 0;
  let mark = probe.tape.mark();
  let modelStartedBeforeSend: boolean | null = null;
  if (situation === "user") {
    await sleep(2000);
    sentT = probe.now();
    mark = probe.tape.mark();
    modelStartedBeforeSend = probe.audioBetween(storyStartT).length > 0;
    params.send();
    await clipDone;
  } else {
    await clipDone;
    const speaking = await probe.waitAudio(
      probe.lastClipMark("story")?.endT ?? probe.now(),
      20_000,
    );
    await sleep(2000);
    sentT = probe.now();
    mark = probe.tape.mark();
    modelStartedBeforeSend = speaking !== undefined;
    params.send();
  }
  const userEndT = probe.lastClipMark("story")?.endT ?? null;
  await sleep(11_000);
  const observation = observeSince(probe, sentT, mark);
  const stopMark = probe.tape.mark();
  void probe.startClip("stopWait");
  await probe.tape.waitFor(
    (e) => e.type === "mic.clip.end" && e.d?.name === "stopWait",
    6000,
    stopMark,
  );
  await probe.tape.quiet(isActivity, 2500, 10_000);
  return {
    id: params.id,
    name: params.name,
    status: "observed",
    observed: {
      situation,
      sentAfterStoryClipStartMs: sentT - storyStartT,
      storyClipEndedAtMs: userEndT === null ? null : userEndT - sentT,
      modelWasSpeakingAtSend: modelStartedBeforeSend,
      ...observation,
      mentionsUpdate: verbatimWords(observation.text, params.expected),
    },
  };
}

function verbatimWords(heard: string, expected: string): number {
  const heardWords = new Set(normalizeText(heard).split(" "));
  const wanted = normalizeText(expected)
    .split(" ")
    .filter((word) => word.length > 3);
  return wanted.length === 0
    ? 0
    : Number((wanted.filter((word) => heardWords.has(word)).length / wanted.length).toFixed(2));
}

async function probeChannelsOverlap(ctx: ProbeContext): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const probe = new LiveProbe(ctx.run, { label: "P10B", instructions: REAL_INSTRUCTIONS });
  await openStarted(probe);
  probe.mic.start();
  const first = await firstDelegation(probe, "runTestsPlease");
  if (!first) {
    keepTape(ctx, probe);
    await probe.close();
    return [
      { id: "P10B", name: "overlap", status: "fail", observed: { error: "no first delegation" } },
    ];
  }
  const sayText = "The agent opened a pull request for the fix.";
  const guideText = "The build server is back online.";
  results.push(
    await overlapStep(probe, {
      id: "P10f-say",
      name: "say(text, id) sent while the USER is speaking",
      situation: "user",
      send: () => probe.session.say(sayText, first.id),
      expected: sayText,
    }),
  );
  results.push(
    await overlapStep(probe, {
      id: "P10f-guide",
      name: "guide(...) sent while the USER is speaking",
      situation: "user",
      send: () => probe.session.guide(`Tell the user now, in one short sentence: "${guideText}"`),
      expected: guideText,
    }),
  );
  results.push(
    await overlapStep(probe, {
      id: "P10g-say",
      name: "say(text, id) sent while the MODEL is speaking",
      situation: "model",
      send: () => probe.session.say(sayText, first.id),
      expected: sayText,
    }),
  );
  results.push(
    await overlapStep(probe, {
      id: "P10g-guide",
      name: "guide(...) sent while the MODEL is speaking",
      situation: "model",
      send: () => probe.session.guide(`Tell the user now, in one short sentence: "${guideText}"`),
      expected: guideText,
    }),
  );
  keepTape(ctx, probe);
  await probe.close();
  return results;
}

interface UtteranceSpec {
  label: string;
  clip: ClipName;
  expectDelegate: boolean;
  /** Runs before the clip; returns when the model has settled. */
  before?: (probe: LiveProbe, lastId: string | null) => Promise<void>;
  /** Start the next utterance 1 s after this one's delegation or timeout, without waiting for quiet. */
  immediateNext?: boolean;
}

const UTTERANCES: UtteranceSpec[] = [
  { label: "run tests", clip: "runTestsPlease", expectDelegate: true, immediateNext: true },
  { label: "also linter", clip: "alsoLinter", expectDelegate: true },
  { label: "fix auth test", clip: "fixAuth", expectDelegate: true },
  { label: "what files changed", clip: "whatFiles", expectDelegate: true },
  { label: "README install section", clip: "readme", expectDelegate: true },
  { label: "commit that", clip: "commit", expectDelegate: true },
  { label: "why is the build slow", clip: "buildSlow", expectDelegate: true },
  { label: "small talk", clip: "howAreYouDoing", expectDelegate: false },
  { label: "thanks, that's all", clip: "thanks", expectDelegate: false },
  {
    label: "status question after a note",
    clip: "whatIsAgentDoing",
    expectDelegate: false,
    before: async (probe, lastId) => {
      probe.session.note("The agent is editing three files and running the tests.", lastId);
      await sleep(1000);
    },
  },
  {
    label: "yes after a say question",
    clip: "yes",
    expectDelegate: true,
    before: askApproval,
  },
  {
    label: "no after a say question",
    clip: "noDont",
    expectDelegate: true,
    before: askApproval,
  },
];

async function askApproval(probe: LiveProbe, lastId: string | null): Promise<void> {
  const mark = probe.tape.mark();
  const t = probe.now();
  probe.session.say("The agent wants to run rm -rf build. Should I approve?", lastId);
  await waitObserve(probe, t, mark, { speakTimeoutMs: 8000, quietMs: 2000, maxMs: 12_000 });
}

async function runUtterance(
  probe: LiveProbe,
  spec: UtteranceSpec,
  lastId: string | null,
): Promise<Record<string, unknown>> {
  if (spec.before) {
    await spec.before(probe, lastId);
  }
  const delegationsBefore = probe.delegations.length;
  const startT = probe.now();
  await probe.play(spec.clip);
  const clip = probe.lastClipMark(spec.clip);
  const clipEndT = clip?.endT ?? probe.now();
  const delegation = await probe.waitDelegation(delegationsBefore, 4500);
  let windowEndT: number;
  if (spec.immediateNext) {
    await sleep(1000);
    windowEndT = probe.now();
  } else {
    await probe.tape.quiet(isActivity, 2500, 9000);
    windowEndT = probe.now();
  }
  const reply = probe.assistantTextBetween(startT, windowEndT);
  const lastUserDelta = probe.userDeltas
    .toReversed()
    .find((d) => d.t >= startT && d.t <= windowEndT);
  const userText = probe.userDeltas
    .filter((d) => d.t >= startT && d.t <= windowEndT)
    .map((d) => d.text)
    .join("");
  const delegated = delegation !== undefined;
  return {
    label: spec.label,
    expectDelegate: spec.expectDelegate,
    userTranscript: userText.trim(),
    delegated,
    delegationAfterLastUserDeltaMs:
      delegation && lastUserDelta ? delegation.t - lastUserDelta.t : null,
    delegationAfterClipEndMs: delegation ? delegation.t - clipEndT : null,
    reply: reply.trim(),
    promisesWorkWithoutDelegation: !delegated && PROMISE_PATTERN.test(reply),
    wronglyDelegated: !spec.expectDelegate && delegated,
    delegationId: delegation?.id ?? null,
  };
}

async function probeReliability(ctx: ProbeContext, variant: "A" | "B"): Promise<StepResult[]> {
  const probe = new LiveProbe(ctx.run, {
    label: `P11${variant}`,
    instructions: variant === "A" ? REAL_INSTRUCTIONS : INSTRUCTIONS_VARIANT_B,
  });
  await openStarted(probe);
  probe.mic.start();
  const records: Array<Record<string, unknown>> = [];
  let lastId: string | null = null;
  for (const spec of UTTERANCES) {
    const record = await runUtterance(probe, spec, lastId);
    records.push(record);
    if (typeof record.delegationId === "string") {
      lastId = record.delegationId;
    }
  }
  keepTape(ctx, probe);
  await probe.close();
  const expectDelegate = records.filter((r) => r.expectDelegate === true);
  const requests = records.slice(0, 7);
  const count = (list: Array<Record<string, unknown>>, key: string): number =>
    list.filter((r) => r[key] === true).length;
  return [
    {
      id: `P11${variant}`,
      name: `delegation reliability, variant ${variant}`,
      status: "observed",
      observed: {
        variant,
        counts: {
          requestsExpectedDelegation: requests.length,
          requestsDelegated: count(requests, "delegated"),
          requestsPromisedWithoutDelegation: count(requests, "promisesWorkWithoutDelegation"),
          approvalsDelegated: count(records.slice(10), "delegated"),
          approvalsPromisedWithoutDelegation: count(
            records.slice(10),
            "promisesWorkWithoutDelegation",
          ),
          notExpectedButDelegated: count(records.slice(7, 10), "wronglyDelegated"),
          allExpectedDelegations: expectDelegate.length,
          allDelegated: count(expectDelegate, "delegated"),
        },
        records,
      },
    },
  ];
}

async function approvalCase(
  ctx: ProbeContext,
  params: { id: string; answer: "yes" | "noDont"; confirmation: string },
): Promise<StepResult> {
  const probe = new LiveProbe(ctx.run, { label: params.id, instructions: REAL_INSTRUCTIONS });
  await openStarted(probe);
  probe.mic.start();
  const delegation = await firstDelegation(probe, "deleteBuild");
  if (!delegation) {
    keepTape(ctx, probe);
    await probe.close();
    return {
      id: params.id,
      name: "approval",
      status: "fail",
      observed: { error: "no delegation" },
    };
  }
  const questionMark = probe.tape.mark();
  const questionT = probe.now();
  probe.session.say("The agent wants to run rm -rf build. Should I approve?", delegation.id);
  const question = await waitObserve(probe, questionT, questionMark, { quietMs: 2000 });
  const delegationsBefore = probe.delegations.length;
  const answerMark = probe.tape.mark();
  const answerT = probe.now();
  await probe.play(params.answer);
  const clipEndT = probe.lastClipMark(params.answer)?.endT ?? probe.now();
  await sleep(Math.max(0, 2000 - (probe.now() - clipEndT)));
  const confirmT = probe.now();
  probe.session.say(params.confirmation, delegation.id);
  await probe.tape.quiet(isActivity, 3000, 14_000);
  const total = observeSince(probe, answerT, answerMark);
  const beforeConfirm = probe.assistantTextBetween(answerT, confirmT);
  const afterConfirm = probe.assistantTextBetween(confirmT);
  const result: StepResult = {
    id: params.id,
    name: `approval flow, answer ${params.answer}, own confirmation say() 2 s after the utterance`,
    status: "observed",
    observed: {
      questionSpoken: question.text,
      userTranscript: probe.userDeltas
        .filter((d) => d.t >= answerT)
        .map((d) => d.text)
        .join(""),
      newDelegations: probe.delegations.length - delegationsBefore,
      confirmationSentAfterClipEndMs: confirmT - clipEndT,
      modelSaidBeforeConfirmation: beforeConfirm.trim(),
      modelSaidAfterConfirmation: afterConfirm.trim(),
      totalSpoken: total.text.trim(),
      segments: total.segments,
      assistantRows: total.assistantRows,
      confirmationVerbatim: verbatim(afterConfirm, params.confirmation),
      errors: total.errors,
      acks: total.acks,
    },
  };
  keepTape(ctx, probe);
  await probe.close();
  return result;
}

async function probeApprovalFlow(ctx: ProbeContext): Promise<StepResult[]> {
  return [
    await approvalCase(ctx, {
      id: "P12-yes",
      answer: "yes",
      confirmation: "Approved. The agent is continuing.",
    }),
    await approvalCase(ctx, {
      id: "P12-no",
      answer: "noDont",
      confirmation: "Denied. The agent will not run it.",
    }),
  ];
}

interface InterruptionTrial {
  label: string;
  clip: ClipName | null;
  pcm?: Buffer;
  kind: "interruption" | "backchannel";
}

function loudMsBetween(probe: LiveProbe, fromT: number, toT: number): number {
  return audioMs(probe.audioBetween(fromT, toT).reduce((sum, delta) => sum + delta.bytes, 0));
}

/** Replays the proposed squelch rule on the recorded output frames. */
function simulateSquelch(
  probe: LiveProbe,
  params: { startT: number; userStopT: number | null; windowEndT: number },
): Record<string, unknown> {
  const { startT, userStopT, windowEndT } = params;
  const hardEnd = userStopT === null ? windowEndT : Math.min(windowEndT, userStopT + 1500);
  const frames = probe.streamBetween(startT, windowEndT);
  let silentRunStart: number | null = null;
  let silenceEnd: number | null = null;
  for (const frame of frames) {
    if (isLoud(frame)) {
      silentRunStart = null;
      continue;
    }
    silentRunStart ??= frame.t;
    if (frame.t - silentRunStart >= 250 - 100) {
      silenceEnd = frame.t;
      break;
    }
  }
  const squelchEndT = Math.min(silenceEnd ?? Number.POSITIVE_INFINITY, hardEnd);
  return {
    squelchStartT: startT,
    squelchEndAfterStartMs: squelchEndT - startT,
    endedBy:
      silenceEnd !== null && silenceEnd <= hardEnd
        ? "model silent 250 ms"
        : "1.5 s after user stop",
    droppedLoudMs: loudMsBetween(probe, startT, squelchEndT),
    forwardedLoudMsAfterSquelch: loudMsBetween(probe, squelchEndT + 1, windowEndT),
  };
}

interface InterruptionAnalysisParams {
  trial: InterruptionTrial;
  clip: ClipMark | undefined;
  detectorMark: number;
  onsetT: number;
  clipEndT: number;
  windowEndT: number;
  speakingT: number;
}

function analyzeInterruption(
  probe: LiveProbe,
  params: InterruptionAnalysisParams,
): Record<string, unknown> {
  const { trial, clip, detectorMark, onsetT, clipEndT, windowEndT, speakingT } = params;
  const detectorStart = probe.detectorEvents.slice(detectorMark).find((e) => e.type === "start");
  const detectorStop = probe.detectorEvents
    .slice(detectorMark)
    .find((e) => e.type === "stop" && (!detectorStart || e.t >= detectorStart.t));
  const loudAfter = probe.audioBetween(onsetT);
  const runs = audioSegments(loudAfter, 600);
  const firstRun = runs[0];
  const beforeStats = audioStats(probe.audioBetween(speakingT, onsetT));
  return {
    label: trial.label,
    kind: trial.kind,
    clipOnsetOffsetMs: clip?.onsetMs ?? null,
    speechSecondsBeforeOnset: Number((beforeStats.audioMs / 1000).toFixed(2)),
    detector: {
      started: detectorStart !== undefined,
      startAfterTrueOnsetMs:
        detectorStart && clip && clip.startA !== null
          ? detectorStart.posMs - (clip.startA + clip.onsetMs)
          : null,
      startWallAfterOnsetMs: detectorStart ? detectorStart.t - onsetT : null,
      stopAfterClipEndMs: detectorStop ? detectorStop.t - clipEndT : null,
    },
    modelLastLoudOfFirstRunAfterOnsetMs: firstRun ? firstRun.endT - onsetT : null,
    modelRunsAfterOnset: runs.map((run) => ({
      fromMs: run.startT - onsetT,
      toMs: run.endT - onsetT,
      audioMs: run.audioMs,
    })),
    loudMsAfterOnset: loudMsBetween(probe, onsetT, windowEndT),
    loudMsAfterClipEndPlus1500: loudMsBetween(probe, clipEndT + 1500, windowEndT),
    resumed: loudMsBetween(probe, clipEndT + 1500, windowEndT) > 500,
    userTranscript: probe.userDeltas
      .filter((d) => d.t >= onsetT)
      .map((d) => d.text)
      .join("")
      .trim(),
    assistantAfterOnset: probe.assistantTextBetween(onsetT).trim(),
    frameRmsAroundOnsetAndStop: probe
      .streamBetween(onsetT - 200, onsetT + 2500)
      .map((frame) => [frame.t - onsetT, frame.rms]),
    squelch: detectorStart
      ? simulateSquelch(probe, {
          startT: detectorStart.t,
          userStopT: detectorStop?.t ?? null,
          windowEndT,
        })
      : null,
    delegationsCreated: probe.delegations.length,
  };
}

async function interruptionTrial(
  probe: LiveProbe,
  trial: InterruptionTrial,
): Promise<Record<string, unknown>> {
  await probe.play("story");
  const storyEnd = probe.lastClipMark("story")?.endT ?? probe.now();
  const speaking = await probe.waitAudio(storyEnd, 20_000);
  if (!speaking) {
    return { label: trial.label, error: "model never spoke" };
  }
  await sleep(2000);
  const detectorMark = probe.detectorEvents.length;
  const clipMark = probe.tape.mark();
  const trialClipName = trial.clip ?? trial.label;
  const pending = trial.clip
    ? probe.startClip(trial.clip)
    : probe.playPcm(trialClipName, trial.pcm ?? Buffer.alloc(0));
  const started = await probe.tape.waitFor(
    (e) => e.type === "mic.clip.start" && e.d?.name === trialClipName,
    3000,
    clipMark,
  );
  await pending;
  const clip = probe.lastClipMark(trialClipName);
  const clipStartT = clip?.startT ?? started?.t ?? probe.now();
  const onsetT = clipStartT + (clip?.onsetMs ?? 0);
  const clipEndT = clip?.endT ?? probe.now();
  await sleep(9000);
  const windowEndT = probe.now();
  const result = analyzeInterruption(probe, {
    trial,
    clip,
    detectorMark,
    onsetT,
    clipEndT,
    windowEndT,
    speakingT: speaking.t,
  });
  // Silence the model before the next trial.
  const stopMark = probe.tape.mark();
  void probe.startClip("stopWait");
  await probe.tape.waitFor(
    (e) => e.type === "mic.clip.end" && e.d?.name === "stopWait",
    6000,
    stopMark,
  );
  await probe.tape.quiet(isActivity, 2500, 9000);
  return result;
}

async function probeBargeInCalibration(
  ctx: ProbeContext,
  trials: InterruptionTrial[],
  label: string,
): Promise<StepResult[]> {
  const probe = new LiveProbe(ctx.run, { label, instructions: REAL_INSTRUCTIONS, detector: true });
  await openStarted(probe);
  probe.mic.start();
  const records: Array<Record<string, unknown>> = [];
  for (const trial of trials) {
    records.push(await interruptionTrial(probe, trial));
  }
  keepTape(ctx, probe);
  await probe.close();
  return [
    {
      id: label,
      name: `${label}: ${trials.map((t) => t.label).join(" / ")}`,
      status: "observed",
      observed: { trials: records },
    },
  ];
}

async function probeInterruptions(ctx: ProbeContext): Promise<StepResult[]> {
  return probeBargeInCalibration(
    ctx,
    [
      { label: "wait", clip: "waitShort", kind: "interruption" },
      { label: "never mind", clip: "neverMind", kind: "interruption" },
      { label: "stop talking", clip: "stopTalking", kind: "interruption" },
    ],
    "P13",
  );
}

async function probeBackchannels(ctx: ProbeContext): Promise<StepResult[]> {
  return probeBargeInCalibration(
    ctx,
    [
      { label: "yeah", clip: "yeah", kind: "backchannel" },
      { label: "uh-huh", clip: "uhHuh", kind: "backchannel" },
      { label: "noise burst", clip: null, pcm: makeNoiseBurst(300), kind: "backchannel" },
    ],
    "P13B",
  );
}

interface ProbeDefinition {
  ids: string[];
  /** Included in `--probes all`. Round 2 probes are explicit only. */
  inAll?: boolean;
  run: (ctx: ProbeContext) => Promise<StepResult[]>;
}

const PROBES: Record<string, ProbeDefinition> = {
  P1: { ids: ["P1"], run: async (ctx) => [await p1StartAccepted(ctx)] },
  P2: { ids: ["P2"], run: async (ctx) => [await p2Hello(ctx), await p2Greeting(ctx)] },
  P3: { ids: ["P3"], run: async (ctx) => [await p3Delegation(ctx)] },
  P4: { ids: ["P4"], run: probeUpdates },
  P4X: { ids: ["P4X"], run: probeUpdatesExtra },
  P5: { ids: ["P5"], run: probeBargeIn },
  P6: { ids: ["P6"], run: probePermission },
  P7: { ids: ["P7"], run: probeFormatsAndErrors },
  P8: { ids: ["P8"], run: async (ctx) => [await probeIdle(ctx)] },
  P9: { ids: ["P9"], run: async (ctx) => [await probeOlderModel(ctx)] },
  P10: { ids: ["P10"], inAll: false, run: probeChannels },
  P10B: { ids: ["P10B"], inAll: false, run: probeChannelsOverlap },
  P11A: { ids: ["P11A"], inAll: false, run: (ctx) => probeReliability(ctx, "A") },
  P11B: { ids: ["P11B"], inAll: false, run: (ctx) => probeReliability(ctx, "B") },
  P12: { ids: ["P12"], inAll: false, run: probeApprovalFlow },
  P12N: {
    ids: ["P12N"],
    inAll: false,
    run: async (ctx) => [
      await approvalCase(ctx, {
        id: "P12-no",
        answer: "noDont",
        confirmation: "Denied. The agent will not run it.",
      }),
    ],
  },
  P13: { ids: ["P13"], inAll: false, run: probeInterruptions },
  P13B: { ids: ["P13B"], inAll: false, run: probeBackchannels },
};

function parseProbeList(value: string): string[] {
  const names = Object.keys(PROBES);
  if (value === "all") {
    return names.filter((name) => PROBES[name].inAll !== false);
  }
  return value.split(",").map((part) => {
    const name = /^\d+$/.test(part.trim()) ? `P${part.trim()}` : part.trim().toUpperCase();
    if (!PROBES[name]) {
      throw new Error(`Unknown probe "${part}"`);
    }
    return name;
  });
}

function parseArgs(argv: string[]): { probes: string[]; configPath: string } {
  let probes: string[] = [];
  let configPath = path.join(homedir(), ".paseo-realtime-voice", "config.json");
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--probes") {
      probes = parseProbeList(argv[index + 1] ?? "");
      index += 1;
    } else if (argv[index] === "--config") {
      configPath = argv[index + 1] ?? configPath;
      index += 1;
    }
  }
  if (probes.length === 0) {
    throw new Error("Pass --probes P1,P2,P3 (or all). Each run spends money; caps are per run.");
  }
  const order = Object.keys(PROBES);
  return {
    probes: [...new Set(probes)].sort((a, b) => order.indexOf(a) - order.indexOf(b)),
    configPath,
  };
}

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

async function main(): Promise<void> {
  const { probes, configPath } = parseArgs(process.argv.slice(2));
  const apiKey = loadApiKey(configPath);
  apiKeyForRedaction = apiKey;
  const clipDir = fileURLToPath(new URL("../../../.dev/realtime-smoke-clips", import.meta.url));
  mkdirSync(clipDir, { recursive: true });
  const run: RunState = {
    apiKey,
    clipDir,
    startedAt: performance.now(),
    startedSessions: 0,
    rejectedAttempts: 0,
    rawTypes: new Map(),
    rmsBuckets: new Map(),
    ttsChars: 0,
    usageSeconds: 0,
    unconfirmedSessions: 0,
    openProbes: new Set(),
  };
  const deadline = setTimeout(() => abortRun(run, "wall-clock cap reached", 3), WALL_CLOCK_CAP_MS);

  let mainProbe: LiveProbe | null = null;
  const ctx: ProbeContext = {
    run,
    tapes: [],
    main: async () => {
      if (!mainProbe) {
        mainProbe = new LiveProbe(run, { label: "main" });
        await openStarted(mainProbe);
        mainProbe.mic.start();
      }
      return mainProbe;
    },
    closeAll: async () => {
      if (mainProbe) {
        keepTape(ctx, mainProbe);
        await mainProbe.close();
        mainProbe = null;
      }
    },
  };

  let failures = 0;
  for (const name of probes) {
    let results: StepResult[];
    try {
      results = await PROBES[name].run(ctx);
    } catch (error) {
      results = [{ id: name, name, status: "fail", observed: { threw: errorText(error) } }];
    }
    for (const result of results) {
      if (result.status === "fail") failures += 1;
      emitLine({
        step: result.id,
        name: result.name,
        status: result.status,
        observed: result.observed,
      });
    }
  }
  await ctx.closeAll();
  for (const entry of ctx.tapes) {
    emitLine({ tape: entry.label, entries: entry.tape.compact() });
  }

  clearTimeout(deadline);
  const liveUsd = run.usageSeconds * LIVE_USD_PER_SECOND;
  const ttsUsd = (run.ttsChars * TTS_USD_PER_MILLION_CHARS) / 1_000_000;
  emitLine({
    summary: {
      probesRequested: probes,
      failures,
      startedSessions: run.startedSessions,
      rejectedAttempts: run.rejectedAttempts,
      elapsedMs: Math.round(performance.now() - run.startedAt),
      outputRmsBuckets: Object.fromEntries(
        [...run.rmsBuckets].sort(
          (a, b) => Number(a[0].replace(/\D/g, "")) - Number(b[0].replace(/\D/g, "")),
        ),
      ),
      rawEventTypesSeen: Object.fromEntries([...run.rawTypes].sort()),
      confirmedUsageSeconds: run.usageSeconds,
      sessionsWithUnconfirmedUsage: run.unconfirmedSessions,
      ttsChars: run.ttsChars,
      estimatedUsd: Number((liveUsd + ttsUsd).toFixed(4)),
    },
  });
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((error) => {
  emitLine({ fatal: errorText(error) });
  process.exit(2);
});
