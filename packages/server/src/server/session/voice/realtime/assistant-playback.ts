import { REALTIME_AUDIO_SAMPLE_RATE_HZ } from "./vendor/realtime-vendor.js";

/** PCM16 mono bytes per millisecond at the vendor's 24 kHz. */
const BYTES_PER_MS = (REALTIME_AUDIO_SAMPLE_RATE_HZ * 2) / 1000;

export const ASSISTANT_CHUNK_TARGET_MS = 300;
const MAX_TRACKED_ITEMS = 64;
const MAX_TRUNCATED_ITEM_IDS = 256;

export interface AssistantAudioChunk {
  /** `${groupId}:${chunkIndex}`; the client acknowledges this id with `audio_played`. */
  id: string;
  /** One group per assistant audio item, so acks map back to the item for truncation. */
  groupId: string;
  chunkIndex: number;
  isLastChunk: boolean;
  pcm24k: Buffer;
}

export interface AssistantTruncation {
  itemId: string;
  audioEndMs: number;
}

export interface AssistantPlaybackOptions {
  emitChunk: (chunk: AssistantAudioChunk) => void;
  createGroupId: () => string;
  chunkTargetMs?: number;
}

interface ItemPlayback {
  groupId: string;
  nextChunkIndex: number;
  /** A full chunk kept back until we know whether another follows, so the last one can be flagged. */
  held: Buffer | null;
  building: Buffer[];
  buildingBytes: number;
  receivedBytes: number;
  ackedBytes: number;
  unackedChunkBytes: Map<string, number>;
  ended: boolean;
}

/**
 * Turns the vendor's audio deltas (which arrive ~9x faster than real time) into ordered client
 * chunks and tracks, per assistant item, how much audio was received and how much the client
 * confirmed playing. The vendor must be told the confirmed amount when the user interrupts.
 */
export class AssistantPlayback {
  private readonly emitChunk: (chunk: AssistantAudioChunk) => void;
  private readonly createGroupId: () => string;
  private readonly chunkTargetBytes: number;
  private readonly items = new Map<string, ItemPlayback>();
  private readonly itemIdByGroupId = new Map<string, string>();
  private readonly truncatedItemIds = new Set<string>();
  private openItemId: string | null = null;

  constructor(options: AssistantPlaybackOptions) {
    this.emitChunk = options.emitChunk;
    this.createGroupId = options.createGroupId;
    this.chunkTargetBytes = Math.round(
      (options.chunkTargetMs ?? ASSISTANT_CHUNK_TARGET_MS) * BYTES_PER_MS,
    );
  }

  /** True while any assistant audio was received that the client has not confirmed playing. */
  get hasOutstandingAudio(): boolean {
    return this.items.size > 0;
  }

  push(itemId: string, pcm24k: Buffer): void {
    if (pcm24k.length === 0) {
      return;
    }
    if (this.openItemId !== null && this.openItemId !== itemId) {
      this.endItem(this.openItemId);
    }
    const item = this.items.get(itemId) ?? this.openItem(itemId);
    if (item.ended) {
      return;
    }
    this.openItemId = itemId;
    item.receivedBytes += pcm24k.length;
    item.building.push(pcm24k);
    item.buildingBytes += pcm24k.length;
    if (item.buildingBytes >= this.chunkTargetBytes) {
      if (item.held) {
        this.emitItemChunk(item, item.held, false);
      }
      item.held = Buffer.concat(item.building);
      item.building = [];
      item.buildingBytes = 0;
    }
  }

  /** The item's audio is complete: flushes what is held, flagging the final chunk. */
  endItem(itemId: string): void {
    const item = this.items.get(itemId);
    if (!item || item.ended) {
      return;
    }
    item.ended = true;
    if (this.openItemId === itemId) {
      this.openItemId = null;
    }
    if (item.building.length > 0) {
      if (item.held) {
        this.emitItemChunk(item, item.held, false);
      }
      this.emitItemChunk(item, Buffer.concat(item.building), true);
    } else if (item.held) {
      this.emitItemChunk(item, item.held, true);
    }
    item.held = null;
    item.building = [];
    item.buildingBytes = 0;
    this.pruneIfPlayed(itemId, item);
  }

  endAll(): void {
    for (const itemId of this.items.keys()) {
      this.endItem(itemId);
    }
  }

  /** Returns false for ids that are not (or no longer) tracked. */
  acknowledge(chunkId: string): boolean {
    const separator = chunkId.lastIndexOf(":");
    const itemId = this.itemIdByGroupId.get(separator < 0 ? chunkId : chunkId.slice(0, separator));
    const item = itemId === undefined ? undefined : this.items.get(itemId);
    const bytes = item?.unackedChunkBytes.get(chunkId);
    if (itemId === undefined || item === undefined || bytes === undefined) {
      return false;
    }
    item.unackedChunkBytes.delete(chunkId);
    item.ackedBytes += bytes;
    this.pruneIfPlayed(itemId, item);
    return true;
  }

  /**
   * The user interrupted. Drops everything not yet sent and returns, for each item the user did not
   * hear completely, how much of it they did hear (acknowledged chunks only).
   */
  interrupt(): AssistantTruncation[] {
    const truncations: AssistantTruncation[] = [];
    for (const [itemId, item] of this.items) {
      truncations.push({ itemId, audioEndMs: Math.floor(item.ackedBytes / BYTES_PER_MS) });
      this.rememberTruncated(itemId);
    }
    this.reset();
    return truncations;
  }

  /**
   * Audio for an item arrived after the user interrupted its response. Returns the truncation to
   * send, or null when that item was already truncated.
   */
  truncationForLateAudio(itemId: string): AssistantTruncation | null {
    if (this.truncatedItemIds.has(itemId)) {
      return null;
    }
    this.rememberTruncated(itemId);
    return { itemId, audioEndMs: 0 };
  }

  /** Forgets everything without producing truncations (the vendor session it belonged to is gone). */
  reset(): void {
    this.items.clear();
    this.itemIdByGroupId.clear();
    this.openItemId = null;
  }

  private openItem(itemId: string): ItemPlayback {
    if (this.items.size >= MAX_TRACKED_ITEMS) {
      const oldest = this.items.keys().next();
      if (!oldest.done) {
        this.dropItem(oldest.value);
      }
    }
    const item: ItemPlayback = {
      groupId: this.createGroupId(),
      nextChunkIndex: 0,
      held: null,
      building: [],
      buildingBytes: 0,
      receivedBytes: 0,
      ackedBytes: 0,
      unackedChunkBytes: new Map(),
      ended: false,
    };
    this.items.set(itemId, item);
    this.itemIdByGroupId.set(item.groupId, itemId);
    return item;
  }

  private emitItemChunk(item: ItemPlayback, pcm24k: Buffer, isLastChunk: boolean): void {
    const chunkIndex = item.nextChunkIndex;
    item.nextChunkIndex += 1;
    const id = `${item.groupId}:${chunkIndex}`;
    item.unackedChunkBytes.set(id, pcm24k.length);
    this.emitChunk({ id, groupId: item.groupId, chunkIndex, isLastChunk, pcm24k });
  }

  private pruneIfPlayed(itemId: string, item: ItemPlayback): void {
    if (item.ended && item.ackedBytes >= item.receivedBytes) {
      this.dropItem(itemId);
    }
  }

  private dropItem(itemId: string): void {
    const item = this.items.get(itemId);
    if (item) {
      this.itemIdByGroupId.delete(item.groupId);
    }
    this.items.delete(itemId);
  }

  private rememberTruncated(itemId: string): void {
    this.truncatedItemIds.add(itemId);
    if (this.truncatedItemIds.size > MAX_TRUNCATED_ITEM_IDS) {
      const oldest = this.truncatedItemIds.values().next();
      if (!oldest.done) {
        this.truncatedItemIds.delete(oldest.value);
      }
    }
  }
}
