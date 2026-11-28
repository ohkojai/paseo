import { describe, expect, it } from "vitest";
import { AssistantPlayback, type AssistantAudioChunk } from "./assistant-playback.js";

/** 24 kHz PCM16 mono: 48 bytes per millisecond. */
function audio(ms: number): Buffer {
  return Buffer.alloc(ms * 48, 1);
}

function createPlayback(chunkTargetMs = 100) {
  const chunks: AssistantAudioChunk[] = [];
  let groupCounter = 0;
  const playback = new AssistantPlayback({
    emitChunk: (chunk) => chunks.push(chunk),
    createGroupId: () => {
      groupCounter += 1;
      return `g${groupCounter}`;
    },
    chunkTargetMs,
  });
  return { playback, chunks };
}

function summarize(chunks: AssistantAudioChunk[]) {
  return chunks.map((chunk) => ({
    id: chunk.id,
    group: chunk.groupId,
    index: chunk.chunkIndex,
    last: chunk.isLastChunk,
    ms: chunk.pcm24k.length / 48,
  }));
}

describe("AssistantPlayback chunking", () => {
  it("batches deltas into chunks and flags only the final one when the item ends", () => {
    const { playback, chunks } = createPlayback();

    for (let delta = 0; delta < 7; delta += 1) {
      playback.push("item_a", audio(50));
    }
    expect(summarize(chunks)).toEqual([
      { id: "g1:0", group: "g1", index: 0, last: false, ms: 100 },
      { id: "g1:1", group: "g1", index: 1, last: false, ms: 100 },
    ]);

    playback.endItem("item_a");

    expect(summarize(chunks).slice(2)).toEqual([
      { id: "g1:2", group: "g1", index: 2, last: false, ms: 100 },
      { id: "g1:3", group: "g1", index: 3, last: true, ms: 50 },
    ]);
  });

  it("flags the held chunk as last when the item ends on a chunk boundary", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(100));
    playback.push("item_a", audio(100));
    playback.endItem("item_a");

    expect(summarize(chunks)).toEqual([
      { id: "g1:0", group: "g1", index: 0, last: false, ms: 100 },
      { id: "g1:1", group: "g1", index: 1, last: true, ms: 100 },
    ]);
  });

  it("holds a short item back until it ends", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(40));
    expect(chunks).toHaveLength(0);

    playback.endItem("item_a");

    expect(summarize(chunks)).toEqual([{ id: "g1:0", group: "g1", index: 0, last: true, ms: 40 }]);
  });

  it("closes the previous item when audio for another item starts", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(30));
    playback.push("item_b", audio(30));

    expect(summarize(chunks)).toEqual([{ id: "g1:0", group: "g1", index: 0, last: true, ms: 30 }]);

    playback.endAll();

    expect(summarize(chunks)[1]).toEqual({ id: "g2:0", group: "g2", index: 0, last: true, ms: 30 });
  });

  it("ignores empty deltas and audio for an item that already ended", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", Buffer.alloc(0));
    playback.push("item_a", audio(10));
    playback.endItem("item_a");
    playback.push("item_a", audio(10));
    playback.endItem("item_a");

    expect(chunks).toHaveLength(1);
  });
});

describe("AssistantPlayback acknowledgements and interruption", () => {
  it("reports the acknowledged position per item, counting unsent audio as unheard", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(100));
    playback.push("item_a", audio(100));
    playback.push("item_a", audio(100));
    playback.endItem("item_a");
    playback.push("item_b", audio(100));
    playback.push("item_b", audio(70));
    expect(chunks.map((chunk) => chunk.id)).toEqual(["g1:0", "g1:1", "g1:2"]);

    expect(playback.acknowledge("g1:0")).toBe(true);
    expect(playback.acknowledge("g1:1")).toBe(true);

    expect(playback.interrupt()).toEqual([
      { itemId: "item_a", audioEndMs: 200 },
      { itemId: "item_b", audioEndMs: 0 },
    ]);
  });

  it("does not truncate an item that was fully acknowledged", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(100));
    playback.endItem("item_a");
    playback.acknowledge(chunks[0].id);
    expect(playback.hasOutstandingAudio).toBe(false);

    expect(playback.interrupt()).toEqual([]);
  });

  it("truncates a still-streaming item at its acknowledged position even when nothing is unacked", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(100));
    playback.push("item_a", audio(100));
    playback.acknowledge(chunks[0].id);

    expect(playback.interrupt()).toEqual([{ itemId: "item_a", audioEndMs: 100 }]);
  });

  it("drops unsent audio on interrupt and ignores acknowledgements afterwards", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(150));
    const truncations = playback.interrupt();
    playback.endAll();

    expect(truncations).toEqual([{ itemId: "item_a", audioEndMs: 0 }]);
    expect(chunks).toHaveLength(0);
    expect(playback.acknowledge("g1:0")).toBe(false);
    expect(playback.hasOutstandingAudio).toBe(false);
  });

  it("ignores unknown and duplicate acknowledgements", () => {
    const { playback, chunks } = createPlayback();

    playback.push("item_a", audio(100));
    playback.push("item_a", audio(100));

    expect(playback.acknowledge("nope:0")).toBe(false);
    expect(playback.acknowledge("g1:7")).toBe(false);
    expect(playback.acknowledge(chunks[0].id)).toBe(true);
    expect(playback.acknowledge(chunks[0].id)).toBe(false);
  });

  it("asks for a zero truncation once for audio that arrives after the interruption", () => {
    const { playback } = createPlayback();
    playback.push("item_a", audio(100));
    playback.interrupt();

    expect(playback.truncationForLateAudio("item_a")).toBeNull();
    expect(playback.truncationForLateAudio("item_b")).toEqual({ itemId: "item_b", audioEndMs: 0 });
    expect(playback.truncationForLateAudio("item_b")).toBeNull();
  });

  it("reset forgets items without producing truncations", () => {
    const { playback } = createPlayback();
    playback.push("item_a", audio(100));

    playback.reset();

    expect(playback.hasOutstandingAudio).toBe(false);
    expect(playback.interrupt()).toEqual([]);
  });
});
