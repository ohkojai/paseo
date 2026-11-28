import { describe, expect, it } from "vitest";
import { OutputSpeechGate, type OutputSpeechGateOptions } from "./output-speech-gate.js";
import {
  chunkBuffer,
  concat,
  seededRandom,
  silence,
  sineBurst,
  toPcm16,
  whiteNoise,
} from "./test-utils/synthetic-audio.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const RATE = 24000;
const FRAME_BYTES = 4800;

function setup(options: OutputSpeechGateOptions = {}) {
  const clock = new ManualClock(0);
  const gate = new OutputSpeechGate({ clock, ...options });
  return { clock, gate };
}

function speech(rms: number, ms: number): Float64Array {
  return sineBurst(rms, 220, ms, RATE);
}

function floor(rms: number, ms: number, seed = 1): Float64Array {
  return whiteNoise(rms, ms, RATE, seededRandom(seed));
}

function forwardedMs(frames: Buffer[]): number {
  return frames.reduce((sum, frame) => sum + frame.length, 0) / 48;
}

/** A frame of constant-amplitude samples has an rms equal to the amplitude. */
function constantFrame(amplitude: number): Buffer {
  return toPcm16(new Float64Array(2400).fill(amplitude));
}

describe("OutputSpeechGate quiet audio", () => {
  it("drops digital silence and never reports speech", () => {
    const { gate } = setup();
    const out = gate.process(toPcm16(silence(2000, RATE)));

    expect(out).toEqual([]);
    expect(gate.isSpeaking).toBe(false);
    expect(gate.lastLoudAt).toBeNull();
    expect(gate.msSinceLastLoud()).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([18, 22, 29])("drops an idle floor at rms %i", (rms) => {
    const { gate } = setup();
    expect(gate.process(toPcm16(floor(rms, 1500)))).toEqual([]);
    expect(gate.isSpeaking).toBe(false);
  });

  it("drops a tail just under the threshold and keeps one at the threshold", () => {
    const quiet = setup();
    expect(quiet.gate.process(constantFrame(99))).toEqual([]);
    expect(quiet.gate.isSpeaking).toBe(false);

    const loud = setup();
    const out = loud.gate.process(constantFrame(100));
    expect(out).toHaveLength(1);
    expect(loud.gate.isSpeaking).toBe(true);
  });

  it("honors a custom speechRms", () => {
    const { gate } = setup({ speechRms: 300 });
    expect(gate.process(toPcm16(speech(250, 200)))).toEqual([]);
    // The loud frame plus the 100 ms pre-roll of the 250 rms frame before it.
    expect(gate.process(toPcm16(speech(350, 100)))).toHaveLength(2);
  });
});

describe("OutputSpeechGate speech segments", () => {
  it.each([500, 1200, 4400])("forwards speech at rms %i", (rms) => {
    const { gate } = setup();
    const pcm = toPcm16(speech(rms, 500));
    const out = gate.process(pcm);

    expect(Buffer.concat(out).equals(pcm)).toBe(true);
    expect(gate.isSpeaking).toBe(true);
  });

  it("forwards the 300 ms hangover after speech and then goes quiet", () => {
    const { gate } = setup();
    const out = gate.process(toPcm16(concat(speech(900, 500), silence(1000, RATE))));

    expect(forwardedMs(out)).toBe(500 + 300);
    expect(gate.isSpeaking).toBe(false);
  });

  it("reports speaking through the hangover and clears on its last frame", () => {
    const { gate } = setup();
    gate.process(toPcm16(speech(900, 200)));
    gate.process(toPcm16(silence(200, RATE)));
    expect(gate.isSpeaking).toBe(true);
    gate.process(toPcm16(silence(100, RATE)));
    expect(gate.isSpeaking).toBe(false);
  });

  it("bridges in-word dips shorter than the hangover", () => {
    const { gate } = setup();
    const pcm = toPcm16(
      concat(
        speech(2500, 300),
        floor(40, 200, 2),
        speech(3000, 300),
        floor(20, 200, 3),
        speech(1500, 200),
        floor(60, 300, 4),
        speech(800, 100),
      ),
    );
    const out = gate.process(pcm);

    expect(Buffer.concat(out).equals(pcm)).toBe(true);
    expect(gate.isSpeaking).toBe(true);
  });

  it("splits at a pause longer than the hangover and pre-rolls the next segment", () => {
    const { gate } = setup();
    const out = gate.process(
      toPcm16(concat(speech(900, 300), silence(700, RATE), speech(900, 300))),
    );

    // 300 speech + 300 hangover; of the 400 ms dropped, the last 100 ms is pre-roll; 300 speech.
    expect(forwardedMs(out)).toBe(300 + 300 + 100 + 300);
    expect(gate.droppedMs).toBe(300);
  });

  it("counts dropped quiet audio, including frames discarded without a pre-roll", () => {
    const withPreRoll = setup();
    withPreRoll.gate.process(toPcm16(silence(500, RATE)));
    // The newest quiet frame is held as pre-roll, not dropped.
    expect(withPreRoll.gate.droppedMs).toBe(400);

    const withoutPreRoll = setup({ preRollMs: 0 });
    withoutPreRoll.gate.process(toPcm16(silence(500, RATE)));
    expect(withoutPreRoll.gate.droppedMs).toBe(500);
  });

  it("pre-rolls exactly 100 ms before a speech start", () => {
    const { gate } = setup();
    const lead = floor(25, 600, 5);
    const body = speech(900, 300);
    const out = gate.process(toPcm16(concat(lead, body)));

    expect(out).toHaveLength(4);
    expect(out[0].equals(toPcm16(lead.subarray(lead.length - 2400)))).toBe(true);
    expect(Buffer.concat(out.slice(1)).equals(toPcm16(body))).toBe(true);
  });

  it("has no pre-roll when speech is the first audio", () => {
    const { gate } = setup();
    expect(gate.process(toPcm16(speech(900, 100)))).toHaveLength(1);
  });

  it("does not replay hangover frames as pre-roll for an immediate restart", () => {
    const { gate } = setup();
    const out = gate.process(
      toPcm16(concat(speech(900, 100), silence(300, RATE), speech(900, 100))),
    );

    expect(forwardedMs(out)).toBe(100 + 300 + 100);
  });

  it("supports a custom hangover and pre-roll", () => {
    const { gate } = setup({ hangoverMs: 100, preRollMs: 200 });
    const out = gate.process(
      toPcm16(concat(silence(500, RATE), speech(900, 100), silence(500, RATE))),
    );

    expect(forwardedMs(out)).toBe(200 + 100 + 100);
  });

  it("supports a zero pre-roll", () => {
    const { gate } = setup({ preRollMs: 0 });
    const out = gate.process(toPcm16(concat(silence(500, RATE), speech(900, 100))));
    expect(forwardedMs(out)).toBe(100);
  });
});

describe("OutputSpeechGate chunking", () => {
  const stream = toPcm16(
    concat(
      floor(22, 700, 7),
      speech(2000, 600),
      floor(50, 200, 8),
      speech(3500, 400),
      silence(900, RATE),
      speech(600, 300),
      floor(20, 500, 9),
    ),
  );
  const whole = Buffer.concat(setup().gate.process(stream));

  it.each([
    [[1]],
    [[3]],
    [[4799, 1, 4801]],
    [[7, 1111, 33, 9999]],
    [[FRAME_BYTES]],
    [[FRAME_BYTES * 3 + 1]],
  ])("forwards the same audio with chunk sizes %j", (sizes) => {
    const { gate } = setup();
    const out = chunkBuffer(stream, sizes).flatMap((chunk) => gate.process(chunk));
    expect(Buffer.concat(out).equals(whole)).toBe(true);
  });

  it("returns nothing for a partial frame and completes it with the next chunk", () => {
    const { gate } = setup();
    const frame = toPcm16(speech(900, 100));
    expect(gate.process(frame.subarray(0, 2399))).toEqual([]);
    expect(gate.process(frame.subarray(2399, 2400))).toEqual([]);
    const out = gate.process(frame.subarray(2400));
    expect(out).toHaveLength(1);
    expect(out[0].equals(frame)).toBe(true);
  });

  it("ignores empty chunks and does not alias the caller's buffer", () => {
    const { gate } = setup();
    expect(gate.process(Buffer.alloc(0))).toEqual([]);
    const frame = toPcm16(speech(900, 100));
    const [out] = gate.process(frame);
    frame.fill(0);
    expect(out.equals(toPcm16(speech(900, 100)))).toBe(true);
  });
});

describe("OutputSpeechGate clock", () => {
  it("measures time since the last loud frame on the injected clock", () => {
    const { clock, gate } = setup();
    clock.advance(1000);
    gate.process(toPcm16(speech(900, 100)));

    expect(gate.lastLoudAt).toBe(1000);
    expect(gate.msSinceLastLoud()).toBe(0);
    clock.advance(250);
    expect(gate.msSinceLastLoud()).toBe(250);

    gate.process(toPcm16(silence(100, RATE)));
    expect(gate.lastLoudAt).toBe(1000);
  });

  it("reset clears speech state, carried bytes and the loud timestamp", () => {
    const { clock, gate } = setup();
    gate.process(toPcm16(floor(25, 100, 1)));
    gate.process(toPcm16(speech(900, 150)));
    clock.advance(500);
    gate.reset();

    expect(gate.isSpeaking).toBe(false);
    expect(gate.lastLoudAt).toBeNull();
    expect(gate.msSinceLastLoud()).toBe(Number.POSITIVE_INFINITY);
    expect(gate.droppedMs).toBe(0);
    // The carried half frame and the pre-roll are gone: only the new frame comes out.
    expect(gate.process(toPcm16(speech(900, 100)))).toHaveLength(1);
  });
});
