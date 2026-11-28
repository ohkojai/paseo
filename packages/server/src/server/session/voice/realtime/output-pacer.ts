import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";

export const OUTPUT_SAMPLE_RATE_HZ = 24000;
/**
 * Audio a group accumulates before its first release. GPT-Live delivers at exactly 1.0x and never
 * ahead, so this start-up delay is the only client buffer the group ever gets; it must exceed
 * `DEFAULT_PACER_MAX_CHUNK_MS` plus one 100 ms frame by the vendor stalls it should absorb
 * (200-350 ms seen mid-speech). Costs this much first-audio latency per group.
 */
export const DEFAULT_PACER_PREBUFFER_MS = 1000;
/** A chunk ends at the first quiet 10 ms window in [min, max] from its start, else the quietest. */
export const DEFAULT_PACER_MIN_CHUNK_MS = 300;
export const DEFAULT_PACER_MAX_CHUNK_MS = 600;
/** A window at or below this rms counts as a pause between words: cut there at once. */
export const DEFAULT_PACER_QUIET_CUT_RMS = 30;
/** Cap on released-but-unplayed audio; binds only when audio arrives faster than real time. */
export const DEFAULT_PACER_LEAD_MS = 1200;
export const DEFAULT_PACER_GROUP_GAP_MS = 700;
export const DEFAULT_PACER_BURST_END_MS = 500;
export const DEFAULT_PACER_ACK_GRACE_MS = 3000;
export const DEFAULT_MODEL_SPEAKING_THRESHOLD_MS = 500;
/** Length of the silent chunk that closes a group when no audio is left to carry `isLast`. */
export const PACER_GROUP_END_MARKER_MS = 10;
export const PACER_CUT_WINDOW_MS = 10;
/** Half-cosine fade applied to both ends of every chunk, so a client gap at a cut cannot click. */
export const PACER_EDGE_FADE_MS = 5;

/** PCM16 mono bytes per millisecond. */
export const OUTPUT_BYTES_PER_MS = (OUTPUT_SAMPLE_RATE_HZ * 2) / 1000;
const BYTES_PER_MS = OUTPUT_BYTES_PER_MS;
/**
 * Chunk lengths are whole multiples of 3 samples: the stock app resamples every chunk on its own
 * from 24 kHz to 16 kHz (3:2), and any other length drops or shifts a sample at each boundary.
 */
const CUT_ALIGN_BYTES = 6;
const WINDOW_BYTES = PACER_CUT_WINDOW_MS * BYTES_PER_MS;
const WINDOW_HOP_BYTES = WINDOW_BYTES / 2;
const FADE_SAMPLES = (PACER_EDGE_FADE_MS * BYTES_PER_MS) / 2;

export interface PacedAudioChunk {
  /** `${groupId}:${chunkIndex}`; the client acknowledges this id once the chunk has played. */
  id: string;
  groupId: string;
  chunkIndex: number;
  pcm: Buffer;
  /** The client retires a group only when it sees its `isLast` chunk. */
  isLast: boolean;
  /** Released audio the client had not yet played (by the pacer's model) before this chunk. */
  leadMs: number;
}

export interface OutputPacerOptions {
  /** Receives chunks synchronously and must not throw. */
  sink: (chunk: PacedAudioChunk) => void;
  clock?: GuardClock;
  createGroupId?: () => string;
  leadMs?: number;
  prebufferMs?: number;
  minChunkMs?: number;
  maxChunkMs?: number;
  quietCutRms?: number;
  groupGapMs?: number;
  burstEndMs?: number;
  /** How long past its expected end an unacknowledged chunk still counts as unacked. */
  ackGraceMs?: number;
}

interface OpenGroup {
  id: string;
  nextIndex: number;
}

interface ReleasedAudio {
  pcm: Buffer;
  startAt: number;
  endAt: number;
}

function alignDown(bytes: number): number {
  return bytes - (bytes % CUT_ALIGN_BYTES);
}

function windowRms(pcm: Buffer, offset: number): number {
  let sumSquares = 0;
  for (let index = offset; index < offset + WINDOW_BYTES; index += 2) {
    const sample = pcm.readInt16LE(index);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / (WINDOW_BYTES / 2));
}

function withEdgeFades(pcm: Buffer): Buffer {
  const out = Buffer.from(pcm);
  const samples = out.length >> 1;
  const fade = Math.min(FADE_SAMPLES, samples >> 1);
  for (let index = 0; index < fade; index += 1) {
    const gain = 0.5 - 0.5 * Math.cos((Math.PI * (index + 0.5)) / fade);
    const head = index * 2;
    const tail = (samples - 1 - index) * 2;
    out.writeInt16LE(Math.round(out.readInt16LE(head) * gain), head);
    out.writeInt16LE(Math.round(out.readInt16LE(tail) * gain), tail);
  }
  return out;
}

/**
 * Turns the model's assistant audio (24 kHz PCM16 mono) into chunks for the app and releases them
 * so the app never runs dry and never hears a cut mid-word.
 *
 * The app plays a voice chunk only after the previous one's timer has fired, so every chunk
 * boundary risks a short gap. The pacer therefore makes few boundaries and puts them in pauses: a
 * chunk ends at the first quiet window `minChunkMs`..`maxChunkMs` from its start (the quietest
 * one when none is quiet), both ends are faded, and lengths stay aligned to the app's resampler.
 * A group starts only after `prebufferMs` has accumulated (or its burst ended), so the next chunk
 * reaches the app before the current one finishes. Released-but-unplayed audio is capped at
 * `leadMs`, which keeps a faster-than-real-time backlog in the daemon where `dropBacklog()` can
 * discard it. `pushSilence()` puts back the quiet audio the speech gate dropped inside a pause,
 * so pauses keep their length and do not eat the app's buffer.
 *
 * Chunks of one burst of speech share a group. A group ends when no audio has arrived for
 * `burstEndMs`; its last chunk carries `isLast`. The pacer arms at most one timer, owned by the
 * injected clock, and `dispose()` cancels it.
 *
 * `hold()` stops all releases while `push()` keeps queueing; the barge-in controller holds at the
 * user's onset, when the app flushes its playback and forgets every group. So `hold()` forgets
 * unacknowledged chunks, abandons the open group without a marker (a chunk of a group the app no
 * longer knows would block its queue), and puts the audio the app had not played yet back at the
 * front of the queue. `release()` resumes from an empty app queue in a new group. `dropBacklog()`
 * works while held and leaves the hold in place.
 */
export class OutputPacer {
  private readonly sink: (chunk: PacedAudioChunk) => void;
  private readonly clock: GuardClock;
  private readonly createGroupId: () => string;
  private readonly leadMs: number;
  private readonly prebufferMs: number;
  private readonly prebufferBytes: number;
  private readonly minChunkBytes: number;
  private readonly maxChunkBytes: number;
  private readonly quietCutRms: number;
  private readonly groupGapMs: number;
  private readonly burstEndMs: number;
  private readonly ackGraceMs: number;
  private queued: Buffer = Buffer.alloc(0);
  private carryByte: number | null = null;
  private group: OpenGroup | null = null;
  private groupCounter = 0;
  private playheadEndAt = 0;
  private lastPushAt: number | null = null;
  /** When the audio waiting for the next group to start began queueing. */
  private pendingSince: number | null = null;
  private released: ReleasedAudio[] = [];
  private readonly unacked = new Map<string, number>();
  private timer: GuardTimerHandle | null = null;
  private held = false;
  private disposed = false;

  constructor(options: OutputPacerOptions) {
    this.sink = options.sink;
    this.clock = options.clock ?? systemGuardClock;
    this.createGroupId = options.createGroupId ?? (() => `pace-${++this.groupCounter}`);
    this.leadMs = options.leadMs ?? DEFAULT_PACER_LEAD_MS;
    this.prebufferMs = options.prebufferMs ?? DEFAULT_PACER_PREBUFFER_MS;
    this.prebufferBytes = this.prebufferMs * BYTES_PER_MS;
    this.minChunkBytes = alignDown(
      Math.max(WINDOW_BYTES, (options.minChunkMs ?? DEFAULT_PACER_MIN_CHUNK_MS) * BYTES_PER_MS),
    );
    this.maxChunkBytes = Math.max(
      this.minChunkBytes,
      alignDown((options.maxChunkMs ?? DEFAULT_PACER_MAX_CHUNK_MS) * BYTES_PER_MS),
    );
    this.quietCutRms = options.quietCutRms ?? DEFAULT_PACER_QUIET_CUT_RMS;
    this.groupGapMs = options.groupGapMs ?? DEFAULT_PACER_GROUP_GAP_MS;
    this.burstEndMs = options.burstEndMs ?? DEFAULT_PACER_BURST_END_MS;
    this.ackGraceMs = options.ackGraceMs ?? DEFAULT_PACER_ACK_GRACE_MS;
  }

  /** Audio received but not yet released to the sink. */
  get pendingMs(): number {
    return this.queued.length / BYTES_PER_MS;
  }

  /** Released chunks the client has not acknowledged (lost acks expire after `ackGraceMs`). */
  get unackedChunks(): number {
    const now = this.clock.now();
    for (const [id, expectedEndAt] of this.unacked) {
      if (now > expectedEndAt + this.ackGraceMs) {
        this.unacked.delete(id);
      }
    }
    return this.unacked.size;
  }

  /** Infinity before the first push. */
  get msSinceLastPush(): number {
    return this.lastPushAt === null ? Number.POSITIVE_INFINITY : this.clock.now() - this.lastPushAt;
  }

  get isHeld(): boolean {
    return this.held;
  }

  isModelSpeaking(thresholdMs: number = DEFAULT_MODEL_SPEAKING_THRESHOLD_MS): boolean {
    return this.pendingMs > 0 || this.unackedChunks > 0 || this.msSinceLastPush < thresholdMs;
  }

  push(pcm: Uint8Array): void {
    if (this.disposed || pcm.length === 0) {
      return;
    }
    let bytes = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length);
    if (this.carryByte !== null) {
      bytes = Buffer.concat([Buffer.from([this.carryByte]), bytes]);
      this.carryByte = null;
    }
    if (bytes.length % 2 === 1) {
      this.carryByte = bytes[bytes.length - 1];
      bytes = bytes.subarray(0, bytes.length - 1);
    }
    if (bytes.length === 0) {
      return;
    }
    const now = this.clock.now();
    if (
      !this.held &&
      this.group !== null &&
      this.queued.length < this.maxChunkBytes &&
      this.lastPushAt !== null &&
      now - this.lastPushAt >= this.groupGapMs
    ) {
      this.closeGroup();
    }
    if (this.group === null && this.pendingSince === null) {
      this.pendingSince = now;
    }
    this.queued = Buffer.concat([this.queued, bytes]);
    this.lastPushAt = now;
    this.pump();
  }

  /**
   * Puts back silence the speech gate dropped inside a pause, so a short pause does not eat the
   * app's lead. Ignored between groups; at most `burstEndMs`, the longest pause a group spans.
   */
  pushSilence(ms: number): void {
    if (this.disposed || ms <= 0 || (this.group === null && this.queued.length === 0)) {
      return;
    }
    const bytes = alignDown(Math.round(Math.min(ms, this.burstEndMs) * BYTES_PER_MS));
    this.queued = Buffer.concat([this.queued, Buffer.alloc(bytes)]);
  }

  /** Stops releasing; audio keeps queueing and the unplayed tail returns to the queue. */
  hold(): void {
    if (this.disposed || this.held) {
      return;
    }
    this.held = true;
    this.clearTimer();
    this.unacked.clear();
    this.group = null;
    const now = this.clock.now();
    const unplayed: Buffer[] = [];
    for (const audio of this.released) {
      if (audio.endAt <= now) {
        continue;
      }
      const playedBytes = alignDown(Math.max(0, now - audio.startAt) * BYTES_PER_MS);
      unplayed.push(audio.pcm.subarray(Math.min(playedBytes, audio.pcm.length)));
    }
    this.released = [];
    this.queued = Buffer.concat([...unplayed, this.queued]);
    this.pendingSince = this.queued.length > 0 ? now : null;
    this.playheadEndAt = now;
  }

  /** Ends a hold and resumes release with the playhead restarted at now. */
  release(): void {
    if (this.disposed || !this.held) {
      return;
    }
    this.held = false;
    this.playheadEndAt = this.clock.now();
    this.pump();
  }

  /** When an unacknowledged chunk should finish playing in real time; null when untracked. */
  expectedEndAt(chunkId: string): number | null {
    return this.unacked.get(chunkId) ?? null;
  }

  onAck(chunkId: string): boolean {
    return this.unacked.delete(chunkId);
  }

  /**
   * Discards audio not yet released and ends the open group. The client is expected to flush its
   * own playback at the same moment, so released chunks stop counting as unacknowledged.
   */
  dropBacklog(): { droppedMs: number } {
    const droppedMs = this.pendingMs;
    this.clearTimer();
    this.queued = Buffer.alloc(0);
    this.carryByte = null;
    this.pendingSince = null;
    this.released = [];
    this.unacked.clear();
    this.playheadEndAt = this.clock.now();
    if (this.group !== null) {
      this.releaseMarker();
    }
    return { droppedMs };
  }

  dispose(): void {
    this.disposed = true;
    this.held = false;
    this.clearTimer();
    this.queued = Buffer.alloc(0);
    this.carryByte = null;
    this.group = null;
    this.released = [];
    this.unacked.clear();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private burstEnded(now: number): boolean {
    return this.lastPushAt !== null && now - this.lastPushAt >= this.burstEndMs;
  }

  /** A new group starts once `prebufferMs` of audio or of waiting has accumulated. */
  private prebuffered(now: number): boolean {
    return (
      this.queued.length >= this.prebufferBytes ||
      (this.pendingSince !== null && now - this.pendingSince >= this.prebufferMs)
    );
  }

  private pump(): void {
    this.clearTimer();
    for (;;) {
      if (this.disposed || this.held) {
        return;
      }
      const now = this.clock.now();
      if (this.playheadEndAt - now >= this.leadMs) {
        break;
      }
      const ended = this.burstEnded(now);
      if (this.queued.length === 0) {
        if (ended && this.group !== null) {
          this.releaseMarker();
        }
        break;
      }
      if (this.group === null && !ended && !this.prebuffered(now)) {
        break;
      }
      const cut = this.findCut(ended);
      if (cut === null) {
        break;
      }
      this.releaseBytes(cut, ended && cut === this.queued.length);
    }
    this.schedule();
  }

  /**
   * Length of the next chunk, or null while the search range has not fully arrived. With
   * `final`, the queue is complete and its rest may form the last chunk.
   */
  private findCut(final: boolean): number | null {
    const available = this.queued.length;
    if (final && available <= this.maxChunkBytes) {
      return available;
    }
    const lastStart = this.maxChunkBytes - WINDOW_BYTES / 2;
    let quietest: { rms: number; cut: number } | null = null;
    for (
      let start = this.minChunkBytes - WINDOW_BYTES / 2;
      start <= lastStart && start + WINDOW_BYTES <= available;
      start += WINDOW_HOP_BYTES
    ) {
      const rms = windowRms(this.queued, start);
      const cut = alignDown(start + WINDOW_BYTES / 2);
      if (rms <= this.quietCutRms) {
        return cut;
      }
      if (quietest === null || rms < quietest.rms) {
        quietest = { rms, cut };
      }
    }
    if (final) {
      return quietest?.cut ?? available;
    }
    if (quietest !== null && available >= this.maxChunkBytes + WINDOW_BYTES / 2) {
      return quietest.cut;
    }
    return null;
  }

  private schedule(): void {
    if (this.disposed || this.held || (this.queued.length === 0 && this.group === null)) {
      return;
    }
    const now = this.clock.now();
    const leadDelay = this.playheadEndAt - now - this.leadMs + 1;
    let dueAt: number;
    if (leadDelay > 0) {
      dueAt = now + leadDelay;
    } else {
      const burstEndAt = (this.lastPushAt ?? now) + this.burstEndMs;
      const startAt =
        this.group === null && this.pendingSince !== null
          ? this.pendingSince + this.prebufferMs
          : Number.POSITIVE_INFINITY;
      dueAt = Math.min(burstEndAt, startAt);
      if (dueAt <= now) {
        return;
      }
    }
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        this.pump();
      },
      Math.max(1, dueAt - now),
    );
  }

  /** Flushes everything now, ignoring the lead, and ends the group. */
  private closeGroup(): void {
    this.clearTimer();
    if (this.queued.length === 0) {
      this.releaseMarker();
      return;
    }
    while (this.queued.length > 0) {
      const cut = this.findCut(true) ?? this.queued.length;
      this.releaseBytes(cut, cut === this.queued.length);
    }
  }

  private releaseBytes(bytes: number, isLast: boolean): void {
    const pcm = this.queued.subarray(0, bytes);
    this.queued = this.queued.subarray(bytes);
    const now = this.clock.now();
    const startAt = Math.max(this.playheadEndAt, now);
    this.released = this.released.filter((audio) => audio.endAt > now);
    this.released.push({ pcm, startAt, endAt: startAt + bytes / BYTES_PER_MS });
    this.emit(withEdgeFades(pcm), isLast, true);
  }

  private releaseMarker(): void {
    const silent = Buffer.alloc(PACER_GROUP_END_MARKER_MS * BYTES_PER_MS);
    this.emit(silent, true, false);
  }

  private emit(pcm: Buffer, isLast: boolean, trackAck: boolean): void {
    const now = this.clock.now();
    const group = this.group ?? { id: this.createGroupId(), nextIndex: 0 };
    this.pendingSince = null;
    const chunkIndex = group.nextIndex;
    group.nextIndex += 1;
    this.group = isLast ? null : group;
    const id = `${group.id}:${chunkIndex}`;
    const leadMs = Math.max(0, this.playheadEndAt - now);
    this.playheadEndAt = Math.max(this.playheadEndAt, now) + pcm.length / BYTES_PER_MS;
    if (trackAck) {
      this.unacked.set(id, this.playheadEndAt);
    }
    this.sink({ id, groupId: group.id, chunkIndex, pcm, isLast, leadMs });
  }
}
