import { describe, expect, it } from "vitest";
import { LocalSpeechDetector, LOCAL_SPEECH_SAMPLE_RATE_HZ } from "./local-speech-detector.js";
import {
  chunkBuffer,
  concat,
  mix,
  seededRandom,
  silence,
  sineBurst,
  toPcm16,
  whiteNoise,
} from "./test-utils/synthetic-audio.js";

const RATE = LOCAL_SPEECH_SAMPLE_RATE_HZ;

interface DetectorEvent {
  type: "started" | "stopped";
  atMs: number;
}

function createDetector(
  params: ConstructorParameters<typeof LocalSpeechDetector>[0]["params"] = {},
) {
  const events: DetectorEvent[] = [];
  const detector: LocalSpeechDetector = new LocalSpeechDetector({
    params,
    onSpeechStarted: () => events.push({ type: "started", atMs: detector.positionMs }),
    onSpeechStopped: () => events.push({ type: "stopped", atMs: detector.positionMs }),
  });
  return { detector, events };
}

function run(signal: ArrayLike<number>, chunkSizes: readonly number[] = [6400]) {
  const { detector, events } = createDetector();
  for (const chunk of chunkBuffer(toPcm16(signal), chunkSizes)) {
    detector.push(chunk);
  }
  return { detector, events };
}

describe("LocalSpeechDetector", () => {
  it("stays silent on digital silence", () => {
    const { events, detector } = run(silence(5000, RATE));
    expect(events).toEqual([]);
    expect(detector.isSpeaking).toBe(false);
  });

  it.each([10, 60, 200, 600, 1500])("ignores steady noise at rms %i", (level) => {
    const random = seededRandom(level);
    const { events, detector } = run(whiteNoise(level, 8000, RATE, random));
    expect(events).toEqual([]);
    expect(detector.noiseFloor).toBeGreaterThanOrEqual(Math.max(15, level * 0.7));
    expect(detector.noiseFloor).toBeLessThanOrEqual(Math.max(15, level * 1.3));
  });

  it("triggers on a 300 ms burst and stops after the 500 ms hangover", () => {
    const signal = concat(
      silence(1000, RATE),
      sineBurst(3000, 220, 300, RATE),
      silence(1500, RATE),
    );
    const { events } = run(signal);

    expect(events.map((event) => event.type)).toEqual(["started", "stopped"]);
    // onset at 1000 ms; the start needs 120 ms of loud frames
    expect(events[0].atMs).toBe(1120);
    // burst ends at 1300 ms; stop after 500 ms of quiet frames
    expect(events[1].atMs).toBe(1800);
  });

  it.each([20, 60, 100])("ignores a %i ms click", (clickMs) => {
    const signal = concat(
      silence(1000, RATE),
      sineBurst(8000, 1000, clickMs, RATE),
      silence(2000, RATE),
    );
    expect(run(signal).events).toEqual([]);
  });

  it("triggers on a 140 ms burst", () => {
    const signal = concat(
      silence(1000, RATE),
      sineBurst(3000, 200, 140, RATE),
      silence(2000, RATE),
    );
    expect(run(signal).events.map((event) => event.type)).toEqual(["started", "stopped"]);
  });

  it("ignores repeated clicks separated by more than the start gap", () => {
    const click = sineBurst(8000, 1000, 40, RATE);
    const signal = concat(
      silence(1000, RATE),
      click,
      silence(200, RATE),
      click,
      silence(200, RATE),
      click,
      silence(2000, RATE),
    );
    expect(run(signal).events).toEqual([]);
  });

  it("treats syllable pauses shorter than the hangover as one utterance", () => {
    const syllable = sineBurst(2500, 180, 160, RATE);
    const signal = concat(
      silence(1000, RATE),
      syllable,
      silence(200, RATE),
      syllable,
      silence(300, RATE),
      syllable,
      silence(2000, RATE),
    );
    expect(run(signal).events.map((event) => event.type)).toEqual(["started", "stopped"]);
  });

  it("separates utterances that are more than the hangover apart", () => {
    const burst = sineBurst(3000, 200, 400, RATE);
    const signal = concat(
      silence(1000, RATE),
      burst,
      silence(1000, RATE),
      burst,
      silence(1000, RATE),
    );
    expect(run(signal).events.map((event) => event.type)).toEqual([
      "started",
      "stopped",
      "started",
      "stopped",
    ]);
  });

  it("detects speech-like bursts over noise at 10 dB SNR", () => {
    const random = seededRandom(7);
    const noiseRms = 300;
    const speechRms = noiseRms * Math.pow(10, 10 / 20);
    const total = 6000;
    const noise = whiteNoise(noiseRms, total, RATE, random);
    const speech = concat(
      silence(2000, RATE),
      sineBurst(speechRms, 200, 500, RATE),
      silence(3500, RATE),
    );
    const { events } = run(mix(noise, speech));

    expect(events.map((event) => event.type)).toEqual(["started", "stopped"]);
    expect(events[0].atMs).toBeGreaterThanOrEqual(2120);
    expect(events[0].atMs).toBeLessThanOrEqual(2200);
  });

  it("produces the same events for any chunking, including odd sizes", () => {
    const random = seededRandom(11);
    const signal = mix(
      whiteNoise(150, 6000, RATE, random),
      concat(
        silence(1500, RATE),
        sineBurst(2000, 200, 350, RATE),
        silence(1000, RATE),
        sineBurst(2000, 300, 800, RATE),
        silence(2350, RATE),
      ),
    );
    const reference = run(signal, [signal.length * 2]).events;
    expect(reference.map((event) => event.type)).toEqual([
      "started",
      "stopped",
      "started",
      "stopped",
    ]);

    for (const sizes of [[1], [3], [641], [7, 1, 1000], [4096], [319, 2]]) {
      expect(run(signal, sizes).events).toEqual(reference);
    }
  });

  it("follows slow noise drift without triggering", () => {
    const random = seededRandom(3);
    const parts: Float64Array[] = [];
    for (let second = 0; second < 40; second += 1) {
      parts.push(whiteNoise(100 + second * 15, 1000, RATE, random));
    }
    const { events, detector } = run(concat(...parts));
    expect(events).toEqual([]);
    expect(detector.noiseFloor).toBeGreaterThan(500);
  });

  it("treats a lasting noise step as speech first, then adapts and stops", () => {
    const random = seededRandom(5);
    const signal = concat(
      whiteNoise(100, 3000, RATE, random),
      whiteNoise(1000, 25_000, RATE, random),
      whiteNoise(1000, 2000, RATE, random),
    );
    const { events, detector } = run(signal);

    expect(events.map((event) => event.type)).toEqual(["started", "stopped"]);
    expect(detector.isSpeaking).toBe(false);
  });

  it("does not detect during the warm-up window", () => {
    const signal = concat(sineBurst(3000, 200, 200, RATE), silence(2000, RATE));
    expect(run(signal).events).toEqual([]);
  });

  it("clamps the noise floor to its bounds", () => {
    const random = seededRandom(9);
    const { detector } = createDetector({ minNoiseFloor: 50, maxNoiseFloor: 400 });
    detector.push(toPcm16(whiteNoise(2000, 2000, RATE, random)));
    expect(detector.noiseFloor).toBe(400);
    detector.reset();
    detector.push(toPcm16(silence(2000, RATE)));
    expect(detector.noiseFloor).toBe(50);
  });

  it("reset drops speech state without firing stop and re-runs the warm-up", () => {
    const { detector, events } = createDetector();
    detector.push(toPcm16(silence(1000, RATE)));
    detector.push(toPcm16(sineBurst(3000, 200, 400, RATE)));
    expect(detector.isSpeaking).toBe(true);

    detector.reset();
    expect(detector.isSpeaking).toBe(false);
    expect(detector.positionMs).toBe(0);
    expect(events.map((event) => event.type)).toEqual(["started"]);

    detector.push(toPcm16(sineBurst(3000, 200, 200, RATE)));
    detector.push(toPcm16(silence(2000, RATE)));
    expect(events.map((event) => event.type)).toEqual(["started"]);
  });

  it("drops a carried odd byte on reset", () => {
    const { detector } = createDetector();
    detector.push(Buffer.from([1, 0, 5]));
    detector.reset();
    detector.push(toPcm16(silence(100, RATE)));
    expect(detector.positionMs).toBe(100);
  });
});
