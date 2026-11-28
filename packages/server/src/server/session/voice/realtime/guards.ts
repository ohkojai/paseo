/**
 * Pure, clock-injected primitives for the realtime engine's safety limits. Nothing here owns a
 * module-level timer or reads the wall clock directly; callers pass `now()` / a `GuardClock`.
 */

export type GuardTimerHandle = object;

export interface GuardClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): GuardTimerHandle;
  clearTimeout(handle: GuardTimerHandle): void;
}

export const systemGuardClock: GuardClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_SESSION_MS = 3 * 60 * 60 * 1000;

export interface IdleGuardOptions {
  onIdle: () => void;
  idleTimeoutMs?: number;
  clock?: GuardClock;
}

/** Fires `onIdle` once when `touch()` has not been called for `idleTimeoutMs`. */
export class IdleGuard {
  private readonly onIdle: () => void;
  private readonly idleTimeoutMs: number;
  private readonly clock: GuardClock;
  private timer: GuardTimerHandle | null = null;
  private lastActivityAt = 0;
  private fired = false;

  constructor(options: IdleGuardOptions) {
    this.onIdle = options.onIdle;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.clock = options.clock ?? systemGuardClock;
  }

  get running(): boolean {
    return this.timer !== null;
  }

  get idle(): boolean {
    return this.fired;
  }

  start(): void {
    this.stop();
    this.fired = false;
    this.lastActivityAt = this.clock.now();
    this.schedule(this.idleTimeoutMs);
  }

  /** Records activity. Cheap: it only stamps the time; the timer re-arms itself when it fires. */
  touch(): void {
    if (this.timer !== null) {
      this.lastActivityAt = this.clock.now();
    }
  }

  stop(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private schedule(delayMs: number): void {
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      const remainingMs = this.lastActivityAt + this.idleTimeoutMs - this.clock.now();
      if (remainingMs > 0) {
        this.schedule(remainingMs);
        return;
      }
      this.fired = true;
      this.onIdle();
    }, delayMs);
  }
}

export interface SessionCapGuardOptions {
  onCap: () => void;
  maxSessionMs?: number;
  clock?: GuardClock;
}

/** Fires `onCap` once, `maxSessionMs` after `start()`. Rotation does not restart it. */
export class SessionCapGuard {
  private readonly onCap: () => void;
  private readonly maxSessionMs: number;
  private readonly clock: GuardClock;
  private timer: GuardTimerHandle | null = null;
  private startedAt: number | null = null;
  private fired = false;

  constructor(options: SessionCapGuardOptions) {
    this.onCap = options.onCap;
    this.maxSessionMs = options.maxSessionMs ?? DEFAULT_MAX_SESSION_MS;
    this.clock = options.clock ?? systemGuardClock;
  }

  get capped(): boolean {
    return this.fired;
  }

  start(): void {
    if (this.startedAt !== null) {
      return;
    }
    this.startedAt = this.clock.now();
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.fired = true;
      this.onCap();
    }, this.maxSessionMs);
  }

  stop(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  elapsedMs(): number {
    return this.startedAt === null ? 0 : this.clock.now() - this.startedAt;
  }

  remainingMs(): number {
    return this.startedAt === null
      ? this.maxSessionMs
      : Math.max(0, this.maxSessionMs - this.elapsedMs());
  }
}

export type ReconnectDecision =
  | { kind: "retry"; delayMs: number; attempt: number }
  | { kind: "exhausted" };

export interface ReconnectBackoffOptions {
  now: () => number;
  /** Returns [0, 1). Injected so tests are deterministic. */
  random?: () => number;
  /** Retries allowed before giving up. The 4th consecutive failure is exhausted. Default 3. */
  maxRetries?: number;
  baseDelaysMs?: readonly number[];
  /** Jitter as a fraction of the base delay, applied symmetrically. Default 0.2. */
  jitterRatio?: number;
  healthyResetMs?: number;
}

const DEFAULT_RECONNECT_DELAYS_MS: readonly number[] = [1000, 2000, 4000];

/**
 * Call `nextDelayOrExhausted()` each time a connection attempt fails or a live connection drops.
 * Delays are 1s, 2s, 4s (+-20% jitter); the 4th consecutive failure is exhausted. A connection
 * that stayed up for `healthyResetMs` (default 60s) starts the sequence over.
 */
export class ReconnectBackoff {
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly maxRetries: number;
  private readonly baseDelaysMs: readonly number[];
  private readonly jitterRatio: number;
  private readonly healthyResetMs: number;
  private failures = 0;
  private connectedAt: number | null = null;

  constructor(options: ReconnectBackoffOptions) {
    this.now = options.now;
    this.random = options.random ?? Math.random;
    this.baseDelaysMs = options.baseDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.maxRetries = options.maxRetries ?? this.baseDelaysMs.length;
    this.jitterRatio = options.jitterRatio ?? 0.2;
    this.healthyResetMs = options.healthyResetMs ?? 60_000;
  }

  get consecutiveFailures(): number {
    return this.failures;
  }

  markConnected(): void {
    this.connectedAt = this.now();
  }

  nextDelayOrExhausted(options: { retryAfterMs?: number } = {}): ReconnectDecision {
    if (this.connectedAt !== null && this.now() - this.connectedAt >= this.healthyResetMs) {
      this.failures = 0;
    }
    this.connectedAt = null;
    this.failures += 1;
    if (this.failures > this.maxRetries) {
      return { kind: "exhausted" };
    }
    if (options.retryAfterMs !== undefined) {
      return { kind: "retry", delayMs: options.retryAfterMs, attempt: this.failures };
    }
    const base = this.baseDelaysMs[Math.min(this.failures, this.baseDelaysMs.length) - 1];
    const jitter = (this.random() * 2 - 1) * this.jitterRatio;
    return { kind: "retry", delayMs: Math.round(base * (1 + jitter)), attempt: this.failures };
  }
}

class SlidingWindow {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly windowMs: number,
    private readonly now: () => number,
  ) {}

  /** Entries newer than `windowMs`. */
  count(): number {
    this.prune();
    return this.timestamps.length;
  }

  add(): void {
    this.timestamps.push(this.now());
  }

  clear(): void {
    this.timestamps.length = 0;
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }
}

export interface ErrorBurstGuardOptions {
  now: () => number;
  maxErrors?: number;
  windowMs?: number;
}

/** Trips when more than `maxErrors` (default 5) vendor errors land within `windowMs` (30s). */
export class ErrorBurstGuard {
  private readonly maxErrors: number;
  private readonly window: SlidingWindow;
  private isTripped = false;

  constructor(options: ErrorBurstGuardOptions) {
    this.maxErrors = options.maxErrors ?? 5;
    this.window = new SlidingWindow(options.windowMs ?? 30_000, options.now);
  }

  get tripped(): boolean {
    return this.isTripped;
  }

  get recentCount(): number {
    return this.window.count();
  }

  /** Records one error and returns whether the guard is tripped. */
  record(): boolean {
    this.window.add();
    if (this.window.count() > this.maxErrors) {
      this.isTripped = true;
    }
    return this.isTripped;
  }

  reset(): void {
    this.window.clear();
    this.isTripped = false;
  }
}

export interface ResponseRateCapOptions {
  now: () => number;
  maxPerWindow?: number;
  windowMs?: number;
}

/** Caps daemon-initiated `response.create` at `maxPerWindow` (default 6) per rolling minute. */
export class ResponseRateCap {
  private readonly maxPerWindow: number;
  private readonly window: SlidingWindow;

  constructor(options: ResponseRateCapOptions) {
    this.maxPerWindow = options.maxPerWindow ?? 6;
    this.window = new SlidingWindow(options.windowMs ?? 60_000, options.now);
  }

  get remaining(): number {
    return Math.max(0, this.maxPerWindow - this.window.count());
  }

  /** Takes a slot if one is free. A refused call does not consume anything. */
  tryAcquire(): boolean {
    if (this.window.count() >= this.maxPerWindow) {
      return false;
    }
    this.window.add();
    return true;
  }
}

export interface DelegationRateGuardOptions {
  now: () => number;
  maxDelegations?: number;
  windowMs?: number;
}

/** Trips when more than `maxDelegations` (default 6) delegations land within `windowMs` (60s). */
export class DelegationRateGuard {
  private readonly maxDelegations: number;
  private readonly window: SlidingWindow;
  private isTripped = false;

  constructor(options: DelegationRateGuardOptions) {
    this.maxDelegations = options.maxDelegations ?? 6;
    this.window = new SlidingWindow(options.windowMs ?? 60_000, options.now);
  }

  get tripped(): boolean {
    return this.isTripped;
  }

  /** Records one delegation and returns whether the guard is tripped. */
  record(): boolean {
    this.window.add();
    if (this.window.count() > this.maxDelegations) {
      this.isTripped = true;
    }
    return this.isTripped;
  }
}

export interface ToolChainGuardOptions {
  maxCalls?: number;
}

/** Trips when more than `maxCalls` (default 10) tool calls happen with no `reset()` between. */
export class ToolChainGuard {
  private readonly maxCalls: number;
  private calls = 0;

  constructor(options: ToolChainGuardOptions = {}) {
    this.maxCalls = options.maxCalls ?? 10;
  }

  get chainLength(): number {
    return this.calls;
  }

  get tripped(): boolean {
    return this.calls > this.maxCalls;
  }

  /** Records one tool call and returns whether the chain limit is exceeded. */
  recordToolCall(): boolean {
    this.calls += 1;
    return this.tripped;
  }

  /** Call on user speech and on agent events. */
  reset(): void {
    this.calls = 0;
  }
}
