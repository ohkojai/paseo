/**
 * Hold-and-decide barge-in for a full-duplex model that offers no interruption event and keeps
 * talking for ~1.1 s after the user's onset (and through backchannels and noise). The local
 * speech detector fires within ~120 ms of onset but cannot tell speech from noise, so the
 * controller holds the model's playback at onset and decides later whether it was an interruption.
 *
 * Inputs (the engine calls them): `onUserSpeechStarted()` / `onUserSpeechStopped()` from the
 * local detector, `onUserTranscriptDelta(text)` for every non-empty user transcript delta.
 * Outputs (injected callbacks):
 *   hold()           at onset: stop releasing model audio, keep queueing it (`pacer.hold()`).
 *   release()        not an interruption: resume playback (`pacer.release()`); no drop.
 *   dropAndSquelch() interruption: discard the backlog and all model audio from now until
 *                    `endSquelch()`. It also ends the hold, so the engine must `pacer.dropBacklog()`
 *                    and `pacer.release()` here (release() is not called after dropAndSquelch).
 *   endSquelch()     model audio flows again (the model's short "Sure." is forwarded normally).
 *
 * The model's state comes from the injected `isModelSpeaking(withinMs)`: true when a loud model
 * frame was seen within `withinMs` (output gate) or model audio is still queued or unplayed.
 *
 * Decision, first that applies (states: idle -> holding -> idle | squelching -> idle):
 *   (a) first non-blank transcript delta while holding: `isBackchannelText` => release,
 *       otherwise interruption. Later deltas of the same onset are ignored.
 *   (b) `onsetDecisionMs` (1.5 s) after the onset, user still speaking, undecided: the model still
 *       speaking (loud within `modelLoudMs`, 250 ms) => release, else interruption. When the
 *       detector has already stopped, (b) does nothing and (c) governs.
 *   (c) the detector stops with no decision: `stopNoTranscriptMs` (2.0 s) later => release.
 * Squelch ends when the model has been silent `modelLoudMs` (polled every `pollMs`; checked once
 * synchronously, so squelching a silent model ends at once) or `squelchAfterStopMs` (1.5 s) after
 * the user stopped, whichever is first.
 *
 * A second onset while holding extends the hold: the original onset time stays the anchor for
 * (b), the pending (c) timer is cancelled and (b) runs at once if its deadline has passed. A
 * second onset while squelching extends the squelch: the pending stop-based end is cancelled and
 * re-armed at the next stop. A transcript delta in idle or squelching is ignored.
 * All time comes from the injected clock; `dispose()` cancels every timer.
 */
import type { GuardClock, GuardTimerHandle } from "./guards.js";
import { systemGuardClock } from "./guards.js";

export const DEFAULT_BARGE_IN_ONSET_DECISION_MS = 1500;
export const DEFAULT_BARGE_IN_STOP_NO_TRANSCRIPT_MS = 2000;
export const DEFAULT_BARGE_IN_SQUELCH_AFTER_STOP_MS = 1500;
export const DEFAULT_BARGE_IN_MODEL_LOUD_MS = 250;
export const DEFAULT_BARGE_IN_POLL_MS = 50;

export type BargeInPhase = "idle" | "holding" | "squelching";

export interface BargeInControllerOptions {
  hold: () => void;
  release: () => void;
  dropAndSquelch: () => void;
  endSquelch: () => void;
  isModelSpeaking: (withinMs: number) => boolean;
  /** While a permission request is pending, "yeah", "yep", "okay" and "sure" are answers. */
  isApprovalPending?: () => boolean;
  clock?: GuardClock;
  onsetDecisionMs?: number;
  stopNoTranscriptMs?: number;
  squelchAfterStopMs?: number;
  modelLoudMs?: number;
  pollMs?: number;
}

const MM_PATTERN = /^(?:m{2,}|mm?hm+|hm+|uhhuh|uhuh)$/;
const BACKCHANNEL_WORDS = new Set(["yeah", "yep", "yup", "okay", "ok", "right", "sure"]);
const BACKCHANNEL_PHRASES = new Set(["i see", "got it", "uh huh"]);
/** Backchannel words that are also an answer to "allow or deny?". */
const ANSWER_WORDS = new Set(["yeah", "yep", "yup", "okay", "ok", "sure"]);
const MAX_BACKCHANNEL_TOKENS = 4;

/**
 * True when `text` is only acknowledgement noise ("mm", "mhm", "mm-hm", "uh-huh", "yeah", "yep",
 * "okay", "right", "sure", "i see", "got it", or a short run of them) or blank. "Yes" alone is an
 * answer, never a backchannel. With `approvalPending` the words that can answer an approval
 * ("yeah", "yep", "yup", "okay", "ok", "sure") stop being backchannels.
 */
export function isBackchannelText(
  text: string,
  options: { approvalPending?: boolean } = {},
): boolean {
  const tokens = text
    .toLowerCase()
    .replace(/-/g, "")
    .replace(/[^a-z' ]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return true;
  }
  if (tokens.length > MAX_BACKCHANNEL_TOKENS) {
    return false;
  }
  let index = 0;
  while (index < tokens.length) {
    const pair = tokens[index + 1] === undefined ? null : `${tokens[index]} ${tokens[index + 1]}`;
    if (pair !== null && BACKCHANNEL_PHRASES.has(pair)) {
      index += 2;
      continue;
    }
    const token = tokens[index];
    if (options.approvalPending && ANSWER_WORDS.has(token)) {
      return false;
    }
    if (!MM_PATTERN.test(token) && !BACKCHANNEL_WORDS.has(token)) {
      return false;
    }
    index += 1;
  }
  return true;
}

export class BargeInController {
  private readonly options: BargeInControllerOptions;
  private readonly clock: GuardClock;
  private readonly onsetDecisionMs: number;
  private readonly stopNoTranscriptMs: number;
  private readonly squelchAfterStopMs: number;
  private readonly modelLoudMs: number;
  private readonly pollMs: number;
  private state: BargeInPhase = "idle";
  private userSpeaking = false;
  private onsetAt = 0;
  private stoppedAt = 0;
  private onsetTimer: GuardTimerHandle | null = null;
  private stopTimer: GuardTimerHandle | null = null;
  private pollTimer: GuardTimerHandle | null = null;
  private disposed = false;

  constructor(options: BargeInControllerOptions) {
    this.options = options;
    this.clock = options.clock ?? systemGuardClock;
    this.onsetDecisionMs = options.onsetDecisionMs ?? DEFAULT_BARGE_IN_ONSET_DECISION_MS;
    this.stopNoTranscriptMs = options.stopNoTranscriptMs ?? DEFAULT_BARGE_IN_STOP_NO_TRANSCRIPT_MS;
    this.squelchAfterStopMs = options.squelchAfterStopMs ?? DEFAULT_BARGE_IN_SQUELCH_AFTER_STOP_MS;
    this.modelLoudMs = options.modelLoudMs ?? DEFAULT_BARGE_IN_MODEL_LOUD_MS;
    this.pollMs = options.pollMs ?? DEFAULT_BARGE_IN_POLL_MS;
  }

  get phase(): BargeInPhase {
    return this.state;
  }

  onUserSpeechStarted(): void {
    if (this.disposed || this.userSpeaking) {
      return;
    }
    this.userSpeaking = true;
    if (this.state === "idle") {
      this.state = "holding";
      this.onsetAt = this.clock.now();
      this.options.hold();
      this.armOnsetTimer();
      return;
    }
    this.clearTimer("stop");
    if (this.state === "holding") {
      this.armOnsetTimer();
    }
  }

  onUserSpeechStopped(): void {
    if (this.disposed || !this.userSpeaking) {
      return;
    }
    this.userSpeaking = false;
    this.stoppedAt = this.clock.now();
    if (this.state === "holding") {
      this.stopTimer = this.clock.setTimeout(() => {
        this.stopTimer = null;
        this.decideRelease();
      }, this.stopNoTranscriptMs);
    } else if (this.state === "squelching") {
      this.armSquelchStopTimer();
    }
  }

  onUserTranscriptDelta(text: string): void {
    if (this.disposed || this.state !== "holding" || text.trim().length === 0) {
      return;
    }
    const backchannel = isBackchannelText(text, {
      approvalPending: this.options.isApprovalPending?.() ?? false,
    });
    if (backchannel) {
      this.decideRelease();
    } else {
      this.decideInterruption();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer("onset");
    this.clearTimer("stop");
    this.clearTimer("poll");
  }

  private armOnsetTimer(): void {
    this.clearTimer("onset");
    const remainingMs = this.onsetAt + this.onsetDecisionMs - this.clock.now();
    if (remainingMs <= 0) {
      this.decideByModel();
      return;
    }
    this.onsetTimer = this.clock.setTimeout(() => {
      this.onsetTimer = null;
      this.decideByModel();
    }, remainingMs);
  }

  private decideByModel(): void {
    if (this.state !== "holding" || !this.userSpeaking) {
      return;
    }
    if (this.options.isModelSpeaking(this.modelLoudMs)) {
      this.decideRelease();
    } else {
      this.decideInterruption();
    }
  }

  private decideRelease(): void {
    if (this.state !== "holding") {
      return;
    }
    this.clearTimer("onset");
    this.clearTimer("stop");
    this.state = "idle";
    this.options.release();
  }

  private decideInterruption(): void {
    if (this.state !== "holding") {
      return;
    }
    this.clearTimer("onset");
    this.clearTimer("stop");
    this.state = "squelching";
    this.options.dropAndSquelch();
    if (!this.userSpeaking) {
      this.armSquelchStopTimer();
    }
    this.pollSquelch();
  }

  private armSquelchStopTimer(): void {
    this.clearTimer("stop");
    const remainingMs = this.stoppedAt + this.squelchAfterStopMs - this.clock.now();
    if (remainingMs <= 0) {
      this.endSquelch();
      return;
    }
    this.stopTimer = this.clock.setTimeout(() => {
      this.stopTimer = null;
      this.endSquelch();
    }, remainingMs);
  }

  private pollSquelch(): void {
    this.clearTimer("poll");
    if (this.state !== "squelching") {
      return;
    }
    if (!this.options.isModelSpeaking(this.modelLoudMs)) {
      this.endSquelch();
      return;
    }
    this.pollTimer = this.clock.setTimeout(() => {
      this.pollTimer = null;
      this.pollSquelch();
    }, this.pollMs);
  }

  private endSquelch(): void {
    if (this.state !== "squelching") {
      return;
    }
    this.clearTimer("stop");
    this.clearTimer("poll");
    this.state = "idle";
    this.options.endSquelch();
  }

  private clearTimer(which: "onset" | "stop" | "poll"): void {
    if (which === "onset") {
      this.onsetTimer = this.cancel(this.onsetTimer);
    } else if (which === "stop") {
      this.stopTimer = this.cancel(this.stopTimer);
    } else {
      this.pollTimer = this.cancel(this.pollTimer);
    }
  }

  private cancel(handle: GuardTimerHandle | null): null {
    if (handle !== null) {
      this.clock.clearTimeout(handle);
    }
    return null;
  }
}
