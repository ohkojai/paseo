import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";
import { classifyPermissionAnswer } from "./permission-intent.js";
import { truncateText } from "./timeline-digest.js";

export const DEFAULT_DELEGATION_QUIET_MS = 700;
export const DEFAULT_DELEGATION_MAX_WAIT_MS = 3000;
export const DEFAULT_DELEGATION_FALLBACK_WAIT_MS = 2000;
export const FALLBACK_MIN_WORDS = 3;
export const DELEGATION_REQUEST_MAX_CHARS = 8000;
export const MAX_UNCLEAR_APPROVAL_PROMPTS = 2;

export const APPROVAL_REPROMPT_TEXT = "Sorry, should I approve or deny that?";
export const NOT_HEARD_NOTE_TEXT = "The request was not heard clearly; ask the user to repeat it.";

const MAX_USER_ENTRIES = 400;
const MAX_ASSISTANT_ENTRIES = 200;
const MAX_BOUND_RUNS = 64;
const MAX_PENDING_TURNS = 16;

/**
 * A commitment to start work, in the assistant's words: "I'll", "I will", "I'm going to", "let me"
 * (but not "let me know"), "on it", "will do", "kicking off", "starting", "running it|them|those|
 * that|the <noun> now". Status sentences about the agent ("It's editing three files", "It's
 * running the tests now") are excluded by the subject lookbehind.
 */
const STATUS_SUBJECT = String.raw`(?<!\b(?:it'?s|it is|is|are|was|were|they'?re|that'?s|he'?s|she'?s|been)\s)`;
export const PROMISE_PATTERN = new RegExp(
  [
    String.raw`\bi'll\b`,
    String.raw`\bi will\b`,
    String.raw`\bi'?m going to\b`,
    String.raw`\blet me(?! know)\b`,
    String.raw`(?:^|[.!?,;]\s*|\b(?:i'?m|i am|okay|ok|sure|yep|yes|alright|got it)\s+)on it\b`,
    String.raw`\bwill do\b`,
    `${STATUS_SUBJECT}\\bkicking off\\b`,
    `${STATUS_SUBJECT}\\bstarting\\b(?!\\s+(?:to|point|from|over|with)\\b)`,
    `${STATUS_SUBJECT}\\brunning\\s+(?:it|them|those|that|the(?:\\s+[a-z-]+){1,2})\\s+now\\b`,
  ].join("|"),
  "i",
);

const SMALL_TALK_FILLER =
  /^(?:(?:hi|hello|hey|yo|good (?:morning|afternoon|evening|night)|thanks|thank you|thank you so much|thx|cheers|ok|okay|great|cool|nice|awesome|perfect|sure|yeah|yep|yes|alright|bye|goodbye|please|so much|very much|a lot|everyone|everybody|there|again|man|buddy|mate|that is|that's|is|good|fine|wonderful|helpful|got it|i appreciate it|appreciate it|it)\b[\s,.!?]*)+$/i;
const SMALL_TALK_QUESTION = /\bhow are you\b|\bhow'?s it going\b|\bwhat'?s up\b|\bhow do you do\b/i;

function normalizeApostrophes(text: string): string {
  return text.replace(/[\u2018\u2019\u02bc`]/g, "'");
}

/** True when the assistant's words commit it to start work. */
export function matchesPromise(text: string): boolean {
  return PROMISE_PATTERN.test(normalizeApostrophes(text));
}

function isSmallTalk(text: string): boolean {
  const normalized = normalizeApostrophes(text).trim();
  return SMALL_TALK_FILLER.test(normalized) || SMALL_TALK_QUESTION.test(normalized);
}

function countWords(text: string): number {
  return text.split(/\s+/).filter((word) => /[a-z0-9]/i.test(word)).length;
}

export interface TranscriptDelta {
  delta: string;
  startMs: number;
  endMs: number;
}

export interface DelegationRequest {
  id: string;
  offsetMs: number;
}

export interface PendingApproval {
  requestId: string;
  summary: string;
}

/**
 * `delegationId` is null when no delegation exists for the user's words (fallback and approval
 * turns). For `say` it is then the latest delegation id, which GPT-Live still speaks, or null.
 */
export interface DelegationRouterOutput {
  sendToAgent: (input: { text: string; delegationId: string | null }) => void;
  decidePermission: (input: {
    requestId: string;
    allow: boolean;
    delegationId: string | null;
  }) => void;
  say: (input: { text: string; delegationId: string | null }) => void;
  note: (input: { text: string; delegationId: string }) => void;
}

export interface DelegationRouterOptions extends DelegationRouterOutput {
  clock?: GuardClock;
  quietMs?: number;
  maxWaitMs?: number;
  /** How long after a user turn went quiet to wait for a delegation before the fallback. */
  fallbackWaitMs?: number;
}

interface UserEntry extends TranscriptDelta {
  seq: number;
  receivedAt: number;
  consumed: boolean;
  /** Consumed by the fallback or an immediate approval answer, not by a delegation. */
  consumedByTurn: boolean;
}

interface AssistantEntry extends TranscriptDelta {
  receivedAt: number;
}

interface PendingTurn {
  entries: UserEntry[];
  /** Clock time of the turn's last transcript delta. */
  endedAt: number;
  deadlineAt: number;
}

interface OpenDelegation extends DelegationRequest {
  arrivedAt: number;
}

/**
 * GPT-Live's client delegation carries no task text, and delegation is a hint the model skips
 * for 25-40% of work requests. The router rebuilds the user's turn from the input transcript and
 * routes it from three sources, in this order:
 *  1. a delegation (`onDelegationRequested`): resolved once the transcript has been quiet for
 *     `quietMs` (or `maxWaitMs` after the delegation), to the agent or, while a permission request
 *     is pending, as the answer to it;
 *  2. approvals: while an approval is pending, a completed turn (transcript quiet for `quietMs`)
 *     is classified at once, with or without a delegation, exactly once; a delegation arriving
 *     later for the same words resolves to nothing and is dropped silently;
 *  3. the fallback: a completed turn that no delegation consumed within `fallbackWaitMs` is sent
 *     to the agent with `delegationId: null` when it has at least 3 words, is not small talk or
 *     thanks, and the assistant transcript received since the turn's end matches `matchesPromise`.
 *     Its words are consumed, so a late delegation for them is dropped silently.
 * Time comes only from the injected clock through a single timer; the owner feeds events and must
 * call `dispose()` to cancel it. Outputs are synchronous callbacks and must not throw.
 */
export class DelegationRouter {
  private readonly output: DelegationRouterOutput;
  private readonly clock: GuardClock;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly fallbackWaitMs: number;
  private readonly userEntries: UserEntry[] = [];
  private readonly assistantEntries: AssistantEntry[] = [];
  private readonly runDelegations = new Map<string, string>();
  private turns: PendingTurn[] = [];
  private open: OpenDelegation | null = null;
  private timer: GuardTimerHandle | null = null;
  private committedOffsetMs = Number.NEGATIVE_INFINITY;
  private nextSeq = 0;
  private closedSeq = 0;
  private lastDelegation: string | null = null;
  private approval: PendingApproval | null = null;
  private unclearPrompts = 0;
  private disposed = false;

  constructor(options: DelegationRouterOptions) {
    this.output = options;
    this.clock = options.clock ?? systemGuardClock;
    this.quietMs = options.quietMs ?? DEFAULT_DELEGATION_QUIET_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_DELEGATION_MAX_WAIT_MS;
    this.fallbackWaitMs = options.fallbackWaitMs ?? DEFAULT_DELEGATION_FALLBACK_WAIT_MS;
  }

  /** True while a delegation waits for its transcript to settle. */
  get hasOpenDelegation(): boolean {
    return this.open !== null;
  }

  onUserTranscript(delta: TranscriptDelta): void {
    if (this.disposed || delta.delta.length === 0) {
      return;
    }
    this.nextSeq += 1;
    this.userEntries.push({
      ...delta,
      seq: this.nextSeq,
      receivedAt: this.clock.now(),
      consumed: false,
      consumedByTurn: false,
    });
    if (this.userEntries.length > MAX_USER_ENTRIES) {
      this.userEntries.splice(0, this.userEntries.length - MAX_USER_ENTRIES);
    }
    this.run();
  }

  onAssistantTranscript(delta: TranscriptDelta): void {
    if (this.disposed || delta.delta.trim().length === 0) {
      return;
    }
    this.assistantEntries.push({ ...delta, receivedAt: this.clock.now() });
    if (this.assistantEntries.length > MAX_ASSISTANT_ENTRIES) {
      this.assistantEntries.splice(0, this.assistantEntries.length - MAX_ASSISTANT_ENTRIES);
    }
  }

  /** A newer delegation silently replaces an unresolved older one, which it also absorbs. */
  onDelegationRequested(request: DelegationRequest): void {
    if (this.disposed) {
      return;
    }
    this.lastDelegation = request.id;
    this.open = { ...request, arrivedAt: this.clock.now() };
    this.run();
  }

  /** Called with a new request when the agent asks for permission, and null when it is resolved. */
  setPendingApproval(approval: PendingApproval | null): void {
    if (this.approval?.requestId !== approval?.requestId) {
      this.unclearPrompts = 0;
    }
    this.approval = approval;
  }

  lastDelegationId(): string | null {
    return this.lastDelegation;
  }

  bindRun(runKey: string, delegationId: string): void {
    this.runDelegations.delete(runKey);
    this.runDelegations.set(runKey, delegationId);
    if (this.runDelegations.size > MAX_BOUND_RUNS) {
      const oldest = this.runDelegations.keys().next();
      if (!oldest.done) {
        this.runDelegations.delete(oldest.value);
      }
    }
  }

  delegationForRun(runKey: string): string | null {
    return this.runDelegations.get(runKey) ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.open = null;
    this.approval = null;
    this.turns = [];
    this.userEntries.length = 0;
    this.assistantEntries.length = 0;
    this.runDelegations.clear();
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Advances every deadline that has passed, then arms the one timer for the next. */
  private run(): void {
    if (this.disposed) {
      return;
    }
    this.clearTimer();
    this.evaluateOpen();
    this.closeQuietTurn();
    this.runFallbacks();
    this.schedule();
  }

  private schedule(): void {
    if (this.disposed) {
      return;
    }
    const now = this.clock.now();
    this.turns = this.turns.filter((turn) => !turn.entries.every((entry) => entry.consumed));
    let dueAt = Number.POSITIVE_INFINITY;
    const open = this.open;
    if (open) {
      dueAt = Math.min(dueAt, open.arrivedAt + this.maxWaitMs);
      const selected = this.selectEntries(open);
      if (selected.some((entry) => entry.delta.trim().length > 0)) {
        dueAt = Math.min(dueAt, selected[selected.length - 1].receivedAt + this.quietMs);
      }
    }
    const forming = this.formingEntries();
    if (forming.length > 0) {
      dueAt = Math.min(dueAt, forming[forming.length - 1].receivedAt + this.quietMs);
    }
    for (const turn of this.turns) {
      if (turn.deadlineAt > now || !this.open) {
        dueAt = Math.min(dueAt, turn.deadlineAt);
      }
    }
    if (dueAt === Number.POSITIVE_INFINITY) {
      return;
    }
    this.timer = this.clock.setTimeout(
      () => {
        this.timer = null;
        this.run();
      },
      Math.max(1, dueAt - now),
    );
  }

  private evaluateOpen(): void {
    const open = this.open;
    if (!open) {
      return;
    }
    const now = this.clock.now();
    const selected = this.selectEntries(open);
    const hasText = selected.some((entry) => entry.delta.trim().length > 0);
    if (now >= open.arrivedAt + this.maxWaitMs) {
      this.resolve(open, selected, hasText);
      return;
    }
    if (hasText && now >= selected[selected.length - 1].receivedAt + this.quietMs) {
      this.resolve(open, selected, hasText);
    }
  }

  /** The entries received since the last closed turn, consumed or not. */
  private formingEntries(): UserEntry[] {
    return this.userEntries.filter((entry) => entry.seq > this.closedSeq);
  }

  /** Closes the forming turn once its transcript has been quiet for `quietMs`. */
  private closeQuietTurn(): void {
    const forming = this.formingEntries();
    if (forming.length === 0) {
      return;
    }
    const endedAt = forming[forming.length - 1].receivedAt;
    if (this.clock.now() < endedAt + this.quietMs) {
      return;
    }
    this.closedSeq = forming[forming.length - 1].seq;
    const entries = forming.filter((entry) => !entry.consumed);
    const text = this.joinText(entries);
    if (text.length === 0) {
      return;
    }
    if (this.approval) {
      this.consume(entries, true);
      this.route(null, text);
      return;
    }
    this.turns.push({ entries, endedAt, deadlineAt: endedAt + this.quietMs + this.fallbackWaitMs });
    if (this.turns.length > MAX_PENDING_TURNS) {
      this.turns.splice(0, this.turns.length - MAX_PENDING_TURNS);
    }
  }

  private runFallbacks(): void {
    const now = this.clock.now();
    const due = this.turns.filter((turn) => turn.deadlineAt <= now);
    if (due.length === 0 || this.open) {
      return;
    }
    this.turns = this.turns.filter((turn) => turn.deadlineAt > now);
    for (const turn of due) {
      const entries = turn.entries.filter((entry) => !entry.consumed);
      if (entries.length === 0) {
        continue;
      }
      const text = this.joinText(entries);
      if (countWords(text) < FALLBACK_MIN_WORDS || isSmallTalk(text)) {
        continue;
      }
      const assistantSince = this.assistantEntries
        .filter((entry) => entry.receivedAt >= turn.endedAt)
        .map((entry) => entry.delta)
        .join("");
      if (!matchesPromise(assistantSince)) {
        continue;
      }
      this.consume(entries, true);
      this.output.sendToAgent({ text, delegationId: null });
    }
  }

  private joinText(entries: readonly UserEntry[]): string {
    return truncateText(
      entries
        .map((entry) => entry.delta)
        .join("")
        .replace(/\s+/g, " ")
        .trim(),
      DELEGATION_REQUEST_MAX_CHARS,
    );
  }

  private consume(entries: readonly UserEntry[], byTurn: boolean): void {
    for (const entry of entries) {
      entry.consumed = true;
      entry.consumedByTurn = byTurn;
    }
  }

  /** User words that ended after the later of the committed offset and the assistant speech. */
  private boundaryFor(open: OpenDelegation): number {
    let boundary = this.committedOffsetMs;
    for (const entry of this.assistantEntries) {
      if (entry.startMs < open.offsetMs) {
        boundary = Math.max(boundary, Math.min(entry.endMs, open.offsetMs));
      }
    }
    return boundary;
  }

  private selectEntries(open: OpenDelegation): UserEntry[] {
    const boundary = this.boundaryFor(open);
    return this.userEntries.filter((entry) => !entry.consumed && entry.endMs > boundary);
  }

  /** True when the fallback or an approval answer already took the words this delegation is for. */
  private wasConsumedByTurn(open: OpenDelegation): boolean {
    const boundary = this.boundaryFor(open);
    return this.userEntries.some((entry) => entry.consumedByTurn && entry.endMs > boundary);
  }

  private resolve(open: OpenDelegation, selected: UserEntry[], hasText: boolean): void {
    this.open = null;
    if (!hasText) {
      if (!this.wasConsumedByTurn(open)) {
        this.output.note({ text: NOT_HEARD_NOTE_TEXT, delegationId: open.id });
      }
      return;
    }
    this.consume(selected, false);
    this.committedOffsetMs = Math.max(this.committedOffsetMs, open.offsetMs);
    this.route(open.id, this.joinText(selected));
  }

  private route(delegationId: string | null, text: string): void {
    const approval = this.approval;
    if (!approval) {
      this.output.sendToAgent({ text, delegationId });
      return;
    }
    const answer = classifyPermissionAnswer(text);
    if (answer !== "unclear") {
      this.approval = null;
      this.unclearPrompts = 0;
      this.output.decidePermission({
        requestId: approval.requestId,
        allow: answer === "allow",
        delegationId,
      });
      return;
    }
    if (this.unclearPrompts < MAX_UNCLEAR_APPROVAL_PROMPTS) {
      this.unclearPrompts += 1;
      this.output.say({
        text: APPROVAL_REPROMPT_TEXT,
        delegationId: delegationId ?? this.lastDelegation,
      });
      return;
    }
    this.output.sendToAgent({ text, delegationId });
  }
}
