import { describe, expect, it } from "vitest";
import { Pcm16Upsampler16To24 } from "./audio-resample.js";

function toPcm(samples: readonly number[]): Buffer {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer;
}

function fromPcm(buffer: Buffer): number[] {
  const samples: number[] = [];
  for (let offset = 0; offset + 1 < buffer.length; offset += 2) {
    samples.push(buffer.readInt16LE(offset));
  }
  return samples;
}

function sineSamples(count: number): number[] {
  return Array.from({ length: count }, (_, index) =>
    Math.round(12000 * Math.sin((2 * Math.PI * 440 * index) / 16000)),
  );
}

function resampleInChunks(input: Buffer, chunkSizes: readonly number[]): Buffer {
  const upsampler = new Pcm16Upsampler16To24();
  const parts: Buffer[] = [];
  let offset = 0;
  let sizeIndex = 0;
  while (offset < input.length) {
    const size = chunkSizes[sizeIndex % chunkSizes.length];
    parts.push(upsampler.push(input.subarray(offset, offset + size)));
    offset += size;
    sizeIndex += 1;
  }
  return Buffer.concat(parts);
}

describe("Pcm16Upsampler16To24", () => {
  it("interpolates linearly at a 3:2 ratio", () => {
    const upsampler = new Pcm16Upsampler16To24();

    const output = fromPcm(upsampler.push(toPcm([0, 300, 600, 900])));

    // Output k sits at input position 2k/3: 0, 2/3, 4/3, 2 (plus lookahead lag of one sample).
    expect(output).toEqual([0, 200, 400, 600, 800]);
  });

  it("returns an empty buffer until it has two samples", () => {
    const upsampler = new Pcm16Upsampler16To24();

    expect(upsampler.push(Buffer.alloc(0))).toHaveLength(0);
    expect(upsampler.push(toPcm([1000]))).toHaveLength(0);
    expect(fromPcm(upsampler.push(toPcm([1300])))).toEqual([1000, 1200]);
  });

  it("produces the same output for any chunking as for one shot", () => {
    const input = toPcm(sineSamples(1601));
    const oneShot = resampleInChunks(input, [input.length]);

    for (const chunking of [[2], [4], [6], [640], [320, 322, 2, 8], [1, 3, 5, 7, 11, 13], [1]]) {
      expect(resampleInChunks(input, chunking).equals(oneShot)).toBe(true);
    }
  });

  it("keeps the output length within one sample of floor(total * 3 / 2)", () => {
    for (const total of [1, 2, 3, 4, 5, 159, 160, 161, 1600, 1601]) {
      const input = toPcm(sineSamples(total));
      const output = resampleInChunks(input, [7, 2, 40]);

      expect(Math.abs(output.length / 2 - Math.floor((total * 3) / 2))).toBeLessThanOrEqual(1);
    }
  });

  it("carries a dangling byte across chunks without corrupting samples", () => {
    const input = toPcm([-32768, 32767, -1, 1, 0]);
    const oneShot = resampleInChunks(input, [input.length]);

    expect(resampleInChunks(input, [3, 1, 4, 2]).equals(oneShot)).toBe(true);
  });

  it("has no discontinuity at chunk boundaries", () => {
    const input = toPcm(sineSamples(480));
    const chunked = fromPcm(resampleInChunks(input, [98]));
    const oneShot = fromPcm(resampleInChunks(input, [input.length]));

    expect(chunked).toEqual(oneShot);
    const maxStep = Math.max(
      ...chunked.slice(1).map((value, index) => Math.abs(value - chunked[index])),
    );
    expect(maxStep).toBeLessThan(1500);
  });

  it("starts fresh after reset()", () => {
    const upsampler = new Pcm16Upsampler16To24();
    upsampler.push(toPcm([5000, -5000, 7]));
    upsampler.push(Buffer.from([1]));

    upsampler.reset();

    expect(fromPcm(upsampler.push(toPcm([0, 300, 600, 900])))).toEqual([0, 200, 400, 600, 800]);
  });
});
