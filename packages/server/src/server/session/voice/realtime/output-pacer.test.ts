import { describe, expect, it } from "vitest";
import { OutputPacer, PACER_GROUP_END_MARKER_MS, type PacedAudioChunk } from "./output-pacer.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const BYTES_PER_MS = 48;

function audio(ms: number, fill = 1): Buffer {
  return Buffer.alloc(ms * BYTES_PER_MS, fill);
}

function chunkMs(chunk: PacedAudioChunk): number {
  return chunk.pcm.length / BYTES_PER_MS;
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

describe("OutputPacer real-time release", () => {
  it("releases a 10 s burst at real time instead of at once", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(10_000));

    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ id: "g1:0", groupId: "g1", chunkIndex: 0, isLast: false });
    expect(chunkMs(released[0])).toBe(300);
    expect(pacer.pendingMs).toBe(9700);

    clock.advance(20_000);

    expect(released.map((chunk) => chunk.chunkIndex)).toEqual(
      Array.from({ length: 34 }, (_, index) => index),
    );
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
    expect(released[33].isLast).toBe(true);
    expect(chunkMs(released[33])).toBeCloseTo(100, 5);
    expect(released.reduce((sum, chunk) => sum + chunk.pcm.length, 0)).toBe(10_000 * BYTES_PER_MS);
    expect(pacer.pendingMs).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("keeps the released-but-unplayed lead between leadMs and leadMs + chunkMs", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(10_000));
    clock.advance(20_000);

    let playedUntil = 0;
    let sentMs = 0;
    for (const chunk of released.slice(0, -1)) {
      const lead = Math.max(0, sentMs - chunk.at);
      expect(lead).toBeLessThan(300);
      sentMs = Math.max(sentMs, chunk.at) + chunkMs(chunk);
      expect(sentMs - chunk.at).toBeLessThanOrEqual(600);
      playedUntil = sentMs;
    }
    expect(playedUntil).toBeGreaterThan(9000);
    // first chunk at once, the rest follow the playhead
    expect(released[0].at).toBe(0);
    expect(released[10].at).toBeGreaterThan(2500);
    expect(released[10].at).toBeLessThan(3200);
  });

  it("honors custom lead and chunk sizes", () => {
    const { clock, pacer, released } = setup({ leadMs: 100, chunkMs: 100 });
    pacer.push(audio(1000));

    expect(released).toHaveLength(1);
    expect(chunkMs(released[0])).toBe(100);
    clock.advance(10_000);
    expect(released).toHaveLength(10);
    expect(released[9].isLast).toBe(true);
  });

  it("starts a stalled stream from the current time instead of bursting", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(300));
    clock.advance(200);
    pacer.push(audio(300));
    clock.advance(300);
    pacer.push(audio(300));
    clock.advance(5000);

    expect(released.map((chunk) => chunk.at)).toEqual([0, 200, 500, 1000]);
    expect(released.map((chunk) => chunk.isLast)).toEqual([false, false, false, true]);
  });

  it("does not release a partial chunk until the burst ends", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(100));
    clock.advance(499);
    expect(released).toEqual([]);
    expect(pacer.pendingMs).toBe(100);

    clock.advance(1);

    expect(released).toHaveLength(1);
    expect(released[0]).toMatchObject({ chunkIndex: 0, isLast: true });
    expect(chunkMs(released[0])).toBe(100);
  });

  it("preserves the audio bytes and order across pushes", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(250, 1));
    pacer.push(audio(250, 2));
    pacer.push(audio(250, 3));
    clock.advance(10_000);

    const all = Buffer.concat(released.map((chunk) => chunk.pcm));
    expect(all).toEqual(Buffer.concat([audio(250, 1), audio(250, 2), audio(250, 3)]));
  });
});

describe("OutputPacer groups and isLast", () => {
  it("flags only the final chunk of a burst and numbers chunks from zero", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(1000));
    clock.advance(5000);

    expect(released.map((chunk) => [chunk.groupId, chunk.chunkIndex, chunk.isLast])).toEqual([
      ["g1", 0, false],
      ["g1", 1, false],
      ["g1", 2, false],
      ["g1", 3, true],
    ]);
  });

  it("sends a silent marker as the last chunk when the audio ends on a chunk boundary", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(600));
    clock.advance(5000);

    expect(released.map((chunk) => [chunk.chunkIndex, chunk.isLast, chunkMs(chunk)])).toEqual([
      [0, false, 300],
      [1, false, 300],
      [2, true, PACER_GROUP_END_MARKER_MS],
    ]);
    expect(released[2].pcm.every((byte) => byte === 0)).toBe(true);
    expect(released[2].at).toBe(500);
  });

  it("closes the group at the burst end and opens a new one for later audio", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(400));
    clock.advance(1000);
    pacer.push(audio(400));
    clock.advance(5000);

    expect(released.map((chunk) => [chunk.groupId, chunk.chunkIndex, chunk.isLast])).toEqual([
      ["g1", 0, false],
      ["g1", 1, true],
      ["g2", 0, false],
      ["g2", 1, true],
    ]);
  });

  it("keeps one group while deltas keep arriving within the burst-end window", () => {
    const { clock, pacer, released } = setup();
    for (let index = 0; index < 6; index += 1) {
      pacer.push(audio(200));
      clock.advance(200);
    }
    clock.advance(5000);

    expect(new Set(released.map((chunk) => chunk.groupId))).toEqual(new Set(["g1"]));
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
    expect(released.reduce((sum, chunk) => sum + chunkMs(chunk), 0)).toBeCloseTo(
      1200 + PACER_GROUP_END_MARKER_MS,
      5,
    );
  });

  it("starts a new group after the group gap when the burst-end window is longer", () => {
    const { clock, pacer, released } = setup({ burstEndMs: 2000, groupGapMs: 700 });
    pacer.push(audio(500));
    clock.advance(1000);
    expect(released).toHaveLength(1);

    pacer.push(audio(500));

    expect(released[1]).toMatchObject({ groupId: "g1", chunkIndex: 1, isLast: true });
    expect(chunkMs(released[1])).toBe(200);
    expect(released[2]).toMatchObject({ groupId: "g2", chunkIndex: 0 });
  });

  it("handles long silence gaps between groups", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(300));
    clock.advance(60_000);
    pacer.push(audio(300));
    clock.advance(60_000);

    expect(released.map((chunk) => [chunk.groupId, chunk.isLast])).toEqual([
      ["g1", false],
      ["g1", true],
      ["g2", false],
      ["g2", true],
    ]);
    expect(released[2].at).toBe(60_000);
  });
});

describe("OutputPacer dropBacklog", () => {
  it("drops unreleased audio mid-stream and closes the group with a last chunk", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(3000));
    clock.advance(700);
    const releasedBefore = released.length;
    const pendingBefore = pacer.pendingMs;

    const result = pacer.dropBacklog();

    expect(result.droppedMs).toBe(pendingBefore);
    expect(result.droppedMs).toBeGreaterThan(1500);
    expect(pacer.pendingMs).toBe(0);
    expect(released).toHaveLength(releasedBefore + 1);
    const marker = released[releasedBefore];
    expect(marker).toMatchObject({ groupId: "g1", chunkIndex: releasedBefore, isLast: true });
    expect(chunkMs(marker)).toBe(PACER_GROUP_END_MARKER_MS);
    expect(marker.pcm.every((byte) => byte === 0)).toBe(true);
    expect(clock.pendingTimerCount).toBe(0);

    clock.advance(10_000);
    expect(released).toHaveLength(releasedBefore + 1);
  });

  it("starts a fresh group for audio that arrives after a drop", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(3000));
    clock.advance(400);
    pacer.dropBacklog();
    pacer.push(audio(300));
    clock.advance(5000);

    const last = released.filter((chunk) => chunk.groupId === "g2");
    expect(last.map((chunk) => [chunk.chunkIndex, chunk.isLast])).toEqual([
      [0, false],
      [1, true],
    ]);
  });

  it("reports buffered audio but sends nothing when no group is open", () => {
    const { pacer, released, clock } = setup();
    pacer.push(audio(100));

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
    pacer.push(audio(3000));
    expect(pacer.unackedChunks).toBe(1);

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
    pacer.push(Buffer.alloc(5000 * BYTES_PER_MS));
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
    pacer.push(audio(1000));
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
    pacer.push(audio(300));
    clock.advance(500);
    expect(pacer.unackedChunks).toBe(1);

    clock.advance(1000);
    expect(pacer.unackedChunks).toBe(0);
  });

  it("is speaking while audio is pending, unacked, or arrived within the threshold", () => {
    const { clock, pacer, released } = setup();
    expect(pacer.isModelSpeaking()).toBe(false);
    expect(pacer.msSinceLastPush).toBe(Number.POSITIVE_INFINITY);

    pacer.push(audio(100));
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

  it("is speaking for an in-window push with nothing else outstanding", () => {
    const { clock, pacer } = setup();
    pacer.push(Buffer.alloc(0));
    expect(pacer.isModelSpeaking()).toBe(false);
    pacer.push(audio(300));
    clock.advance(1000);
    pacer.onAck("g1:0");
    pacer.onAck("g1:1");
    expect(pacer.isModelSpeaking()).toBe(false);
  });
});

describe("OutputPacer byte handling and disposal", () => {
  it("carries an odd trailing byte into the next push", () => {
    const { clock, pacer, released } = setup();
    const first = Buffer.from([1, 2, 3]);
    const second = Buffer.from([4, 5, 6, 7]);
    pacer.push(first);
    expect(pacer.pendingMs).toBe(2 / BYTES_PER_MS);
    pacer.push(second);
    clock.advance(5000);

    expect(released).toHaveLength(1);
    expect(released[0].pcm).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
    // byte 7 is an incomplete sample and never reaches the client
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
    pacer.push(audio(5000));
    expect(clock.pendingTimerCount).toBe(1);
    const releasedBefore = released.length;

    pacer.dispose();
    expect(clock.pendingTimerCount).toBe(0);
    pacer.push(audio(1000));
    clock.advance(20_000);

    expect(released).toHaveLength(releasedBefore);
    expect(pacer.pendingMs).toBe(0);
    expect(pacer.dropBacklog()).toEqual({ droppedMs: 0 });
    expect(released).toHaveLength(releasedBefore);
  });

  it("leaves no timer behind after the last chunk of a group", () => {
    const { clock, pacer } = setup();
    pacer.push(audio(700));
    clock.advance(10_000);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("OutputPacer hold and release", () => {
  it("stops releasing on hold while the queue keeps growing", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(2000));
    expect(released).toHaveLength(1);
    pacer.hold();
    expect(pacer.isHeld).toBe(true);

    pacer.push(audio(3000));
    clock.advance(10_000);

    expect(released).toHaveLength(1);
    expect(pacer.pendingMs).toBe(1700 + 3000);
    expect(clock.pendingTimerCount).toBe(0);
    expect(pacer.isModelSpeaking()).toBe(true);
  });

  it("resumes at real time on release with the playhead restarted at now", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(5000));
    pacer.hold();
    clock.advance(100);
    pacer.release();

    expect(pacer.isHeld).toBe(false);
    // The playhead restarts at now: one chunk goes out at once, not two.
    expect(released.map((chunk) => chunk.at)).toEqual([0, 100]);

    clock.advance(30_000);
    expect(released.reduce((sum, chunk) => sum + chunk.pcm.length, 0)).toBe(5000 * BYTES_PER_MS);
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("restarts after a long hold like a stall: lead 300 ms, not a catch-up burst", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(300));
    pacer.hold();
    pacer.push(audio(6000));
    clock.advance(5000);
    pacer.release();

    const atRelease = released.filter((chunk) => chunk.at === 5000);
    expect(atRelease).toHaveLength(1);
    clock.advance(299);
    // Real time again: the 5.3 s of queued audio is not released as a catch-up burst.
    expect(released.filter((chunk) => chunk.at >= 5000).length).toBeLessThanOrEqual(2);
  });

  it("does not close the open group on a pause longer than the group gap while held", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(100));
    clock.advance(500);
    expect(released).toHaveLength(1);
    expect(released[0].isLast).toBe(true);

    const second = setup();
    second.pacer.push(audio(400));
    second.pacer.hold();
    second.clock.advance(2000);
    second.pacer.push(audio(100));

    expect(second.released).toHaveLength(1);
    expect(second.released[0].isLast).toBe(false);
  });

  it("forgets unacknowledged chunks on hold because the client flushes its playback", () => {
    const { pacer } = setup();
    pacer.push(audio(1000));
    expect(pacer.unackedChunks).toBe(1);
    pacer.hold();

    expect(pacer.unackedChunks).toBe(0);
  });

  it("treats hold twice, release without hold and release twice as no-ops", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(2000));
    pacer.release();
    expect(released).toHaveLength(1);

    pacer.hold();
    pacer.hold();
    pacer.release();
    const afterFirstRelease = released.length;
    pacer.release();

    expect(released).toHaveLength(afterFirstRelease);
    clock.advance(10_000);
    expect(released.filter((chunk) => chunk.isLast)).toHaveLength(1);
  });

  it("drops the backlog while held and stays held", () => {
    const { clock, pacer, released } = setup();
    pacer.push(audio(2000));
    pacer.hold();

    expect(pacer.dropBacklog()).toEqual({ droppedMs: 1700 });
    // The open group is closed with a marker so the client retires it.
    expect(released[released.length - 1].isLast).toBe(true);
    expect(pacer.isHeld).toBe(true);

    pacer.push(audio(500));
    clock.advance(5000);
    expect(released).toHaveLength(2);

    pacer.release();
    clock.advance(5000);
    expect(released.reduce((sum, chunk) => sum + chunk.pcm.length, 0)).toBe(
      (300 + PACER_GROUP_END_MARKER_MS + 500) * BYTES_PER_MS,
    );
  });

  it("releases an unfinished tail with isLast after the hold ends", () => {
    const { clock, pacer, released } = setup();
    pacer.hold();
    pacer.push(audio(150));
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
