import { describe, expect, it } from "vitest";
import {
  DEFAULT_PACER_LEAD_MS,
  DEFAULT_PACER_MAX_CHUNK_MS,
  DEFAULT_PACER_MIN_CHUNK_MS,
  DEFAULT_PACER_PREBUFFER_MS,
  OutputPacer,
  PACER_EDGE_FADE_MS,
  PACER_GROUP_END_MARKER_MS,
  type PacedAudioChunk,
} from "./output-pacer.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const BYTES_PER_MS = 48;
const SAMPLES_PER_MS = 24;
const SPEECH_AMPLITUDE = 3000;

/** A word-like 200 Hz tone; `quietFrom`/`quietMs` carve pauses at stream positions (ms). */
class Speech {
  private sample = 0;

  constructor(private readonly pauses: Array<{ atMs: number; ms: number }> = []) {}

  next(ms: number): Buffer {
    const out = Buffer.alloc(ms * BYTES_PER_MS);
    for (let index = 0; index < ms * SAMPLES_PER_MS; index += 1) {
      const atMs = this.sample / SAMPLES_PER_MS;
      const paused = this.pauses.some(
        (pause) => atMs >= pause.atMs && atMs < pause.atMs + pause.ms,
      );
      const value = paused
        ? 0
        : SPEECH_AMPLITUDE * Math.sin((2 * Math.PI * 200 * this.sample) / 24000);
      out.writeInt16LE(Math.round(value), index * 2);
      this.sample += 1;
    }
    return out;
  }
}

function speech(ms: number): Buffer {
  return new Speech().next(ms);
}

function chunkMs(chunk: PacedAudioChunk): number {
  return chunk.pcm.length / BYTES_PER_MS;
}

function isMarker(chunk: PacedAudioChunk): boolean {
  return (
    chunk.isLast && chunkMs(chunk) === PACER_GROUP_END_MARKER_MS && chunk.pcm.every((b) => b === 0)
  );
}

interface Released extends PacedAudioChunk {
  at: number;
}

function setup(
  options: ConstructorParameters<typeof OutputPacer>[0] extends infer T ? Partial<T> : never = {},
) {
  const clock = new ManualClock(0);
  const released: Released[] = [];
  let groupCounter = 0;
  const pacer = new OutputPacer({
    clock,
    createGroupId: () => `g${++groupCounter}`,
    sink: (chunk) => released.push({ ...chunk, at: clock.now() }),
    ...options,
  });
  return { clock, pacer, released };
}

/** Pushes 100 ms frames at the given arrival times (ms from now, ascending). */
function pushFrames(
  { clock, pacer }: ReturnType<typeof setup>,
  source: Speech,
  arrivals: number[],
): void {
  const start = clock.now();
  for (const arrival of arrivals) {
    clock.advance(Math.max(0, start + arrival - clock.now()));
    pacer.push(source.next(100));
  }
}

/**
 * The stock app plays the chunks of a group back to back. Returns, for every chunk after the
 * first of its group, how much audio was still queued in the app when it arrived (negative is
 * an underrun of that length).
 */
function clientQueueAtArrival(released: Released[]): number[] {
  const depths: number[] = [];
  let playEnd = Number.NEGATIVE_INFINITY;
  let group: string | null = null;
  for (const chunk of released) {
    if (chunk.groupId !== group) {
      group = chunk.groupId;
      playEnd = Math.max(playEnd, chunk.at) + chunkMs(chunk);
      continue;
    }
    depths.push(playEnd - chunk.at);
    playEnd = Math.max(playEnd, chunk.at) + chunkMs(chunk);
  }
  return depths;
}

describe("OutputPacer start-up pre-buffer", () => {
  it("holds a new group until the pre-buffer has accumulated, then releases", () => {
    const harness = setup();
    pushFrames(harness, new Speech(), [0, 100, 200, 300, 400, 500, 600, 700, 800]);
    expect(harness.released).toEqual([]);

    pushFrames(harness, new Speech(), [100]);

    expect(harness.clock.now()).toBe(900);
    expect(harness.released.length).toBeGreaterThan(0);
    expect(harness.released[0]).toMatchObject({ groupId: "g1", chunkIndex: 0, leadMs: 0 });
  });

  it("starts a short utterance once the pre-buffer time has passed, without waiting for the burst end", () => {
    const { clock, pacer, released } = setup({ burstEndMs: 2000 });
    pacer.push(speech(700));
    clock.advance(DEFAULT_PACER_PREBUFFER_MS - 1);
    expect(released).toEqual([]);

    clock.advance(1);

    expect(released[0].at).toBe(DEFAULT_PACER_PREBUFFER_MS);
    expect(released[0].isLast).toBe(false);
  });

  it("releases a burst that ended before the pre-buffer filled as the last chunk", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(300));
    clock.advance(499);
    expect(released).toEqual([]);

    clock.advance(1);

    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ chunkIndex: 0, isLast: true });
    expect(chunkMs(released[0])).toBe(300);
  });
});

describe("OutputPacer chunk boundaries", () => {
  it("cuts at the first quiet window after the minimum chunk length", () => {
    const { clock, pacer, released } = setup();
    pacer.push(new Speech([{ atMs: 400, ms: 40 }]).next(2000));
    clock.advance(10_000);

    expect(chunkMs(released[0])).toBeGreaterThanOrEqual(400);
    expect(chunkMs(released[0])).toBeLessThanOrEqual(440);
  });

  it("cuts at the quietest window when no window in range is quiet", () => {
    const { clock, pacer, released } = setup();
    const source = Buffer.from(speech(2000));
    for (let index = 500 * SAMPLES_PER_MS; index < 510 * SAMPLES_PER_MS; index += 1) {
      source.writeInt16LE(Math.round(source.readInt16LE(index * 2) / 20), index * 2);
    }
    pacer.push(source);
    clock.advance(10_000);

    expect(chunkMs(released[0])).toBeGreaterThan(500);
    expect(chunkMs(released[0])).toBeLessThan(510);
  });

  it("keeps chunks between the minimum and maximum and aligned to 3-sample multiples", () => {
    const { clock, pacer, released } = setup();
    const pauses = Array.from({ length: 30 }, (_, index) => ({ atMs: 137 + index * 347, ms: 35 }));
    pacer.push(new Speech(pauses).next(10_000));
    clock.advance(30_000);

    const audio = released.filter((chunk) => !isMarker(chunk));
    for (const chunk of audio.slice(0, -1)) {
      expect(chunkMs(chunk)).toBeGreaterThanOrEqual(DEFAULT_PACER_MIN_CHUNK_MS);
      expect(chunkMs(chunk)).toBeLessThanOrEqual(DEFAULT_PACER_MAX_CHUNK_MS);
      expect(chunk.pcm.length % 6).toBe(0);
    }
    expect(audio.reduce((sum, chunk) => sum + chunk.pcm.length, 0)).toBe(10_000 * BYTES_PER_MS);
  });

  it("fades both ends of every chunk and leaves the rest of the audio untouched", () => {
    const { clock, pacer, released } = setup();
    const source = speech(3000);
    pacer.push(source);
    clock.advance(10_000);

    const fadeBytes = PACER_EDGE_FADE_MS * BYTES_PER_MS;
    let offset = 0;
    for (const chunk of released.filter((item) => !isMarker(item))) {
      const pcm = chunk.pcm;
      expect(Math.abs(pcm.readInt16LE(0))).toBeLessThan(SPEECH_AMPLITUDE * 0.01);
      expect(Math.abs(pcm.readInt16LE(pcm.length - 2))).toBeLessThan(SPEECH_AMPLITUDE * 0.01);
      expect(pcm.subarray(fadeBytes, pcm.length - fadeBytes)).toEqual(
        source.subarray(offset + fadeBytes, offset + pcm.length - fadeBytes),
      );
      offset += pcm.length;
    }
    expect(offset).toBe(source.length);
  });
});

describe("OutputPacer client queue under a real-time stream", () => {
  it("keeps the app queue ahead through jitter, a 1.2x burst and a 100 ms stall", () => {
    const harness = setup();
    const pauses = Array.from({ length: 40 }, (_, index) => ({ atMs: 260 + index * 390, ms: 40 }));
    const jitter = [0, 30, -20, 10, 40, -30, 20, -10, 35, -25];
    const arrivals: number[] = [];
    let nominal = 0;
    for (let index = 0; index < 150; index += 1) {
      const burst = index >= 60 && index < 70;
      const stalled = index === 100;
      nominal += burst ? 83 : 100;
      arrivals.push(
        Math.max(arrivals.at(-1) ?? 0, nominal + jitter[index % 10] + (stalled ? 100 : 0)),
      );
    }
    pushFrames(harness, new Speech(pauses), arrivals);
    harness.clock.advance(10_000);

    const depths = clientQueueAtArrival(harness.released);
    expect(depths.length).toBeGreaterThan(20);
    expect(Math.min(...depths)).toBeGreaterThanOrEqual(100);
    for (const chunk of harness.released.filter((item) => !isMarker(item)).slice(0, -1)) {
      expect(chunkMs(chunk)).toBeGreaterThanOrEqual(100);
    }
  });

  it("caps the released-but-unplayed audio at the lead for faster-than-real-time audio", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(10_000));
    clock.advance(30_000);

    let playEnd = 0;
    for (const chunk of released) {
      expect(Math.max(0, playEnd - chunk.at)).toBeLessThan(DEFAULT_PACER_LEAD_MS);
      playEnd = Math.max(playEnd, chunk.at) + chunkMs(chunk);
    }
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
    expect(released.reduce((sum, chunk) => sum + chunk.pcm.length, 0)).toBe(10_000 * BYTES_PER_MS);
    expect(pacer.pendingMs).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("OutputPacer put-back silence", () => {
  it("keeps the app's lead across a pause the gate dropped inside a group", () => {
    const harness = setup();
    // Like the gate: 1200 ms of speech, 300 ms of quiet hangover, then 300 ms of dropped frames.
    const source = new Speech([{ atMs: 1200, ms: 300 }]);
    pushFrames(
      harness,
      source,
      Array.from({ length: 15 }, (_, index) => index * 100),
    );
    harness.clock.advance(400);
    harness.pacer.pushSilence(300);
    pushFrames(
      harness,
      source,
      Array.from({ length: 20 }, (_, index) => index * 100),
    );
    harness.clock.advance(5000);

    expect(new Set(harness.released.map((chunk) => chunk.groupId))).toEqual(new Set(["g1"]));
    expect(harness.released.reduce((sum, chunk) => sum + chunkMs(chunk), 0)).toBe(3800);
    // The tail waits for the burst end, which in real output is the gate's quiet hangover.
    expect(Math.min(...clientQueueAtArrival(harness.released).slice(0, -1))).toBeGreaterThanOrEqual(
      300,
    );
  });

  it("ignores silence between groups and caps it at the burst-end window", () => {
    const idle = setup();
    idle.pacer.pushSilence(400);
    expect(idle.pacer.pendingMs).toBe(0);

    const { pacer } = setup();
    pacer.push(speech(200));
    pacer.pushSilence(3000);
    expect(pacer.pendingMs).toBe(200 + 500);
  });
});

describe("OutputPacer groups and isLast", () => {
  it("flags only the final chunk of a burst and numbers chunks from zero", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(1500));
    clock.advance(5000);

    expect(released.map((chunk) => chunk.chunkIndex)).toEqual(released.map((_, index) => index));
    expect(new Set(released.map((chunk) => chunk.groupId))).toEqual(new Set(["g1"]));
    expect(released.map((chunk) => chunk.isLast)).toEqual(
      released.map((_, i, all) => i === all.length - 1),
    );
  });

  it("ends a real-time burst with its queued tail as the last chunk, at the burst end", () => {
    const harness = setup();
    pushFrames(
      harness,
      new Speech(),
      Array.from({ length: 20 }, (_, index) => index * 100),
    );
    const lastPush = harness.clock.now();
    harness.clock.advance(5000);

    const last = harness.released.at(-1)!;
    expect(isMarker(last)).toBe(false);
    expect(last).toMatchObject({ isLast: true, at: lastPush + 500 });
    expect(harness.released.filter((chunk) => chunk.isLast)).toHaveLength(1);
    expect(harness.released.reduce((sum, chunk) => sum + chunkMs(chunk), 0)).toBe(2000);
  });

  it("closes the group at the burst end and opens a new one for later audio", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(400));
    clock.advance(1000);
    pacer.push(speech(400));
    clock.advance(5000);

    expect(released.map((chunk) => [chunk.groupId, chunk.chunkIndex, chunk.isLast])).toEqual([
      ["g1", 0, true],
      ["g2", 0, true],
    ]);
  });

  it("closes the group when audio resumes after the group gap with a short tail queued", () => {
    const { clock, pacer, released } = setup({ burstEndMs: 2000, groupGapMs: 700 });
    // Cuts at the pauses (405 and 805 ms) leave a 195 ms tail queued.
    pacer.push(
      new Speech([
        { atMs: 400, ms: 40 },
        { atMs: 800, ms: 40 },
      ]).next(1000),
    );
    expect(released.map(chunkMs)).toEqual([405, 400]);
    clock.advance(1000);
    const before = released.length;

    pacer.push(speech(100));

    expect(released.length).toBeGreaterThan(before);
    expect(released.at(-1)).toMatchObject({ groupId: "g1", isLast: true });
    expect(pacer.pendingMs).toBe(100);
  });

  it("handles long silence gaps between groups", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(300));
    clock.advance(60_000);
    pacer.push(speech(300));
    clock.advance(60_000);

    expect(released.map((chunk) => [chunk.groupId, chunk.isLast])).toEqual([
      ["g1", true],
      ["g2", true],
    ]);
    expect(released[1].at).toBe(60_500);
  });
});

describe("OutputPacer dropBacklog", () => {
  it("drops unreleased audio mid-stream and closes the group with a marker", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(5000));
    clock.advance(700);
    const releasedBefore = released.length;
    const pendingBefore = pacer.pendingMs;

    const result = pacer.dropBacklog();

    expect(result.droppedMs).toBe(pendingBefore);
    expect(result.droppedMs).toBeGreaterThan(2500);
    expect(pacer.pendingMs).toBe(0);
    expect(released).toHaveLength(releasedBefore + 1);
    const marker = released[releasedBefore];
    expect(marker).toMatchObject({ groupId: "g1", chunkIndex: releasedBefore, isLast: true });
    expect(isMarker(marker)).toBe(true);
    expect(clock.pendingTimerCount).toBe(0);

    clock.advance(10_000);
    expect(released).toHaveLength(releasedBefore + 1);
  });

  it("starts a fresh group for audio that arrives after a drop", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(3000));
    clock.advance(400);
    pacer.dropBacklog();
    pacer.push(speech(300));
    clock.advance(5000);

    expect(
      released.filter((chunk) => chunk.groupId === "g2").map((c) => [c.chunkIndex, c.isLast]),
    ).toEqual([[0, true]]);
  });

  it("reports buffered audio but sends nothing when no group is open", () => {
    const { pacer, released, clock } = setup();
    pacer.push(speech(100));

    expect(pacer.dropBacklog()).toEqual({ droppedMs: 100 });
    expect(released).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("returns zero on an idle pacer", () => {
    const { pacer, released } = setup();
    expect(pacer.dropBacklog()).toEqual({ droppedMs: 0 });
    expect(released).toEqual([]);
  });

  it("stops counting released chunks as unacknowledged", () => {
    const { pacer } = setup();
    pacer.push(speech(3000));
    expect(pacer.unackedChunks).toBeGreaterThan(0);

    pacer.dropBacklog();

    expect(pacer.unackedChunks).toBe(0);
  });

  it("can be called from inside the sink", () => {
    const clock = new ManualClock(0);
    const seen: PacedAudioChunk[] = [];
    const pacer: OutputPacer = new OutputPacer({
      clock,
      sink: (chunk) => {
        seen.push(chunk);
        if (chunk.chunkIndex === 1) {
          pacer.dropBacklog();
        }
      },
    });
    pacer.push(speech(5000));
    clock.advance(10_000);

    expect(seen.map((chunk) => [chunk.chunkIndex, chunk.isLast])).toEqual([
      [0, false],
      [1, false],
      [2, true],
    ]);
  });
});

describe("OutputPacer acknowledgements and speaking state", () => {
  it("counts released chunks until the client acknowledges them", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(2000));
    clock.advance(400);

    expect(released.length).toBeGreaterThanOrEqual(2);
    expect(pacer.unackedChunks).toBe(released.length);
    expect(pacer.onAck(released[0].id)).toBe(true);
    expect(pacer.onAck(released[0].id)).toBe(false);
    expect(pacer.onAck("nope:1")).toBe(false);
    expect(pacer.unackedChunks).toBe(released.length - 1);
  });

  it("forgets lost acknowledgements after the grace period", () => {
    const { clock, pacer } = setup({ ackGraceMs: 1000 });
    pacer.push(speech(300));
    clock.advance(500);
    expect(pacer.unackedChunks).toBe(1);

    // Released at 500 (burst end), expected to finish at 800, forgotten 1000 ms after that.
    clock.advance(1300);
    expect(pacer.unackedChunks).toBe(1);
    clock.advance(1);
    expect(pacer.unackedChunks).toBe(0);
  });

  it("is speaking while audio is pending, unacked, or arrived within the threshold", () => {
    const { clock, pacer, released } = setup();
    expect(pacer.isModelSpeaking()).toBe(false);
    expect(pacer.msSinceLastPush).toBe(Number.POSITIVE_INFINITY);

    pacer.push(speech(100));
    expect(pacer.isModelSpeaking()).toBe(true);
    clock.advance(500);
    expect(released).toHaveLength(1);
    expect(pacer.isModelSpeaking()).toBe(true);

    pacer.onAck(released[0].id);
    expect(pacer.pendingMs).toBe(0);
    expect(pacer.msSinceLastPush).toBe(500);
    expect(pacer.isModelSpeaking()).toBe(false);
    expect(pacer.isModelSpeaking(501)).toBe(true);
  });
});

describe("OutputPacer byte handling and disposal", () => {
  it("carries an odd trailing byte into the next push", () => {
    const { clock, pacer, released } = setup();
    pacer.push(Buffer.from([1, 2, 3]));
    expect(pacer.pendingMs).toBe(2 / BYTES_PER_MS);
    pacer.push(Buffer.from([4, 5, 6, 7]));
    clock.advance(5000);

    // Byte 7 is an incomplete sample and never reaches the client.
    expect(released).toHaveLength(1);
    expect(released[0].pcm.length).toBe(6);
    expect(released[0].isLast).toBe(true);
  });

  it("ignores one-byte pushes until a full sample exists", () => {
    const { pacer } = setup();
    pacer.push(Buffer.from([9]));
    expect(pacer.pendingMs).toBe(0);
    expect(pacer.isModelSpeaking()).toBe(false);
  });

  it("dispose cancels the timer and ignores later audio", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(5000));
    expect(clock.pendingTimerCount).toBe(1);
    const releasedBefore = released.length;

    pacer.dispose();
    expect(clock.pendingTimerCount).toBe(0);
    pacer.push(speech(1000));
    clock.advance(20_000);

    expect(released).toHaveLength(releasedBefore);
    expect(pacer.pendingMs).toBe(0);
    expect(pacer.dropBacklog()).toEqual({ droppedMs: 0 });
    expect(released).toHaveLength(releasedBefore);
  });

  it("leaves no timer behind after the last chunk of a group", () => {
    const { clock, pacer } = setup();
    pacer.push(speech(1700));
    clock.advance(10_000);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("OutputPacer hold and release", () => {
  it("stops releasing on hold while the queue keeps growing", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(3000));
    const releasedBefore = released.length;
    pacer.hold();
    expect(pacer.isHeld).toBe(true);

    pacer.push(speech(3000));
    clock.advance(10_000);

    expect(released).toHaveLength(releasedBefore);
    expect(pacer.pendingMs).toBe(6000);
    expect(clock.pendingTimerCount).toBe(0);
    expect(pacer.isModelSpeaking()).toBe(true);
  });

  it("puts the audio the app had not played back at the front of the queue", () => {
    const { clock, pacer, released } = setup();
    const source = speech(5000);
    pacer.push(source);
    clock.advance(250);
    const releasedMs = released.reduce((sum, chunk) => sum + chunkMs(chunk), 0);

    pacer.hold();
    // 250 ms were played; everything else returns to the queue, nothing is lost.
    expect(pacer.pendingMs).toBe(5000 - 250);
    pacer.release();
    clock.advance(30_000);

    const after = released.slice(released.findIndex((chunk) => chunk.groupId === "g2"));
    const fadeBytes = PACER_EDGE_FADE_MS * BYTES_PER_MS;
    const resumed = after[0].pcm;
    expect(resumed.subarray(fadeBytes, resumed.length - fadeBytes)).toEqual(
      source.subarray(
        250 * BYTES_PER_MS + fadeBytes,
        250 * BYTES_PER_MS + resumed.length - fadeBytes,
      ),
    );
    expect(after.reduce((sum, chunk) => sum + chunkMs(chunk), 0)).toBe(4750);
    expect(releasedMs).toBeGreaterThan(250);
  });

  it("abandons the open group on hold so the app, which forgot it, gets a new group", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(3000));
    const releasedBefore = released.length;

    pacer.hold();
    expect(released).toHaveLength(releasedBefore);
    pacer.release();
    clock.advance(10_000);

    const resumed = released.slice(releasedBefore);
    expect(resumed[0]).toMatchObject({ groupId: "g2", chunkIndex: 0 });
    expect(resumed.every((chunk) => chunk.groupId === "g2")).toBe(true);
  });

  it("drops the backlog while held without a marker for the abandoned group, and stays held", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(3000));
    const releasedBefore = released.length;
    pacer.hold();

    expect(pacer.dropBacklog()).toEqual({ droppedMs: 3000 });
    expect(released).toHaveLength(releasedBefore);
    expect(pacer.isHeld).toBe(true);

    pacer.push(speech(500));
    clock.advance(5000);
    expect(released).toHaveLength(releasedBefore);

    pacer.release();
    clock.advance(5000);
    expect(
      released.slice(releasedBefore).map((chunk) => [chunk.groupId, chunk.chunkIndex]),
    ).toEqual([["g2", 0]]);
  });

  it("resumes at once after a long hold and keeps the lead cap instead of a catch-up burst", () => {
    const { clock, pacer, released } = setup();
    pacer.hold();
    pacer.push(speech(6000));
    clock.advance(5000);
    pacer.release();

    const atRelease = released.filter((chunk) => chunk.at === 5000);
    expect(atRelease.length).toBeGreaterThan(0);
    const releasedMs = atRelease.reduce((sum, chunk) => sum + chunkMs(chunk), 0);
    expect(releasedMs).toBeLessThan(DEFAULT_PACER_LEAD_MS + DEFAULT_PACER_MAX_CHUNK_MS);
  });

  it("does not close the open group on a pause longer than the group gap while held", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(1500));
    pacer.hold();
    clock.advance(2000);
    pacer.push(speech(100));

    expect(released.some((chunk) => chunk.isLast)).toBe(false);
  });

  it("forgets unacknowledged chunks on hold because the client flushes its playback", () => {
    const { pacer } = setup();
    pacer.push(speech(2000));
    expect(pacer.unackedChunks).toBeGreaterThan(0);
    pacer.hold();

    expect(pacer.unackedChunks).toBe(0);
  });

  it("treats hold twice, release without hold and release twice as no-ops", () => {
    const { clock, pacer, released } = setup();
    pacer.push(speech(2000));
    pacer.release();
    const first = released.length;
    expect(first).toBeGreaterThan(0);

    pacer.hold();
    pacer.hold();
    pacer.release();
    const afterFirstRelease = released.length;
    pacer.release();

    expect(released).toHaveLength(afterFirstRelease);
    clock.advance(10_000);
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
  });

  it("releases an unfinished tail with isLast after the hold ends", () => {
    const { clock, pacer, released } = setup();
    pacer.hold();
    pacer.push(speech(150));
    clock.advance(1000);
    pacer.release();

    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ isLast: true });
    expect(chunkMs(released[0])).toBe(150);
  });

  it("dispose clears the hold and ignores hold and release afterwards", () => {
    const { pacer } = setup();
    pacer.hold();
    pacer.dispose();
    expect(pacer.isHeld).toBe(false);
    pacer.hold();
    expect(pacer.isHeld).toBe(false);
  });
});
