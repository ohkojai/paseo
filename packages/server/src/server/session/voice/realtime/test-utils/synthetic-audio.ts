/** Deterministic synthetic PCM16 mono signals for audio unit tests. */

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function toPcm16(samples: ArrayLike<number>): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let index = 0; index < samples.length; index += 1) {
    const value = Math.max(-32768, Math.min(32767, Math.round(samples[index])));
    out.writeInt16LE(value, index * 2);
  }
  return out;
}

export function msToSamples(ms: number, sampleRateHz: number): number {
  return Math.round((ms * sampleRateHz) / 1000);
}

export function silence(ms: number, sampleRateHz: number): Float64Array {
  return new Float64Array(msToSamples(ms, sampleRateHz));
}

/** Gaussian noise with the given RMS (sum of 12 uniforms, unit variance). */
export function whiteNoise(
  rms: number,
  ms: number,
  sampleRateHz: number,
  random: () => number,
): Float64Array {
  const out = new Float64Array(msToSamples(ms, sampleRateHz));
  for (let index = 0; index < out.length; index += 1) {
    let sum = -6;
    for (let k = 0; k < 12; k += 1) {
      sum += random();
    }
    out[index] = sum * rms;
  }
  return out;
}

/** Sine with the given RMS. */
export function sineBurst(
  rms: number,
  frequencyHz: number,
  ms: number,
  sampleRateHz: number,
): Float64Array {
  const out = new Float64Array(msToSamples(ms, sampleRateHz));
  const amplitude = rms * Math.SQRT2;
  for (let index = 0; index < out.length; index += 1) {
    out[index] = amplitude * Math.sin((2 * Math.PI * frequencyHz * index) / sampleRateHz);
  }
  return out;
}

export function concat(...parts: ArrayLike<number>[]): Float64Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Float64Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part as ArrayLike<number> & Iterable<number>, offset);
    offset += part.length;
  }
  return out;
}

export function mix(a: ArrayLike<number>, b: ArrayLike<number>): Float64Array {
  const out = new Float64Array(Math.max(a.length, b.length));
  for (let index = 0; index < out.length; index += 1) {
    out[index] = (a[index] ?? 0) + (b[index] ?? 0);
  }
  return out;
}

/** Splits a buffer into chunks of the given byte sizes, cycling through `sizes`. */
export function chunkBuffer(buffer: Buffer, sizes: readonly number[]): Buffer[] {
  const chunks: Buffer[] = [];
  let offset = 0;
  let index = 0;
  while (offset < buffer.length) {
    const size = sizes[index % sizes.length];
    chunks.push(buffer.subarray(offset, offset + size));
    offset += size;
    index += 1;
  }
  return chunks;
}
