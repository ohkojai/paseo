export const LOCAL_SPEECH_SAMPLE_RATE_HZ = 16000;
export const LOCAL_SPEECH_FRAME_MS = 20;

const FRAME_SAMPLES = (LOCAL_SPEECH_SAMPLE_RATE_HZ * LOCAL_SPEECH_FRAME_MS) / 1000;

export interface LocalSpeechDetectorParams {
  /** A frame is loud when its RMS exceeds `noiseFloor * thresholdRatio` (and `minThreshold`). */
  thresholdRatio: number;
  /** Absolute RMS (int16 scale) below which a frame is never loud. */
  minThreshold: number;
  /** Consecutive loud frames that open a speech candidate. */
  startFrames: number;
  /** Loud time a candidate needs before `onSpeechStarted` fires; shorter bursts are ignored. */
  minSpeechMs: number;
  /** Quiet time that ends a candidate that never reached `minSpeechMs`. */
  startGapMs: number;
  /** Quiet time after the last loud frame that ends speech and fires `onSpeechStopped`. */
  stopHangoverMs: number;
  minNoiseFloor: number;
  maxNoiseFloor: number;
  /** Per-frame floor update rate when a frame is quieter than the floor. */
  floorFallAlpha: number;
  /** Per-frame floor update rate when a quiet-state frame is louder than the floor. */
  floorRiseAlpha: number;
  /** Per-frame floor rate during speech, so a lasting noise step eventually becomes the floor. */
  floorSpeechAlpha: number;
  /** After start or reset the floor adapts fast and nothing is detected. */
  warmupMs: number;
  warmupAlpha: number;
}

export const DEFAULT_LOCAL_SPEECH_PARAMS: Readonly<LocalSpeechDetectorParams> = {
  thresholdRatio: 2.5,
  minThreshold: 120,
  startFrames: 3,
  minSpeechMs: 120,
  startGapMs: 120,
  stopHangoverMs: 500,
  minNoiseFloor: 15,
  maxNoiseFloor: 3000,
  floorFallAlpha: 0.1,
  floorRiseAlpha: 0.02,
  floorSpeechAlpha: 0.001,
  warmupMs: 300,
  warmupAlpha: 0.25,
};

export interface LocalSpeechDetectorOptions {
  onSpeechStarted: () => void;
  onSpeechStopped: () => void;
  params?: Partial<LocalSpeechDetectorParams>;
}

type DetectorState = "idle" | "candidate" | "speaking";

/**
 * Energy-based speech detector for 16 kHz mono PCM16 (little-endian) of any chunk size. Time is
 * counted in 20 ms frames, so results depend only on the samples, never on how they were chunked.
 * It exists to trigger barge-in locally: no model, no wall clock.
 */
export class LocalSpeechDetector {
  private readonly onSpeechStarted: () => void;
  private readonly onSpeechStopped: () => void;
  private readonly params: LocalSpeechDetectorParams;
  private readonly frame = new Int16Array(FRAME_SAMPLES);
  private frameFill = 0;
  private carryByte: number | null = null;
  private floor = 0;
  private framesSeen = 0;
  private state: DetectorState = "idle";
  private loudRun = 0;
  private loudFrames = 0;
  private quietFrames = 0;

  constructor(options: LocalSpeechDetectorOptions) {
    this.onSpeechStarted = options.onSpeechStarted;
    this.onSpeechStopped = options.onSpeechStopped;
    this.params = { ...DEFAULT_LOCAL_SPEECH_PARAMS, ...options.params };
  }

  get isSpeaking(): boolean {
    return this.state === "speaking";
  }

  get noiseFloor(): number {
    return this.floor;
  }

  /** Audio time consumed so far, in whole frames. */
  get positionMs(): number {
    return this.framesSeen * LOCAL_SPEECH_FRAME_MS;
  }

  /** Forgets the noise floor and any speech. Does not fire `onSpeechStopped`. */
  reset(): void {
    this.frameFill = 0;
    this.carryByte = null;
    this.floor = 0;
    this.framesSeen = 0;
    this.state = "idle";
    this.loudRun = 0;
    this.loudFrames = 0;
    this.quietFrames = 0;
  }

  push(pcm16: Uint8Array): void {
    let index = 0;
    if (this.carryByte !== null && pcm16.length > 0) {
      this.pushSample(toInt16(this.carryByte, pcm16[0]));
      this.carryByte = null;
      index = 1;
    }
    for (; index + 1 < pcm16.length; index += 2) {
      this.pushSample(toInt16(pcm16[index], pcm16[index + 1]));
    }
    if (index < pcm16.length) {
      this.carryByte = pcm16[index];
    }
  }

  private pushSample(sample: number): void {
    this.frame[this.frameFill] = sample;
    this.frameFill += 1;
    if (this.frameFill === FRAME_SAMPLES) {
      this.frameFill = 0;
      this.processFrame(frameRms(this.frame));
    }
  }

  private processFrame(rms: number): void {
    const { params } = this;
    this.framesSeen += 1;
    const frameMs = LOCAL_SPEECH_FRAME_MS;
    if (this.framesSeen === 1) {
      this.floor = clamp(rms, params.minNoiseFloor, params.maxNoiseFloor);
    }
    if (this.framesSeen * frameMs <= params.warmupMs) {
      this.updateFloor(rms, params.warmupAlpha, params.warmupAlpha);
      return;
    }

    const loud = rms > Math.max(this.floor * params.thresholdRatio, params.minThreshold);
    if (this.state === "idle") {
      if (!loud) {
        this.updateFloor(rms, params.floorFallAlpha, params.floorRiseAlpha);
        this.loudRun = 0;
        return;
      }
      this.loudRun += 1;
      if (this.loudRun >= params.startFrames) {
        this.state = "candidate";
        this.loudFrames = this.loudRun;
        this.quietFrames = 0;
        this.maybeStart();
      }
      return;
    }

    this.updateFloor(rms, params.floorSpeechAlpha, params.floorSpeechAlpha);
    if (loud) {
      this.loudFrames += 1;
      this.quietFrames = 0;
      this.maybeStart();
      return;
    }
    this.quietFrames += 1;
    const quietMs = this.quietFrames * frameMs;
    if (this.state === "speaking" && quietMs >= params.stopHangoverMs) {
      this.endSpeech(true);
    } else if (this.state === "candidate" && quietMs >= params.startGapMs) {
      this.endSpeech(false);
    }
  }

  private maybeStart(): void {
    if (
      this.state === "candidate" &&
      this.loudFrames * LOCAL_SPEECH_FRAME_MS >= this.params.minSpeechMs
    ) {
      this.state = "speaking";
      this.onSpeechStarted();
    }
  }

  private endSpeech(wasStarted: boolean): void {
    this.state = "idle";
    this.loudRun = 0;
    this.loudFrames = 0;
    this.quietFrames = 0;
    if (wasStarted) {
      this.onSpeechStopped();
    }
  }

  private updateFloor(rms: number, fallAlpha: number, riseAlpha: number): void {
    const alpha = rms < this.floor ? fallAlpha : riseAlpha;
    this.floor = clamp(
      this.floor + (rms - this.floor) * alpha,
      this.params.minNoiseFloor,
      this.params.maxNoiseFloor,
    );
  }
}

function toInt16(low: number, high: number): number {
  const value = low | (high << 8);
  return value >= 0x8000 ? value - 0x10000 : value;
}

function frameRms(frame: Int16Array): number {
  let sum = 0;
  for (const sample of frame) {
    sum += sample * sample;
  }
  return Math.sqrt(sum / frame.length);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
