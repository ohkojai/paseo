/**
 * Turns events of the one bound agent into injections for the realtime conversation. Pure and
 * host-injected: the bridge never touches a vendor, a socket or the wall clock. The engine wires
 * `sink` to the vendor session, `gate` to its response/speech tracking, and calls `flush()` on
 * `responseDone`, `speechStopped` and a timer tick.
 */
import { systemGuardClock, type GuardClock, type GuardTimerHandle } from "./guards.js";
import { truncateText } from "./timeline-digest.js";
import type {
  RealtimeConversationItem,
  RealtimeResponseOptions,
} from "./vendor/realtime-vendor.js";

export const FINISHED_SUMMARY_MAX_CHARS = 1500;
export const DEFAULT_PROGRESS_MIN_INTERVAL_MS = 8_000;
export const DEFAULT_PERMISSION_REANNOUNCE_MS = 60_000;
export const DEFAULT_MAX_PERMISSION_REANNOUNCEMENTS = 2;
export const DEFAULT_MAX_AGE_MS = 120_000;
export const DEFAULT_MAX_ANNOUNCEMENTS = 2;

const ERROR_MESSAGE_MAX_CHARS = 400;
const PROGRESS_LINE_MAX_CHARS = 240;
const TOOL_NAME_MAX_CHARS = 100;
const PERMISSION_SUMMARY_MAX_CHARS = 300;
const OMISSION_MARKER = "\n[... middle omitted ...]\n";

export interface TurnSummaryInputs {
  /** Last assistant message of the turn, untruncated. Null when the turn produced none. */
  finalAssistantText: string | null;
  toolCallCount: number;
  failedToolCallCount: number;
  /** Distinct paths of completed edit/write tool calls. */
  changedFiles: readonly string[];
}

export type RealtimeBridgeEvent =
  | { type: "turn_finished"; eventId: string; summary: TurnSummaryInputs }
  | {
      type: "permission_requested";
      eventId: string;
      requestId: string;
      tool: string;
      summary: string;
    }
  | { type: "permission_resolved"; requestId: string }
  | { type: "run_error"; eventId: string; message: string }
  | { type: "progress"; eventId: string; line: string };

type QueuedBridgeEvent = Exclude<RealtimeBridgeEvent, { type: "permission_resolved" }>;
type EntryKind = "permission" | "error" | "finished" | "progress";

const KIND_PRIORITY: Record<EntryKind, number> = {
  permission: 0,
  error: 1,
  finished: 2,
  progress: 3,
};

export interface RealtimeBridgeSink {
  /** May throw when the vendor session is not open; the bridge keeps the entry and retries. */
  createItem(item: RealtimeConversationItem): void;
  createResponse(options?: RealtimeResponseOptions): void;
}

export interface RealtimeBridgeGate {
  /**
   * Must report true from the moment `sink.createResponse` was called until the response is done,
   * so the bridge never stacks a second response on one it just requested.
   */
  isResponseActive(): boolean;
  isUserSpeaking(): boolean;
  /** Backed by `ResponseRateCap.tryAcquire`. Called only when everything else allows a response. */
  tryAcquireResponse(): boolean;
}

export type RealtimeBridgeSubscribe = (
  listener: (event: RealtimeBridgeEvent) => void,
) => () => void;

export interface RealtimeEventBridgeOptions {
  sink: RealtimeBridgeSink;
  gate: RealtimeBridgeGate;
  clock?: GuardClock;
  /** Called once from the constructor; its unsubscribe runs on `dispose()`. */
  subscribe?: RealtimeBridgeSubscribe;
  progressMinIntervalMs?: number;
  permissionReannounceMs?: number;
  maxPermissionReannouncements?: number;
  /** Finished and progress entries older than this are never spoken. */
  maxAgeMs?: number;
  /** Spoken announcements per finished/error event across vendor sessions. */
  maxAnnouncements?: number;
}

interface Entry {
  event: QueuedBridgeEvent;
  kind: EntryKind;
  enqueuedAt: number;
  itemSent: boolean;
  spokenPending: boolean;
  announcements: number;
  cancelRetried: boolean;
  reannounceTimer: GuardTimerHandle | null;
}

function kindOf(event: QueuedBridgeEvent): EntryKind {
  switch (event.type) {
    case "permission_requested":
      return "permission";
    case "run_error":
      return "error";
    case "turn_finished":
      return "finished";
    case "progress":
      return "progress";
  }
}

function sliceEnd(text: string, end: number): string {
  const lastCode = end > 0 ? text.charCodeAt(end - 1) : 0;
  return lastCode >= 0xd800 && lastCode <= 0xdbff ? text.slice(0, end - 1) : text.slice(0, end);
}

function sliceStart(text: string, start: number): string {
  const code = start < text.length ? text.charCodeAt(start) : 0;
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(start + 1) : text.slice(start);
}

/** Keeps the head (60%) and the tail of `text` within `maxChars`, marking the cut. */
export function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const budget = maxChars - OMISSION_MARKER.length;
  if (budget < 2) {
    return truncateText(text, maxChars);
  }
  const headChars = Math.ceil(budget * 0.6);
  const tailChars = budget - headChars;
  return `${sliceEnd(text, headChars)}${OMISSION_MARKER}${sliceStart(text, text.length - tailChars)}`;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function describeTurnCounts(summary: TurnSummaryInputs): string {
  const parts: string[] = [];
  if (summary.toolCallCount > 0) {
    const failed =
      summary.failedToolCallCount > 0 ? ` (${summary.failedToolCallCount} failed)` : "";
    parts.push(`${plural(summary.toolCallCount, "tool call")}${failed}`);
  }
  if (summary.changedFiles.length > 0) {
    parts.push(`${plural(summary.changedFiles.length, "file")} changed`);
  }
  return parts.join(", ");
}

function buildItemText(event: QueuedBridgeEvent): string {
  switch (event.type) {
    case "permission_requested":
      return [
        "The coding agent is waiting for permission.",
        `request_id: ${event.requestId}`,
        `tool: ${truncateText(event.tool, TOOL_NAME_MAX_CHARS)}`,
        `request: ${truncateText(event.summary, PERMISSION_SUMMARY_MAX_CHARS)}`,
        "The user can also answer in the app.",
      ].join("\n");
    case "run_error":
      return `The coding agent's run failed: ${truncateText(event.message, ERROR_MESSAGE_MAX_CHARS)}`;
    case "turn_finished": {
      const counts = describeTurnCounts(event.summary);
      const header = `The coding agent finished its turn${counts ? ` (${counts})` : ""}.`;
      const text = event.summary.finalAssistantText?.trim();
      if (!text) {
        return `${header} It produced no final message.`;
      }
      return `${header}\nFinal message:\n${truncateHeadTail(text, FINISHED_SUMMARY_MAX_CHARS)}`;
    }
    case "progress":
      return `Progress: ${truncateText(event.line, PROGRESS_LINE_MAX_CHARS)}`;
  }
}

function announceInstructions(kind: EntryKind, reminder: boolean): string {
  if (reminder) {
    switch (kind) {
      case "permission":
        return "Briefly remind the user that the coding agent is still waiting for permission, and what for. Ask whether to allow or deny.";
      case "error":
        return "Briefly remind the user that the coding agent's run hit an error, and what it was.";
      default:
        return "Briefly remind the user that the coding agent finished, in one short sentence.";
    }
  }
  switch (kind) {
    case "permission":
      return "Announce briefly that the coding agent needs permission and what for, then ask whether to allow or deny. Do not call answer_permission until the user answers.";
    case "error":
      return "Announce briefly that the coding agent's run hit an error, and what it was.";
    default:
      return "Announce briefly that the coding agent finished, and give the gist in one or two sentences.";
  }
}

export class RealtimeEventBridge {
  private readonly sink: RealtimeBridgeSink;
  private readonly gate: RealtimeBridgeGate;
  private readonly clock: GuardClock;
  private readonly progressMinIntervalMs: number;
  private readonly permissionReannounceMs: number;
  private readonly maxPermissionReannouncements: number;
  private readonly maxAgeMs: number;
  private readonly maxAnnouncements: number;

  private readonly entries = new Map<string, Entry>();
  private readonly seenIds = new Set<string>();
  private readonly deliveredIds = new Set<string>();
  private readonly resolvedPermissions = new Set<string>();
  private pendingProgress: Entry | null = null;
  private lastProgressSentAt: number | null = null;
  private progressTimer: GuardTimerHandle | null = null;
  private spokenId: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(options: RealtimeEventBridgeOptions) {
    this.sink = options.sink;
    this.gate = options.gate;
    this.clock = options.clock ?? systemGuardClock;
    this.progressMinIntervalMs = options.progressMinIntervalMs ?? DEFAULT_PROGRESS_MIN_INTERVAL_MS;
    this.permissionReannounceMs =
      options.permissionReannounceMs ?? DEFAULT_PERMISSION_REANNOUNCE_MS;
    this.maxPermissionReannouncements =
      options.maxPermissionReannouncements ?? DEFAULT_MAX_PERMISSION_REANNOUNCEMENTS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    this.maxAnnouncements = options.maxAnnouncements ?? DEFAULT_MAX_ANNOUNCEMENTS;
    this.unsubscribe = options.subscribe?.((event) => this.push(event)) ?? null;
  }

  /** Entries whose item or spoken announcement has not been delivered yet. */
  get pendingCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (this.isPending(entry)) {
        count += 1;
      }
    }
    return this.pendingProgress ? count + 1 : count;
  }

  /** Ids fully delivered over the bridge's lifetime, in delivery order. */
  get delivered(): string[] {
    return [...this.deliveredIds];
  }

  /** Event id of the entry the bridge most recently asked the vendor to speak. */
  get lastSpokenEventId(): string | null {
    return this.spokenId;
  }

  push(event: RealtimeBridgeEvent): void {
    if (this.disposed) {
      return;
    }
    if (event.type === "permission_resolved") {
      this.resolvePermission(event.requestId);
      return;
    }
    if (this.seenIds.has(event.eventId)) {
      return;
    }
    if (event.type === "permission_requested" && this.resolvedPermissions.has(event.requestId)) {
      return;
    }
    this.seenIds.add(event.eventId);
    const kind = kindOf(event);
    const entry: Entry = {
      event,
      kind,
      enqueuedAt: this.clock.now(),
      itemSent: false,
      spokenPending: kind !== "progress",
      announcements: 0,
      cancelRetried: false,
      reannounceTimer: null,
    };
    if (kind === "progress") {
      this.pendingProgress = entry;
    } else {
      this.entries.set(event.eventId, entry);
    }
    this.flush();
  }

  /** Sends what the gate allows. Call on `responseDone`, `speechStopped` and on a timer tick. */
  flush(): void {
    if (this.disposed) {
      return;
    }
    this.pruneCompleted();
    this.flushItems();
    this.flushProgress();
    this.flushSpoken();
  }

  /**
   * The spoken response for `eventId` was cancelled (user speech). The item stays in context; the
   * spoken part is re-queued once with a "remind" instruction. Call `flush()` afterwards.
   */
  onResponseCancelled(eventId: string): void {
    const entry = this.entries.get(eventId);
    if (this.disposed || !entry || entry.kind === "progress" || entry.cancelRetried) {
      return;
    }
    if (entry.spokenPending || entry.announcements === 0) {
      return;
    }
    entry.cancelRetried = true;
    entry.announcements -= 1;
    entry.spokenPending = true;
    this.clearReannounce(entry);
  }

  /**
   * The user stopped the assistant. Nothing queued is spoken any more; the items stay in context
   * (or are still sent silently) so the model can answer if asked.
   */
  dropPendingSpeech(): void {
    if (this.disposed) {
      return;
    }
    for (const entry of this.entries.values()) {
      entry.spokenPending = false;
      this.clearReannounce(entry);
      this.markDeliveredIfSettled(entry);
    }
  }

  /** Entries a new vendor session still owes the model, highest priority first. */
  replayUndelivered(): RealtimeBridgeEvent[] {
    const now = this.clock.now();
    const pending = [...this.entries.values()].filter(
      (entry) => this.isPending(entry) && !this.isExpired(entry, now),
    );
    if (this.pendingProgress && !this.isExpired(this.pendingProgress, now)) {
      pending.push(this.pendingProgress);
    }
    return this.sortByPriority(pending).map((entry) => entry.event);
  }

  /**
   * Call after a replacement vendor session is seeded. The new session has none of the items, so
   * recent entries are re-armed: items are re-sent silently and a finished turn may be announced
   * again until its announcement budget is spent. Expired entries are dropped.
   */
  resetForNewSession(): void {
    if (this.disposed) {
      return;
    }
    const now = this.clock.now();
    for (const [id, entry] of this.entries) {
      this.clearReannounce(entry);
      if (this.isExpired(entry, now) || this.isSettledPermission(entry)) {
        this.entries.delete(id);
        continue;
      }
      entry.itemSent = false;
      entry.cancelRetried = false;
      entry.spokenPending = entry.announcements < this.announcementLimit(entry);
    }
    if (this.pendingProgress && this.isExpired(this.pendingProgress, now)) {
      this.pendingProgress = null;
    }
    this.spokenId = null;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearProgressTimer();
    for (const entry of this.entries.values()) {
      this.clearReannounce(entry);
    }
    this.entries.clear();
    this.pendingProgress = null;
  }

  private isPending(entry: Entry): boolean {
    return !entry.itemSent || entry.spokenPending;
  }

  private isExpired(entry: Entry, now: number): boolean {
    return (
      (entry.kind === "finished" || entry.kind === "progress") &&
      now - entry.enqueuedAt > this.maxAgeMs
    );
  }

  private isSettledPermission(entry: Entry): boolean {
    return (
      entry.event.type === "permission_requested" &&
      this.resolvedPermissions.has(entry.event.requestId)
    );
  }

  private announcementLimit(entry: Entry): number {
    return entry.kind === "permission"
      ? 1 + this.maxPermissionReannouncements
      : this.maxAnnouncements;
  }

  private sortByPriority(entries: Entry[]): Entry[] {
    return entries.toSorted(
      (a, b) => KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || a.enqueuedAt - b.enqueuedAt,
    );
  }

  private markDeliveredIfSettled(entry: Entry): void {
    if (!this.isPending(entry)) {
      this.deliveredIds.add(entry.event.eventId);
    }
  }

  private pruneCompleted(): void {
    const now = this.clock.now();
    for (const [id, entry] of this.entries) {
      if (this.isPending(entry) || entry.reannounceTimer !== null) {
        continue;
      }
      if (entry.kind !== "permission" && now - entry.enqueuedAt > this.maxAgeMs) {
        this.entries.delete(id);
      }
    }
  }

  private trySendItem(entry: Entry): boolean {
    try {
      this.sink.createItem({
        type: "message",
        role: "system",
        text: buildItemText(entry.event),
      });
    } catch {
      return false;
    }
    entry.itemSent = true;
    return true;
  }

  private flushItems(): void {
    const now = this.clock.now();
    for (const entry of this.entries.values()) {
      if (entry.itemSent) {
        continue;
      }
      if (!this.trySendItem(entry)) {
        return;
      }
      if (entry.kind === "finished" && now - entry.enqueuedAt > this.maxAgeMs) {
        entry.spokenPending = false;
      }
      this.markDeliveredIfSettled(entry);
    }
  }

  private flushProgress(): void {
    const entry = this.pendingProgress;
    if (!entry) {
      return;
    }
    const now = this.clock.now();
    if (this.lastProgressSentAt !== null) {
      const waitMs = this.lastProgressSentAt + this.progressMinIntervalMs - now;
      if (waitMs > 0) {
        this.scheduleProgressFlush(waitMs);
        return;
      }
    }
    if (!this.trySendItem(entry)) {
      return;
    }
    entry.spokenPending = false;
    this.lastProgressSentAt = now;
    this.pendingProgress = null;
    this.clearProgressTimer();
    this.markDeliveredIfSettled(entry);
  }

  private scheduleProgressFlush(delayMs: number): void {
    if (this.progressTimer !== null) {
      return;
    }
    this.progressTimer = this.clock.setTimeout(() => {
      this.progressTimer = null;
      this.flush();
    }, delayMs);
  }

  private clearProgressTimer(): void {
    if (this.progressTimer !== null) {
      this.clock.clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
  }

  private flushSpoken(): void {
    const now = this.clock.now();
    const candidates: Entry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.spokenPending || !entry.itemSent) {
        continue;
      }
      if (entry.kind === "finished" && now - entry.enqueuedAt > this.maxAgeMs) {
        entry.spokenPending = false;
        this.markDeliveredIfSettled(entry);
        continue;
      }
      candidates.push(entry);
    }
    const next = this.sortByPriority(candidates)[0];
    if (!next) {
      return;
    }
    if (this.gate.isResponseActive() || this.gate.isUserSpeaking()) {
      return;
    }
    if (!this.gate.tryAcquireResponse()) {
      return;
    }
    const reminder = next.cancelRetried || next.announcements > 0;
    try {
      this.sink.createResponse({ instructions: announceInstructions(next.kind, reminder) });
    } catch {
      return;
    }
    next.spokenPending = false;
    next.announcements += 1;
    this.spokenId = next.event.eventId;
    this.markDeliveredIfSettled(next);
    if (next.kind === "permission") {
      this.scheduleReannounce(next);
    }
  }

  private scheduleReannounce(entry: Entry): void {
    this.clearReannounce(entry);
    if (entry.announcements >= this.announcementLimit(entry)) {
      return;
    }
    entry.reannounceTimer = this.clock.setTimeout(() => {
      entry.reannounceTimer = null;
      if (this.disposed || this.isSettledPermission(entry)) {
        return;
      }
      entry.spokenPending = true;
      this.flush();
    }, this.permissionReannounceMs);
  }

  private clearReannounce(entry: Entry): void {
    if (entry.reannounceTimer !== null) {
      this.clock.clearTimeout(entry.reannounceTimer);
      entry.reannounceTimer = null;
    }
  }

  private resolvePermission(requestId: string): void {
    this.resolvedPermissions.add(requestId);
    for (const [id, entry] of this.entries) {
      if (entry.event.type !== "permission_requested" || entry.event.requestId !== requestId) {
        continue;
      }
      this.clearReannounce(entry);
      this.entries.delete(id);
    }
  }
}
