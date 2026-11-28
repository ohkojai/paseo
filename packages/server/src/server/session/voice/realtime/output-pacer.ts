import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";

export const OUTPUT_SAMPLE_RATE_HZ = 24000;
export const DEFAULT_PACER_LEAD_MS = 300;
export const DEFAULT_PACER_CHUNK_MS = 300;
export const DEFAULT_PACER_GROUP_GAP_MS = 700;
export const DEFAULT_PACER_BURST_END_MS = 500;
export const DEFAULT_PACER_ACK_GRACE_MS = 3000;
export const DEFAULT_MODEL_SPEAKING_THRESHOLD_MS = 500;
/** Length of the silent chunk that closes a group when no audio is left to carry `isLast`. */
export const PACER_GROUP_END_MARKER_MS = 10;

/** PCM16 mono bytes per millisecond. */
const BYTES_PER_MS = (OUTPUT_SAMPLE_RATE_HZ * 2) / 1000;

export interface PacedAudioChunk {
  /** `${groupId}:${chunkIndex}`; the client acknowledges this id once the chunk has played. */
  id: string;
  groupId: string;
  chunkIndex: number;
  pcm: Buffer;
  /** The client retires a group only when it sees its `isLast` chunk. */
  isLast: boolean;
}

export interface OutputPacerOptions {
  /** Receives chunks synchronously and must not throw. */
  sink: (chunk: PacedAudioChunk) => void;
  clock?: GuardClock;
  createGroupId?: () => string;
  leadMs?: number;
  chunkMs?: number;
  groupGapMs?: number;
  burstEndMs?: number;
  /** How long past its expected end an unacknowledged chunk still counts as unacked. */
  ackGraceMs?: number;
}

interface OpenGroup {
  id: string;
  nextIndex: number;
}

/**
 * Holds the model's assistant audio (24 kHz PCM16 mono, which can arrive far faster than real
 * time) and releases it at real time with a small lead, so the unreleased backlog stays in the
 * daemon where `dropBacklog()` can discard it when the user barges in.
 *
 * Chunks of one burst of speech share a group. A group ends when no audio has arrived for
 * `burstEndMs` and every full chunk has been released; its last chunk carries `isLast`. The
 * pacer arms at most one timer, owned by the injected clock, and `dispose()` cancels it.
 *
 * `hold()` stops all releases while `push()` keeps queueing; the barge-in controller holds at the
 * user's onset. The client flushes its playback when the user starts speaking, so `hold()` also
 * forgets unacknowledged chunks. `release()` resumes from an empty client queue: the playhead
 * restarts at now, like after a stall, and the queue drains at real time again. `dropBacklog()`
 * works while held and leaves the hold in place.
 */
export class OutputPacer {
  private readonly sink: (chunk: PacedAudioChunk) => void;
  private readonly clock: GuardClock;
  private readonly createGroupId: () => string;
  private readonly leadMs: number;
  private readonly chunkBytes: number;
  private readonly groupGapMs: number;
  private readonly burstEndMs: number;
  private readonly ackGraceMs: number;
  private parts: Buffer[] = [];
  private bufferedBytes = 0;
  private carryByte: number | null = null;
  private group: OpenGroup | null = null;
  private groupCounter = 0;
  private playheadEndAt = 0;
  private lastPushAt: number | null = null;
  private readonly unacked = new Map<string, number>();
  private timer: GuardTimerHandle | null = null;
  private held = false;
  private disposed = false;

  constructor(options: OutputPacerOptions) {
    this.sink = options.sink;
    this.clock = options.clock ?? systemGuardClock;
    this.createGroupId = options.createGroupId ?? (() => `pace-${++this.groupCounter}`);
    this.leadMs = options.leadMs ?? DEFAULT_PACER_LEAD_MS;
    const chunkMs = options.chunkMs ?? DEFAULT_PACER_CHUNK_MS;
    this.chunkBytes = Math.max(2, Math.round((chunkMs * BYTES_PER_MS) / 2) * 2);
    this.groupGapMs = options.groupGapMs ?? DEFAULT_PACER_GROUP_GAP_MS;
    this.burstEndMs = options.burstEndMs ?? DEFAULT_PACER_BURST_END_MS;
    this.ackGraceMs = options.ackGraceMs ?? DEFAULT_PACER_ACK_GRACE_MS;
  }

  /** Audio received but not yet released to the sink. */
  get pendingMs(): number {
    return this.bufferedBytes / BYTES_PER_MS;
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
      this.bufferedBytes < this.chunkBytes &&
      this.lastPushAt !== null &&
      now - this.lastPushAt >= this.groupGapMs
    ) {
      this.closeGroup();
    }
    this.parts.push(Buffer.from(bytes));
    this.bufferedBytes += bytes.length;
    this.lastPushAt = now;
    this.pump();
  }

  /** Stops releasing; audio keeps queueing. Idempotent. */
  hold(): void {
    if (this.disposed || this.held) {
      return;
    }
    this.held = true;
    this.clearTimer();
    this.unacked.clear();
  }

  /** Ends a hold and resumes real-time release with the playhead restarted at now. */
  release(): void {
    if (this.disposed || !this.held) {
      return;
    }
    this.held = false;
    this.playheadEndAt = this.clock.now();
    this.pump();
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
    this.parts = [];
    this.bufferedBytes = 0;
    this.carryByte = null;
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
    this.parts = [];
    this.bufferedBytes = 0;
    this.carryByte = null;
    this.group = null;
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
      if (ended && this.bufferedBytes > 0 && this.bufferedBytes <= this.chunkBytes) {
        this.releaseBytes(this.bufferedBytes, true);
      } else if (this.bufferedBytes >= this.chunkBytes) {
        this.releaseBytes(this.chunkBytes, false);
      } else if (ended && this.group !== null) {
        this.releaseMarker();
      } else {
        break;
      }
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed || this.held) {
      return;
    }
    const now = this.clock.now();
    const leadDelay = Math.max(0, this.playheadEndAt - now - this.leadMs + 1);
    let dueAt: number;
    if (this.bufferedBytes >= this.chunkBytes) {
      dueAt = now + leadDelay;
    } else if (this.bufferedBytes > 0 || this.group !== null) {
      const burstEndAt = (this.lastPushAt ?? now) + this.burstEndMs;
      dueAt = Math.max(burstEndAt, now + leadDelay);
    } else {
      return;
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
    if (this.bufferedBytes > 0) {
      this.releaseBytes(Math.min(this.bufferedBytes, this.chunkBytes), true);
    } else {
      this.releaseMarker();
    }
  }

  private take(bytes: number): Buffer {
    const all = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts);
    const taken = all.subarray(0, bytes);
    const rest = all.subarray(bytes);
    this.parts = rest.length > 0 ? [rest] : [];
    this.bufferedBytes -= bytes;
    return taken;
  }

  private releaseBytes(bytes: number, isLast: boolean): void {
    this.emit(this.take(bytes), isLast, true);
  }

  private releaseMarker(): void {
    const silent = Buffer.alloc(Math.round(PACER_GROUP_END_MARKER_MS * BYTES_PER_MS));
    this.emit(silent, true, false);
  }

  private emit(pcm: Buffer, isLast: boolean, trackAck: boolean): void {
    const now = this.clock.now();
    const group = this.group ?? { id: this.createGroupId(), nextIndex: 0 };
    const chunkIndex = group.nextIndex;
    group.nextIndex += 1;
    this.group = isLast ? null : group;
    const id = `${group.id}:${chunkIndex}`;
    this.playheadEndAt = Math.max(this.playheadEndAt, now) + pcm.length / BYTES_PER_MS;
    if (trackAck) {
      this.unacked.set(id, this.playheadEndAt);
    }
    this.sink({ id, groupId: group.id, chunkIndex, pcm, isLast });
  }
}
