// Offline analysis of a `live-daemon-smoke.ts --record <dir>` capture. Free: no network.
// Run: npx tsx packages/server/scripts/live-audio-analysis.ts <dir> [--jitter-ms 60] [--pacer <OutputPacerOptions JSON>] [--timeline]
// Reports, for the forwarded stream as captured and for a deterministic replay of the vendor frames
// (arrival times as recorded) through OutputSpeechGate + OutputPacer: chunk sizes, the energy at
// chunk boundaries, and the client queue depth a back-to-back player would have at each arrival.
// The captured stream is mapped to vendor positions through the replay, so after a barge-in in the
// capture its boundary and contiguity figures are approximate.
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  OutputPacer,
  type PacedAudioChunk,
} from "../src/server/session/voice/realtime/output-pacer.js";
import { OutputSpeechGate } from "../src/server/session/voice/realtime/output-speech-gate.js";
import { ManualClock } from "../src/server/session/voice/realtime/test-utils/manual-clock.js";

const BYTES_PER_MS = 48;
/** Boundary energy is the rms of the vendor audio in the 10 ms centred on the cut (pre-fade). */
const EDGE_MS = 10;
const LOUD_EDGE_RMS = 300;
const QUIET_EDGE_RMS = 50;

interface IndexEntry {
  t: number;
  offset: number;
  bytes: number;
  groupId?: string;
  chunkIndex?: number;
  isLast?: boolean;
}

interface Chunk {
  t: number;
  groupId: string;
  isLast: boolean;
  pcm: Buffer;
}

/** Maps a byte offset in the gate's forwarded stream to its offset in the vendor stream. */
type SourceMap = (forwardedOffset: number) => number;

const MARKER_BYTES = 10 * BYTES_PER_MS;

function isMarker(chunk: Chunk): boolean {
  return chunk.isLast && chunk.pcm.length === MARKER_BYTES && chunk.pcm.every((byte) => byte === 0);
}

function readIndex(file: string): IndexEntry[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as IndexEntry);
}

function rms(pcm: Buffer): number {
  const samples = pcm.length >> 1;
  if (samples === 0) return 0;
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const value = pcm.readInt16LE(index * 2);
    sum += value * value;
  }
  return Math.sqrt(sum / samples);
}

function quantile(values: number[], q: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Deterministic jitter in [0, maxMs): the same capture always yields the same numbers. */
function jitter(index: number, maxMs: number): number {
  const x = Math.sin(index * 12.9898) * 43758.5453;
  return (x - Math.floor(x)) * maxMs;
}

function analyse(
  label: string,
  chunks: Chunk[],
  jitterMs: number,
  sourceOf: SourceMap,
  vendorPcm: Buffer,
): Record<string, unknown> {
  const durations = chunks.map((chunk) => chunk.pcm.length / BYTES_PER_MS);
  const edgeBytes = EDGE_MS * BYTES_PER_MS;
  const timeline: string[] = [];
  const edges: number[] = [];
  const jumps: number[] = [];
  const margins: number[] = [];
  let dropouts = 0;
  let dropoutMs = 0;
  let pauseUnderruns = 0;
  let groups = 0;
  let speechMs = 0;
  let playEnd = Number.NEGATIVE_INFINITY;
  let forwardedOffset = 0;
  let previousSourceEnd = -1;
  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const arrival = chunk.t + jitter(index, jitterMs);
    const previous = chunks[index - 1];
    const sameGroup = previous !== undefined && previous.groupId === chunk.groupId;
    const ms = chunk.pcm.length / BYTES_PER_MS;
    const marker = isMarker(chunk);
    const sourceStart = marker ? -1 : sourceOf(forwardedOffset);
    const contiguous = !marker && sourceStart === previousSourceEnd;
    if (!marker) {
      forwardedOffset += chunk.pcm.length;
      previousSourceEnd = sourceOf(forwardedOffset - 2) + 2;
    }
    speechMs += ms;
    if (!sameGroup) {
      groups += 1;
      playEnd = Math.max(arrival, playEnd) + ms;
      continue;
    }
    const margin = playEnd - arrival;
    timeline.push(
      `${Math.round(arrival - chunks[0].t)}:${Math.round(ms)}:${Math.round(margin)}${contiguous ? "" : "p"}`,
    );
    if (contiguous) {
      margins.push(margin);
    }
    if (margin < 0 && contiguous) {
      dropouts += 1;
      dropoutMs += -margin;
    } else if (margin < 0) {
      pauseUnderruns += 1;
    }
    playEnd = Math.max(playEnd, arrival) + ms;
    if (contiguous && sourceStart >= edgeBytes / 2) {
      edges.push(rms(vendorPcm.subarray(sourceStart - edgeBytes / 2, sourceStart + edgeBytes / 2)));
      jumps.push(
        Math.abs(chunk.pcm.readInt16LE(0) - previous.pcm.readInt16LE(previous.pcm.length - 2)),
      );
    }
  }
  if (process.argv.includes("--timeline")) {
    process.stderr.write(`${label} arrivalMs:chunkMs:queueMs ${timeline.join(" ")}\n`);
  }
  return {
    label,
    chunks: chunks.length,
    groups,
    speechMs: Math.round(speechMs),
    boundariesPerSecond: round((edges.length / speechMs) * 1000 * 10) / 10,
    chunkMs: {
      min: round(Math.min(...durations)),
      p10: round(quantile(durations, 0.1)),
      median: round(quantile(durations, 0.5)),
      max: round(Math.max(...durations)),
      under100: durations.filter((ms) => ms < 100).length,
    },
    boundaryRms: {
      count: edges.length,
      median: round(quantile(edges, 0.5)),
      p90: round(quantile(edges, 0.9)),
      loud: edges.filter((value) => value >= LOUD_EDGE_RMS).length,
      quiet: edges.filter((value) => value < QUIET_EDGE_RMS).length,
    },
    boundarySampleJump: { median: round(quantile(jumps, 0.5)), max: Math.max(0, ...jumps) },
    clientQueueAtArrivalMs: {
      jitterMs,
      min: round(Math.min(...margins)),
      p10: round(quantile(margins, 0.1)),
      median: round(quantile(margins, 0.5)),
      under50: margins.filter((ms) => ms < 50).length,
      dropouts,
      dropoutMs: Math.round(dropoutMs),
      pauseUnderruns,
    },
  };
}

function capturedChunks(dir: string): Chunk[] {
  const pcm = readFileSync(path.join(dir, "forwarded.pcm"));
  return readIndex(path.join(dir, "chunks.jsonl")).map((entry) => ({
    t: entry.t,
    groupId: entry.groupId ?? "",
    isLast: entry.isLast ?? false,
    pcm: pcm.subarray(entry.offset, entry.offset + entry.bytes),
  }));
}

interface Replay {
  chunks: Chunk[];
  /** Maps the pacer's input stream (forwarded frames plus put-back silence) to the vendor stream. */
  sourceOf: SourceMap;
  inputBytes: number;
}

/**
 * Replays the vendor frames at their recorded arrival times through a fresh gate and pacer,
 * mirroring LiveVoiceSession.onModelAudio without barge-in. Put-back silence maps to the dropped
 * vendor frames it stands in for.
 */
function replay(
  dir: string,
  pacerOptions: Record<string, number>,
  putBackSilence: boolean,
): Replay {
  const pcm = readFileSync(path.join(dir, "vendor.pcm"));
  const frames = readIndex(path.join(dir, "vendor.jsonl"));
  const clock = new ManualClock(frames[0]?.t ?? 0);
  const gate = new OutputSpeechGate({ clock });
  const frameBytes = 100 * BYTES_PER_MS;
  const chunks: Chunk[] = [];
  const segments: Array<{ input: number; vendor: number; bytes: number }> = [];
  let groupCounter = 0;
  const pacer = new OutputPacer({
    clock,
    createGroupId: () => `r${++groupCounter}`,
    sink: (chunk: PacedAudioChunk) =>
      chunks.push({ t: clock.now(), groupId: chunk.groupId, isLast: chunk.isLast, pcm: chunk.pcm }),
    ...pacerOptions,
  });
  let input = 0;
  let droppedSeen = 0;
  for (const frame of frames) {
    clock.advance(Math.max(0, frame.t - clock.now()));
    const out = gate.process(pcm.subarray(frame.offset, frame.offset + frame.bytes));
    if (out.length === 0) continue;
    const end = Math.floor((frame.offset + frame.bytes) / frameBytes) * frameBytes;
    const firstVendor = end - out.length * frameBytes;
    if (putBackSilence) {
      const before = pacer.pendingMs;
      pacer.pushSilence(gate.droppedMs - droppedSeen);
      const inserted = Math.round((pacer.pendingMs - before) * BYTES_PER_MS);
      if (inserted > 0) {
        segments.push({ input, vendor: firstVendor - inserted, bytes: inserted });
        input += inserted;
      }
    }
    droppedSeen = gate.droppedMs;
    out.forEach((forwarded, index) => {
      segments.push({ input, vendor: firstVendor + index * frameBytes, bytes: forwarded.length });
      input += forwarded.length;
      pacer.push(forwarded);
    });
  }
  clock.advance(5000);
  pacer.dispose();
  const sourceOf: SourceMap = (offset) => {
    const segment = segments.find(
      (item) => offset >= item.input && offset < item.input + item.bytes,
    );
    return segment === undefined ? Number.NaN : segment.vendor + (offset - segment.input);
  };
  return { chunks, sourceOf, inputBytes: input };
}

function vendorArrival(dir: string): Record<string, unknown> {
  const frames = readIndex(path.join(dir, "vendor.jsonl"));
  const first = frames[0];
  let audioMs = 0;
  let maxLead = Number.NEGATIVE_INFINITY;
  let maxLag = Number.NEGATIVE_INFINITY;
  const gaps: number[] = [];
  for (let index = 0; index < frames.length; index += 1) {
    audioMs += frames[index].bytes / BYTES_PER_MS;
    const elapsed = frames[index].t - first.t;
    maxLead = Math.max(maxLead, audioMs - elapsed - 100);
    maxLag = Math.max(maxLag, elapsed - audioMs + 100);
    if (index > 0) gaps.push(frames[index].t - frames[index - 1].t);
  }
  return {
    frames: frames.length,
    audioMs: Math.round(audioMs),
    wallMs: frames.at(-1)!.t - first.t,
    interArrivalMs: {
      p10: quantile(gaps, 0.1),
      median: quantile(gaps, 0.5),
      p99: quantile(gaps, 0.99),
      max: Math.max(...gaps),
    },
    maxLeadOverRealTimeMs: Math.round(maxLead),
    maxLagBehindRealTimeMs: Math.round(maxLag),
  };
}

function main(): void {
  const dir = process.argv[2];
  if (!dir)
    throw new Error("usage: live-audio-analysis.ts <record dir> [--jitter-ms N] [--pacer JSON]");
  const jitterIndex = process.argv.indexOf("--jitter-ms");
  const jitterMs = jitterIndex > 0 ? Number(process.argv[jitterIndex + 1]) : 0;
  const pacerIndex = process.argv.indexOf("--pacer");
  const pacerOptions =
    pacerIndex > 0 ? (JSON.parse(process.argv[pacerIndex + 1]) as Record<string, number>) : {};
  const vendorPcm = readFileSync(path.join(dir, "vendor.pcm"));
  const replayed = replay(dir, pacerOptions, true);
  const gateOnly = replay(dir, pacerOptions, false);
  const captured = capturedChunks(dir);
  const capturedBytes = captured
    .filter((chunk) => !isMarker(chunk))
    .reduce((sum, chunk) => sum + chunk.pcm.length, 0);
  // A capture of a daemon without put-back silence forwards exactly the gate's frames.
  const capturedMap = capturedBytes === gateOnly.inputBytes ? gateOnly.sourceOf : replayed.sourceOf;
  const report = {
    vendor: vendorArrival(dir),
    captured: analyse("captured", captured, jitterMs, capturedMap, vendorPcm),
    replay: analyse(
      `replay ${JSON.stringify(pacerOptions)}`,
      replayed.chunks,
      jitterMs,
      replayed.sourceOf,
      vendorPcm,
    ),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

main();
