/**
 * Streaming 16 kHz to 24 kHz PCM16 mono upsampler (ratio 3:2). Linear interpolation is
 * click-free but leaves mild imaging above 8 kHz, inaudible for speech. Output lags the input
 * by one sample (the interpolation lookahead).
 */
export class Pcm16Upsampler16To24 {
  private nextOutputIndex = 0;
  private inputCount = 0;
  private previousSample = 0;
  private danglingByte: number | null = null;

  /** Accepts any chunk length, including odd byte counts. */
  push(chunk: Buffer): Buffer {
    let bytes = chunk;
    if (this.danglingByte !== null) {
      bytes = Buffer.concat([Buffer.from([this.danglingByte]), chunk]);
      this.danglingByte = null;
    }
    const sampleCount = bytes.length >> 1;
    if (bytes.length & 1) {
      this.danglingByte = bytes[bytes.length - 1];
    }

    // Upper bound: each input sample yields at most 2 outputs (3 / 2 rounded up).
    const output = Buffer.alloc((sampleCount + 1) * 2 * 2);
    let written = 0;
    for (let index = 0; index < sampleCount; index += 1) {
      const sample = bytes.readInt16LE(index * 2);
      const currentIndex = this.inputCount;
      this.inputCount += 1;
      if (currentIndex > 0) {
        // Outputs whose source position lies between the previous and current input sample.
        while (Math.floor((2 * this.nextOutputIndex) / 3) === currentIndex - 1) {
          const thirds = (2 * this.nextOutputIndex) % 3;
          const value = Math.round((this.previousSample * (3 - thirds) + sample * thirds) / 3);
          output.writeInt16LE(value, written);
          written += 2;
          this.nextOutputIndex += 1;
        }
      }
      this.previousSample = sample;
    }
    return output.subarray(0, written);
  }

  reset(): void {
    this.nextOutputIndex = 0;
    this.inputCount = 0;
    this.previousSample = 0;
    this.danglingByte = null;
  }
}
