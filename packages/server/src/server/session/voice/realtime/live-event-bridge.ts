/**
 * Turns events of the one bound agent into deliveries to a GPT-Live conversation. Pure and
 * host-injected: the bridge never touches a vendor, a socket or the wall clock.
 *
 * Channels (sink): `say({text, delegationId})` is spoken paraphrased and needs a real delegation
 * id; `guide(text)` is obeyed at the next answer (built with `buildSayGuide` for verbatim reading
 * and `buildTellGuide` for a short retelling); `note({text, delegationId})` is silent context.
 *   permission requested -> guide(say) verbatim, top priority, re-announced at most twice at 60 s;
 *   permission decided by voice (`pushPermissionDecision`) -> guide(say) "Approved." / "Denied...";
 *   run error -> guide(say), truncated; turn finished -> say(summary <= 1,200 chars, delegation id)
 *   or, without a delegation id, guide(tell); progress -> note (coalesced, never spoken, no gate).
 * Spoken deliveries (say and guide) are sent one at a time, only when `!isModelSpeaking() &&
 * !isUserSpeaking() && !ackPending()` (a permission ignores `ackPending` once it has waited 10 s)
 * and `tryAcquireSpoken()` allows. After a send the engine must call `onModelSpeechStarted()` when
 * the model's speech begins; without it within `expectSpeechMs` (3 s) the delivery counts as
 * dropped (the vendor acks but silently drops a send made while someone speaks) and is re-queued,
 * at most `maxRequeues` (2) times, then sent as a silent `note` instead. Finished turns older than
 * `maxAgeMs` (120 s) are never spoken; they are sent as a `note`. Dedupe is by eventId.
 *
 * The bridge keeps its own poll timer (`pollMs`) while a spoken delivery waits, so the engine only
 * needs to call `flush()` for latency: on speech stop, model-speech end and agent events. Sink
 * methods may throw while the session is not open; the entry then stays queued and is retried.
 * `onPermissionAnnounced` fires on every send of a permission announcement so the engine can set
 * the router's pending approval at the moment the user has been told. `delegationIdFor` receives
 * the event id of the finished turn or error and returns the delegation to answer, or null.
 */
import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";
import type { RealtimeBridgeEvent, TurnSummaryInputs } from "./agent-event-mapper.js";
import { buildSayGuide, buildTellGuide } from "./live-instructions.js";
import { truncateText } from "./timeline-digest.js";

export const LIVE_FINISHED_SUMMARY_MAX_CHARS = 1200;
export const DEFAULT_LIVE_PROGRESS_MIN_INTERVAL_MS = 8_000;
export const DEFAULT_LIVE_PERMISSION_REANNOUNCE_MS = 60_000;
export const DEFAULT_LIVE_MAX_PERMISSION_REANNOUNCEMENTS = 2;
export const DEFAULT_LIVE_MAX_AGE_MS = 120_000;
export const DEFAULT_LIVE_MAX_ANNOUNCEMENTS = 2;
export const DEFAULT_LIVE_EXPECT_SPEECH_MS = 3_000;
export const DEFAULT_LIVE_MAX_REQUEUES = 2;
export const DEFAULT_LIVE_REQUEUE_DELAY_MS = 1_000;
export const DEFAULT_LIVE_POLL_MS = 200;
export const LIVE_PERMISSION_ACK_CEILING_MS = 10_000;

const ERROR_MESSAGE_MAX_CHARS = 400;
const PROGRESS_LINE_MAX_CHARS = 240;
const TOOL_NAME_MAX_CHARS = 100;
const PERMISSION_SUMMARY_MAX_CHARS = 300;

const OMISSION_MARKER = "\n[... middle omitted ...]\n";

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

export interface LiveBridgeSink {
  say(input: { text: string; delegationId: string }): void;
  guide(text: string): void;
  note(input: { text: string; delegationId: string | null }): void;
}

export interface LiveBridgeGate {
  /** The model is audible, or its audio is still queued or unplayed. */
  isModelSpeaking(): boolean;
  /** The local detector is active, or a user transcript delta arrived within ~700 ms. */
  isUserSpeaking(): boolean;
  /** True within 1.5 s after a delegation was created (the automatic acknowledgement). */
  ackPending(): boolean;
  /** `ResponseRateCap.tryAcquire`. Called only when everything else allows a spoken delivery. */
  tryAcquireSpoken(): boolean;
  delegationIdFor(runKey?: string): string | null;
}

export interface PermissionAnnouncement {
  requestId: string;
  tool: string;
  summary: string;
}

export type LiveBridgeSubscribe = (listener: (event: RealtimeBridgeEvent) => void) => () => void;

export interface LiveEventBridgeOptions {
  sink: LiveBridgeSink;
  gate: LiveBridgeGate;
  clock?: GuardClock;
  /** Called once from the constructor; its unsubscribe runs on `dispose()`. */
  subscribe?: LiveBridgeSubscribe;
  onPermissionAnnounced?: (permission: PermissionAnnouncement) => void;
  progressMinIntervalMs?: number;
  permissionReannounceMs?: number;
  maxPermissionReannouncements?: number;
  maxAgeMs?: number;
  /** Spoken sends per finished/error event, counting only those the model was heard to speak. */
  maxAnnouncements?: number;
  expectSpeechMs?: number;
  maxRequeues?: number;
  requeueDelayMs?: number;
  pollMs?: number;
}

type EntryKind = "permission" | "decision" | "error" | "info" | "finished";

const KIND_PRIORITY: Record<EntryKind, number> = {
  decision: 0,
  permission: 0,
  error: 1,
  info: 1,
  finished: 2,
};

interface Entry {
  id: string;
  kind: EntryKind;
  event: RealtimeBridgeEvent | null;
  permission: PermissionAnnouncement | null;
  /** Event id used to look up the delegation to answer. */
  runKey: string;
  spokenText: string;
  noteText: string;
  enqueuedAt: number;
  spokenPending: boolean;
  announcements: number;
  requeues: number;
  notBefore: number;
  reannounceTimer: GuardTimerHandle | null;
}

interface InFlight {
  entry: Entry;
  timer: GuardTimerHandle;
}

function buildFinishedText(summary: TurnSummaryInputs): string {
  const counts = describeTurnCounts(summary);
  const header = `The coding agent finished its turn${counts ? ` (${counts})` : ""}.`;
  const text = summary.finalAssistantText?.trim();
  if (!text) {
    return `${header} It produced no final message.`;
  }
  return truncateHeadTail(`${header} ${text}`, LIVE_FINISHED_SUMMARY_MAX_CHARS);
}

function buildPermissionText(permission: PermissionAnnouncement): string {
  const tool = truncateText(permission.tool, TOOL_NAME_MAX_CHARS);
  const summary = truncateText(permission.summary, PERMISSION_SUMMARY_MAX_CHARS);
  return `The agent needs permission to use ${tool}: ${summary}. Allow or deny?`;
}

export class LiveEventBridge {
  private readonly sink: LiveBridgeSink;
  private readonly gate: LiveBridgeGate;
  private readonly clock: GuardClock;
  private readonly onPermissionAnnounced: ((permission: PermissionAnnouncement) => void) | null;
  private readonly progressMinIntervalMs: number;
  private readonly permissionReannounceMs: number;
  private readonly maxPermissionReannouncements: number;
  private readonly maxAgeMs: number;
  private readonly maxAnnouncements: number;
  private readonly expectSpeechMs: number;
  private readonly maxRequeues: number;
  private readonly requeueDelayMs: number;
  private readonly pollMs: number;

  private readonly entries = new Map<string, Entry>();
  private readonly seenIds = new Set<string>();
  private readonly deliveredIds = new Set<string>();
  private readonly resolvedPermissions = new Set<string>();
  private pendingProgress: { text: string; enqueuedAt: number } | null = null;
  private lastProgressSentAt: number | null = null;
  private progressTimer: GuardTimerHandle | null = null;
  private pollTimer: GuardTimerHandle | null = null;
  private inFlight: InFlight | null = null;
  private spokenId: string | null = null;
  private infoCounter = 0;
  private unsubscribe: (() => void) | null = null;
  private disposed = false;

  constructor(options: LiveEventBridgeOptions) {
    this.sink = options.sink;
    this.gate = options.gate;
    this.clock = options.clock ?? systemGuardClock;
    this.onPermissionAnnounced = options.onPermissionAnnounced ?? null;
    this.progressMinIntervalMs =
      options.progressMinIntervalMs ?? DEFAULT_LIVE_PROGRESS_MIN_INTERVAL_MS;
    this.permissionReannounceMs =
      options.permissionReannounceMs ?? DEFAULT_LIVE_PERMISSION_REANNOUNCE_MS;
    this.maxPermissionReannouncements =
      options.maxPermissionReannouncements ?? DEFAULT_LIVE_MAX_PERMISSION_REANNOUNCEMENTS;
    this.maxAgeMs = options.maxAgeMs ?? DEFAULT_LIVE_MAX_AGE_MS;
    this.maxAnnouncements = options.maxAnnouncements ?? DEFAULT_LIVE_MAX_ANNOUNCEMENTS;
    this.expectSpeechMs = options.expectSpeechMs ?? DEFAULT_LIVE_EXPECT_SPEECH_MS;
    this.maxRequeues = options.maxRequeues ?? DEFAULT_LIVE_MAX_REQUEUES;
    this.requeueDelayMs = options.requeueDelayMs ?? DEFAULT_LIVE_REQUEUE_DELAY_MS;
    this.pollMs = options.pollMs ?? DEFAULT_LIVE_POLL_MS;
    this.unsubscribe = options.subscribe?.((event) => this.push(event)) ?? null;
  }

  /** Entries still owed to the model: queued or in flight, plus a waiting progress note. */
  get pendingCount(): number {
    let count = this.pendingProgress ? 1 : 0;
    for (const entry of this.entries.values()) {
      if (this.isPending(entry)) {
        count += 1;
      }
    }
    return count;
  }

  /** Ids whose information reached the model (spoken and heard, or sent as a note). */
  get delivered(): string[] {
    return [...this.deliveredIds];
  }

  /** Id of the entry most recently sent for speaking. */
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
    const now = this.clock.now();
    switch (event.type) {
      case "progress":
        this.pendingProgress = {
          text: `Progress: ${truncateText(event.line, PROGRESS_LINE_MAX_CHARS)}`,
          enqueuedAt: now,
        };
        break;
      case "permission_requested": {
        const permission = { requestId: event.requestId, tool: event.tool, summary: event.summary };
        const text = buildPermissionText(permission);
        this.addEntry({
          id: event.eventId,
          kind: "permission",
          event,
          permission,
          runKey: event.eventId,
          spokenText: text,
          noteText: `The agent is waiting for permission. ${text}`,
        });
        break;
      }
      case "run_error": {
        const text = `The agent's run failed: ${truncateText(event.message, ERROR_MESSAGE_MAX_CHARS)}`;
        this.addEntry({
          id: event.eventId,
          kind: "error",
          event,
          permission: null,
          runKey: event.eventId,
          spokenText: text,
          noteText: text,
        });
        break;
      }
      case "turn_finished": {
        const text = buildFinishedText(event.summary);
        this.addEntry({
          id: event.eventId,
          kind: "finished",
          event,
          permission: null,
          runKey: event.eventId,
          spokenText: text,
          noteText: text,
        });
        break;
      }
    }
    this.flush();
  }

  /**
   * The user answered a permission request by voice and the router decided it. The permission is
   * settled (no announcement, no re-announce) and the real result is spoken verbatim once quiet,
   * whatever the model said on its own.
   */
  pushPermissionDecision(input: { requestId: string; allow: boolean }): void {
    if (this.disposed) {
      return;
    }
    this.resolvePermission(input.requestId);
    const id = `permission_decision:${input.requestId}`;
    if (this.seenIds.has(id)) {
      return;
    }
    this.seenIds.add(id);
    const text = input.allow ? "Approved." : "Denied. The agent will not run it.";
    this.addEntry({
      id,
      kind: "decision",
      event: null,
      permission: null,
      runKey: id,
      spokenText: text,
      noteText: `The user ${input.allow ? "approved" : "denied"} the permission request.`,
    });
    this.flush();
  }

  /**
   * Text the model must say verbatim that belongs to no agent event (a reprompt). Goes through the
   * same quiet gate and speech verification as every spoken delivery.
   */
  pushSpokenInfo(text: string): void {
    if (this.disposed) {
      return;
    }
    this.infoCounter += 1;
    const id = `info:${this.infoCounter}`;
    this.seenIds.add(id);
    this.addEntry({
      id,
      kind: "info",
      event: null,
      permission: null,
      runKey: id,
      spokenText: text,
      noteText: text,
    });
    this.flush();
  }

  /**
   * The user pressed stop: nothing queued is spoken anymore. Each queued or in-flight spoken
   * delivery is sent as a silent note instead (an entry whose note cannot be sent stays queued),
   * and permission requests stay pending so the user can still answer them.
   */
  dropPendingSpeech(): void {
    if (this.disposed) {
      return;
    }
    const flight = this.inFlight;
    if (flight && flight.entry.kind !== "permission") {
      this.clearInFlightTimer();
      this.inFlight = null;
      flight.entry.spokenPending = true;
    }
    for (const [id, entry] of this.entries) {
      if (entry.kind === "permission" || !entry.spokenPending) {
        continue;
      }
      if (this.trySendNote(entry.noteText, this.gate.delegationIdFor(entry.runKey))) {
        this.deliveredIds.add(id);
        this.entries.delete(id);
      }
    }
    this.flush();
  }

  /** The model started speaking. Confirms the spoken delivery in flight, if any. */
  onModelSpeechStarted(): void {
    const flight = this.inFlight;
    if (this.disposed || !flight) {
      return;
    }
    this.clearInFlightTimer();
    this.inFlight = null;
    this.deliveredIds.add(flight.entry.id);
    if (this.isSettledPermission(flight.entry)) {
      this.entries.delete(flight.entry.id);
    } else if (flight.entry.kind === "permission") {
      this.scheduleReannounce(flight.entry);
    }
  }

  /**
   * Sends what the gate allows. Call on speech stop, when the model finishes speaking and on
   * agent events; the bridge also polls while a spoken delivery waits.
   */
  flush(): void {
    if (this.disposed) {
      return;
    }
    this.clearPoll();
    this.noteStaleEntries();
    this.flushProgress();
    this.flushSpoken();
    this.pruneSettled();
    this.schedulePoll();
  }

  /** Undelivered events a new session still owes the model, highest priority first. */
  replayUndelivered(): RealtimeBridgeEvent[] {
    const now = this.clock.now();
    return this.sortByPriority(
      [...this.entries.values()].filter(
        (entry) => entry.event !== null && this.isPending(entry) && !this.isStale(entry, now),
      ),
    ).flatMap((entry) => (entry.event ? [entry.event] : []));
  }

  /**
   * Call after a replacement session is seeded. A delivery that was in flight or never spoken is
   * queued again with a fresh requeue budget; heard deliveries are not repeated. An unresolved
   * permission gets a new re-announce clock. Expired entries are dropped.
   */
  resetForNewSession(): void {
    if (this.disposed) {
      return;
    }
    const flight = this.inFlight;
    if (flight) {
      this.clearInFlightTimer();
      this.inFlight = null;
      flight.entry.announcements -= 1;
      flight.entry.spokenPending = true;
    }
    const now = this.clock.now();
    for (const [id, entry] of this.entries) {
      this.clearReannounce(entry);
      if (this.isStale(entry, now) || this.isSettledPermission(entry)) {
        this.entries.delete(id);
        continue;
      }
      entry.requeues = 0;
      entry.notBefore = 0;
      if (entry.kind === "permission" && !entry.spokenPending && entry.announcements > 0) {
        this.scheduleReannounce(entry);
      }
    }
    if (this.pendingProgress && now - this.pendingProgress.enqueuedAt > this.maxAgeMs) {
      this.pendingProgress = null;
    }
    this.spokenId = null;
    this.flush();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.clearPoll();
    this.clearProgressTimer();
    this.clearInFlightTimer();
    this.inFlight = null;
    for (const entry of this.entries.values()) {
      this.clearReannounce(entry);
    }
    this.entries.clear();
    this.pendingProgress = null;
  }

  private addEntry(
    fields: Pick<
      Entry,
      "id" | "kind" | "event" | "permission" | "runKey" | "spokenText" | "noteText"
    >,
  ): void {
    this.entries.set(fields.id, {
      ...fields,
      enqueuedAt: this.clock.now(),
      spokenPending: true,
      announcements: 0,
      requeues: 0,
      notBefore: 0,
      reannounceTimer: null,
    });
  }

  private isPending(entry: Entry): boolean {
    return entry.spokenPending || this.inFlight?.entry === entry;
  }

  private isStale(entry: Entry, now: number): boolean {
    return (
      (entry.kind === "finished" || entry.kind === "decision" || entry.kind === "info") &&
      now - entry.enqueuedAt > this.maxAgeMs
    );
  }

  private isSettledPermission(entry: Entry): boolean {
    return (
      entry.permission !== null &&
      entry.kind === "permission" &&
      this.resolvedPermissions.has(entry.permission.requestId)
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

  private trySendNote(text: string, delegationId: string | null): boolean {
    try {
      this.sink.note({ text, delegationId });
    } catch {
      return false;
    }
    return true;
  }

  /** Stale entries are not spoken; their information goes out as a silent note. */
  private noteStaleEntries(): void {
    const now = this.clock.now();
    for (const entry of this.entries.values()) {
      if (!entry.spokenPending || this.inFlight?.entry === entry || !this.isStale(entry, now)) {
        continue;
      }
      if (this.trySendNote(entry.noteText, this.gate.delegationIdFor(entry.runKey))) {
        entry.spokenPending = false;
        this.deliveredIds.add(entry.id);
      }
    }
  }

  private flushProgress(): void {
    const progress = this.pendingProgress;
    if (!progress) {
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
    if (!this.trySendNote(progress.text, null)) {
      return;
    }
    this.lastProgressSentAt = now;
    this.pendingProgress = null;
    this.clearProgressTimer();
  }

  private flushSpoken(): void {
    if (this.inFlight) {
      return;
    }
    const now = this.clock.now();
    const candidates = [...this.entries.values()].filter(
      (entry) =>
        entry.spokenPending &&
        entry.notBefore <= now &&
        entry.announcements < this.announcementLimit(entry),
    );
    const next = this.sortByPriority(candidates)[0];
    if (!next) {
      return;
    }
    if (this.gate.isModelSpeaking() || this.gate.isUserSpeaking()) {
      return;
    }
    const urgent = next.kind === "permission" || next.kind === "decision";
    const ackCeilingPassed = urgent && now - next.enqueuedAt >= LIVE_PERMISSION_ACK_CEILING_MS;
    if (this.gate.ackPending() && !ackCeilingPassed) {
      return;
    }
    if (!this.gate.tryAcquireSpoken()) {
      return;
    }
    const reminder = next.kind === "permission" && next.announcements > 0;
    if (!this.trySendSpoken(next, reminder)) {
      return;
    }
    next.spokenPending = false;
    next.announcements += 1;
    this.spokenId = next.id;
    this.inFlight = {
      entry: next,
      timer: this.clock.setTimeout(() => this.onNoSpeech(next), this.expectSpeechMs),
    };
    if (next.permission) {
      this.onPermissionAnnounced?.(next.permission);
    }
  }

  private trySendSpoken(entry: Entry, reminder: boolean): boolean {
    try {
      if (entry.kind === "finished") {
        const delegationId = this.gate.delegationIdFor(entry.runKey);
        if (delegationId !== null) {
          this.sink.say({ text: entry.spokenText, delegationId });
        } else {
          this.sink.guide(buildTellGuide(entry.spokenText));
        }
        return true;
      }
      this.sink.guide(buildSayGuide(reminder ? `Reminder. ${entry.spokenText}` : entry.spokenText));
    } catch {
      return false;
    }
    return true;
  }

  /** No model speech followed the send: the vendor acked it but dropped it. */
  private onNoSpeech(entry: Entry): void {
    if (this.disposed || this.inFlight?.entry !== entry) {
      return;
    }
    this.inFlight = null;
    if (this.isSettledPermission(entry)) {
      this.entries.delete(entry.id);
      this.flush();
      return;
    }
    entry.announcements -= 1;
    entry.requeues += 1;
    if (entry.requeues <= this.maxRequeues) {
      entry.spokenPending = true;
      entry.notBefore = this.clock.now() + this.requeueDelayMs;
    } else {
      this.abandon(entry);
    }
    this.flush();
  }

  /** The model never spoke the entry; tell it silently so it can still answer questions. */
  private abandon(entry: Entry): void {
    this.trySendNote(entry.noteText, this.gate.delegationIdFor(entry.runKey));
    this.deliveredIds.add(entry.id);
    if (entry.kind === "permission" && !this.isSettledPermission(entry)) {
      entry.requeues = 0;
      this.scheduleReannounce(entry);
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
      if (entry.kind !== "permission" || entry.permission?.requestId !== requestId) {
        continue;
      }
      this.clearReannounce(entry);
      entry.spokenPending = false;
      if (this.inFlight?.entry !== entry) {
        this.entries.delete(id);
      }
    }
  }

  private pruneSettled(): void {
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

  private schedulePoll(): void {
    if (this.inFlight || this.pollTimer !== null) {
      return;
    }
    const waiting = [...this.entries.values()].some((entry) => entry.spokenPending);
    if (!waiting) {
      return;
    }
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = null;
      this.flush();
    }, this.pollMs);
  }

  private clearPoll(): void {
    if (this.pollTimer !== null) {
      this.clock.clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearInFlightTimer(): void {
    if (this.inFlight) {
      this.clock.clearTimeout(this.inFlight.timer);
    }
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
}
