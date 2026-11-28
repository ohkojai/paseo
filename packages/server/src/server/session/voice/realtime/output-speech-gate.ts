/**
 * GPT-Live sends a continuous 1.0x stream of 100 ms frames from `session.started` onward, silence
 * included (silent frames are digital zero, idle floors rms 18-29, speech rms 500-4,400 with
 * in-word dips to 20-60). `OutputSpeechGate` turns that stream into speech-only audio and tells
 * the engine whether the model is speaking.
 *
 * API: `process(pcm)` takes 24 kHz PCM16 mono of any chunk size (partial frames and odd bytes are
 * carried) and returns the 100 ms frames to forward, one Buffer per frame. A frame is loud when
 * its rms is at least `speechRms`. A loud frame opens a speech segment and also releases the
 * preceding `preRollMs` of quiet audio; quiet frames inside a segment are forwarded until
 * `hangoverMs` of quiet has passed, then the segment closes and quiet frames are dropped.
 * `isSpeaking` is true from the first loud frame to the end of the hangover. `lastLoudAt` is the
 * injected clock time at which the latest loud frame was processed (null before any).
 * `droppedMs` counts the quiet audio dropped since construction or `reset()`.
 * Time comes only from the injected clock.
 */
import type { GuardClock } from "./guards.js";
import { systemGuardClock } from "./guards.js";

export const OUTPUT_GATE_SAMPLE_RATE_HZ = 24000;
export const OUTPUT_GATE_FRAME_MS = 100;
export const DEFAULT_SPEECH_RMS = 100;
export const DEFAULT_GATE_HANGOVER_MS = 300;
export const DEFAULT_GATE_PRE_ROLL_MS = 100;

export const OUTPUT_GATE_FRAME_BYTES =
  (OUTPUT_GATE_SAMPLE_RATE_HZ * 2 * OUTPUT_GATE_FRAME_MS) / 1000;
const FRAME_BYTES = OUTPUT_GATE_FRAME_BYTES;

export interface OutputSpeechGateOptions {
  clock?: GuardClock;
  /** Frames with rms at or above this are speech. Default 100. */
  speechRms?: number;
  /** Quiet audio still forwarded after the last loud frame. Default 300. */
  hangoverMs?: number;
  /** Quiet audio forwarded ahead of a speech start. Default 100. */
  preRollMs?: number;
}

export function frameRms(frame: Buffer): number {
  const samples = frame.length >> 1;
  if (samples === 0) {
    return 0;
  }
  let sumSquares = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = frame.readInt16LE(index * 2);
    sumSquares += sample * sample;
  }
  return Math.sqrt(sumSquares / samples);
}

export class OutputSpeechGate {
  private readonly clock: GuardClock;
  private readonly speechRms: number;
  private readonly hangoverFrames: number;
  private readonly preRollFrames: number;
  private pending: Buffer = Buffer.alloc(0);
  private preRoll: Buffer[] = [];
  private speaking = false;
  private quietRun = 0;
  private loudAt: number | null = null;
  private droppedFrames = 0;

  constructor(options: OutputSpeechGateOptions = {}) {
    this.clock = options.clock ?? systemGuardClock;
    this.speechRms = options.speechRms ?? DEFAULT_SPEECH_RMS;
    this.hangoverFrames = Math.ceil(
      (options.hangoverMs ?? DEFAULT_GATE_HANGOVER_MS) / OUTPUT_GATE_FRAME_MS,
    );
    this.preRollFrames = Math.ceil(
      (options.preRollMs ?? DEFAULT_GATE_PRE_ROLL_MS) / OUTPUT_GATE_FRAME_MS,
    );
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  get droppedMs(): number {
    return this.droppedFrames * OUTPUT_GATE_FRAME_MS;
  }

  get lastLoudAt(): number | null {
    return this.loudAt;
  }

  /** Infinity before the first loud frame. */
  msSinceLastLoud(): number {
    return this.loudAt === null ? Number.POSITIVE_INFINITY : this.clock.now() - this.loudAt;
  }

  process(pcm: Uint8Array): Buffer[] {
    if (pcm.length === 0) {
      return [];
    }
    const input = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.length);
    this.pending =
      this.pending.length === 0 ? Buffer.from(input) : Buffer.concat([this.pending, input]);
    const forwarded: Buffer[] = [];
    let offset = 0;
    while (this.pending.length - offset >= FRAME_BYTES) {
      const frame = Buffer.from(this.pending.subarray(offset, offset + FRAME_BYTES));
      offset += FRAME_BYTES;
      this.processFrame(frame, forwarded);
    }
    this.pending = Buffer.from(this.pending.subarray(offset));
    return forwarded;
  }

  reset(): void {
    this.pending = Buffer.alloc(0);
    this.preRoll = [];
    this.speaking = false;
    this.quietRun = 0;
    this.loudAt = null;
    this.droppedFrames = 0;
  }

  private processFrame(frame: Buffer, forwarded: Buffer[]): void {
    if (frameRms(frame) >= this.speechRms) {
      this.loudAt = this.clock.now();
      if (!this.speaking) {
        forwarded.push(...this.preRoll);
        this.preRoll = [];
        this.speaking = true;
      }
      this.quietRun = 0;
      forwarded.push(frame);
      return;
    }
    if (this.speaking) {
      this.quietRun += 1;
      forwarded.push(frame);
      if (this.quietRun >= this.hangoverFrames) {
        this.speaking = false;
      }
      return;
    }
    this.holdPreRoll(frame);
  }

  private holdPreRoll(frame: Buffer): void {
    if (this.preRollFrames === 0) {
      this.droppedFrames += 1;
      return;
    }
    this.preRoll.push(frame);
    if (this.preRoll.length > this.preRollFrames) {
      this.preRoll.shift();
      this.droppedFrames += 1;
    }
  }
}
