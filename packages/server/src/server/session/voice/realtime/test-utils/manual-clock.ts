import type { GuardClock, GuardTimerHandle } from "../guards.js";

interface ScheduledTimer {
  handle: GuardTimerHandle;
  dueAt: number;
  callback: () => void;
}

/** Deterministic clock: time only moves through `advance()`. */
export class ManualClock implements GuardClock {
  private currentMs: number;
  private nextHandle = 1;
  private timers: ScheduledTimer[] = [];

  constructor(startMs = 1_000_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): GuardTimerHandle {
    const handle: GuardTimerHandle = { id: this.nextHandle };
    this.nextHandle += 1;
    this.timers.push({ handle, dueAt: this.currentMs + delayMs, callback });
    return handle;
  }

  clearTimeout(handle: GuardTimerHandle): void {
    this.timers = this.timers.filter((timer) => timer.handle !== handle);
  }

  get pendingTimerCount(): number {
    return this.timers.length;
  }

  /** Moves time forward, firing due timers in order at their own due time. */
  advance(ms: number): void {
    const target = this.currentMs + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.dueAt <= target)
        .sort((a, b) => a.dueAt - b.dueAt)[0];
      if (!due) {
        break;
      }
      this.timers = this.timers.filter((timer) => timer !== due);
      this.currentMs = due.dueAt;
      due.callback();
    }
    this.currentMs = target;
  }
}
