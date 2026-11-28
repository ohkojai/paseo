import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";
import { classifyPermissionAnswer } from "./permission-intent.js";
import { truncateText } from "./timeline-digest.js";

export const DEFAULT_DELEGATION_QUIET_MS = 700;
export const DEFAULT_DELEGATION_MAX_WAIT_MS = 3000;
export const DELEGATION_REQUEST_MAX_CHARS = 8000;
export const MAX_UNCLEAR_APPROVAL_PROMPTS = 2;

export const APPROVAL_REPROMPT_TEXT = "Sorry, should I approve or deny that?";
export const NOT_HEARD_NOTE_TEXT = "The request was not heard clearly; ask the user to repeat it.";

const MAX_USER_ENTRIES = 400;
const MAX_ASSISTANT_ENTRIES = 200;
const MAX_BOUND_RUNS = 64;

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

export interface DelegationRouterOutput {
  sendToAgent: (input: { text: string; delegationId: string }) => void;
  decidePermission: (input: { requestId: string; allow: boolean; delegationId: string }) => void;
  say: (input: { text: string; delegationId: string }) => void;
  note: (input: { text: string; delegationId: string }) => void;
}

export interface DelegationRouterOptions extends DelegationRouterOutput {
  clock?: GuardClock;
  quietMs?: number;
  maxWaitMs?: number;
}

interface UserEntry extends TranscriptDelta {
  receivedAt: number;
  consumed: boolean;
}

interface OpenDelegation extends DelegationRequest {
  arrivedAt: number;
}

/**
 * GPT-Live's client delegation carries no task text. The router rebuilds the user's turn from the
 * input transcript, then either routes it to the agent or, while a permission request is pending,
 * reads it as the answer to that request. Time comes only from the injected clock; the owner
 * feeds it events and must call `dispose()` to cancel the timer.
 */
export class DelegationRouter {
  private readonly output: DelegationRouterOutput;
  private readonly clock: GuardClock;
  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly userEntries: UserEntry[] = [];
  private readonly assistantEntries: TranscriptDelta[] = [];
  private readonly runDelegations = new Map<string, string>();
  private open: OpenDelegation | null = null;
  private timer: GuardTimerHandle | null = null;
  private committedOffsetMs = Number.NEGATIVE_INFINITY;
  private lastDelegation: string | null = null;
  private approval: PendingApproval | null = null;
  private unclearPrompts = 0;
  private disposed = false;

  constructor(options: DelegationRouterOptions) {
    this.output = options;
    this.clock = options.clock ?? systemGuardClock;
    this.quietMs = options.quietMs ?? DEFAULT_DELEGATION_QUIET_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_DELEGATION_MAX_WAIT_MS;
  }

  /** True while a delegation waits for its transcript to settle. */
  get hasOpenDelegation(): boolean {
    return this.open !== null;
  }

  onUserTranscript(delta: TranscriptDelta): void {
    if (this.disposed || delta.delta.length === 0) {
      return;
    }
    this.userEntries.push({ ...delta, receivedAt: this.clock.now(), consumed: false });
    if (this.userEntries.length > MAX_USER_ENTRIES) {
      this.userEntries.splice(0, this.userEntries.length - MAX_USER_ENTRIES);
    }
    if (this.open) {
      this.evaluate();
    }
  }

  onAssistantTranscript(delta: TranscriptDelta): void {
    if (this.disposed || delta.delta.trim().length === 0) {
      return;
    }
    this.assistantEntries.push({ ...delta });
    if (this.assistantEntries.length > MAX_ASSISTANT_ENTRIES) {
      this.assistantEntries.splice(0, this.assistantEntries.length - MAX_ASSISTANT_ENTRIES);
    }
  }

  /** A newer delegation silently replaces an unresolved older one, which it also absorbs. */
  onDelegationRequested(request: DelegationRequest): void {
    if (this.disposed) {
      return;
    }
    this.clearTimer();
    this.lastDelegation = request.id;
    this.open = { ...request, arrivedAt: this.clock.now() };
    this.evaluate();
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

  private evaluate(): void {
    const open = this.open;
    if (!open) {
      return;
    }
    this.clearTimer();
    const now = this.clock.now();
    const ceilingAt = open.arrivedAt + this.maxWaitMs;
    const selected = this.selectEntries(open);
    const hasText = selected.some((entry) => entry.delta.trim().length > 0);
    if (now >= ceilingAt) {
      this.resolve(open, selected, hasText);
      return;
    }
    let dueAt = ceilingAt;
    if (hasText) {
      const lastReceivedAt = selected[selected.length - 1].receivedAt;
      const quietAt = lastReceivedAt + this.quietMs;
      if (now >= quietAt) {
        this.resolve(open, selected, hasText);
        return;
      }
      dueAt = Math.min(dueAt, quietAt);
    }
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.evaluate();
    }, dueAt - now);
  }

  /** Unconsumed user deltas that end after the later of the committed offset and assistant speech. */
  private selectEntries(open: OpenDelegation): UserEntry[] {
    let boundary = this.committedOffsetMs;
    for (const entry of this.assistantEntries) {
      if (entry.startMs < open.offsetMs) {
        boundary = Math.max(boundary, Math.min(entry.endMs, open.offsetMs));
      }
    }
    return this.userEntries.filter((entry) => !entry.consumed && entry.endMs > boundary);
  }

  private resolve(open: OpenDelegation, selected: UserEntry[], hasText: boolean): void {
    this.open = null;
    this.clearTimer();
    if (!hasText) {
      this.output.note({ text: NOT_HEARD_NOTE_TEXT, delegationId: open.id });
      return;
    }
    for (const entry of selected) {
      entry.consumed = true;
    }
    this.committedOffsetMs = Math.max(this.committedOffsetMs, open.offsetMs);
    const text = truncateText(
      selected
        .map((entry) => entry.delta)
        .join("")
        .replace(/\s+/g, " ")
        .trim(),
      DELEGATION_REQUEST_MAX_CHARS,
    );
    this.route(open.id, text);
  }

  private route(delegationId: string, text: string): void {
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
      this.output.say({ text: APPROVAL_REPROMPT_TEXT, delegationId });
      return;
    }
    this.output.sendToAgent({ text, delegationId });
  }
}
