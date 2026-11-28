import { describe, expect, it } from "vitest";
import {
  DelegationRateGuard,
  ErrorBurstGuard,
  IdleGuard,
  ReconnectBackoff,
  ResponseRateCap,
  SessionCapGuard,
  ToolChainGuard,
} from "./guards.js";
import { ManualClock } from "./test-utils/manual-clock.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;

describe("IdleGuard", () => {
  it("fires onIdle after the default 5 minutes without activity", () => {
    const clock = new ManualClock();
    let idleCount = 0;
    const guard = new IdleGuard({ clock, onIdle: () => (idleCount += 1) });

    guard.start();
    clock.advance(5 * MINUTE - 1);
    expect(idleCount).toBe(0);
    clock.advance(1);

    expect(idleCount).toBe(1);
    expect(guard.idle).toBe(true);
    expect(guard.running).toBe(false);
  });

  it("restarts the idle window on touch()", () => {
    const clock = new ManualClock();
    let idleCount = 0;
    const guard = new IdleGuard({
      clock,
      idleTimeoutMs: 10 * SECOND,
      onIdle: () => (idleCount += 1),
    });

    guard.start();
    clock.advance(9 * SECOND);
    guard.touch();
    clock.advance(9 * SECOND);
    expect(idleCount).toBe(0);
    clock.advance(1 * SECOND);

    expect(idleCount).toBe(1);
  });

  it("fires once and not at all after stop()", () => {
    const clock = new ManualClock();
    let idleCount = 0;
    const guard = new IdleGuard({ clock, idleTimeoutMs: SECOND, onIdle: () => (idleCount += 1) });

    guard.start();
    clock.advance(10 * SECOND);
    expect(idleCount).toBe(1);

    guard.start();
    guard.stop();
    clock.advance(10 * SECOND);
    expect(idleCount).toBe(1);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("ignores touch() while stopped", () => {
    const clock = new ManualClock();
    const guard = new IdleGuard({ clock, idleTimeoutMs: SECOND, onIdle: () => undefined });

    guard.touch();

    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("SessionCapGuard", () => {
  it("fires after the default 3 hours", () => {
    const clock = new ManualClock();
    let capCount = 0;
    const guard = new SessionCapGuard({ clock, onCap: () => (capCount += 1) });

    guard.start();
    clock.advance(3 * 60 * MINUTE - 1);
    expect(capCount).toBe(0);
    expect(guard.remainingMs()).toBe(1);
    clock.advance(1);

    expect(capCount).toBe(1);
    expect(guard.capped).toBe(true);
    expect(guard.elapsedMs()).toBe(3 * 60 * MINUTE);
  });

  it("is not extended by anything but stop()", () => {
    const clock = new ManualClock();
    let capCount = 0;
    const guard = new SessionCapGuard({ clock, maxSessionMs: 100, onCap: () => (capCount += 1) });

    guard.start();
    guard.start();
    clock.advance(99);
    guard.stop();
    clock.advance(1000);

    expect(capCount).toBe(0);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("ReconnectBackoff", () => {
  const noJitter = () => 0.5;

  it("backs off 1s, 2s, 4s and then reports exhaustion", () => {
    const clock = new ManualClock();
    const backoff = new ReconnectBackoff({ now: () => clock.now(), random: noJitter });

    expect([
      backoff.nextDelayOrExhausted(),
      backoff.nextDelayOrExhausted(),
      backoff.nextDelayOrExhausted(),
      backoff.nextDelayOrExhausted(),
    ]).toEqual([
      { kind: "retry", delayMs: 1000, attempt: 1 },
      { kind: "retry", delayMs: 2000, attempt: 2 },
      { kind: "retry", delayMs: 4000, attempt: 3 },
      { kind: "exhausted" },
    ]);
    expect(backoff.consecutiveFailures).toBe(4);
  });

  it("applies symmetric jitter of up to 20 percent", () => {
    const low = new ReconnectBackoff({ now: () => 0, random: () => 0 });
    const high = new ReconnectBackoff({ now: () => 0, random: () => 1 });

    expect(low.nextDelayOrExhausted()).toEqual({ kind: "retry", delayMs: 800, attempt: 1 });
    expect(high.nextDelayOrExhausted()).toEqual({ kind: "retry", delayMs: 1200, attempt: 1 });
  });

  it("honors a retry-after override without jitter", () => {
    const backoff = new ReconnectBackoff({ now: () => 0, random: () => 0 });

    expect(backoff.nextDelayOrExhausted({ retryAfterMs: 9000 })).toEqual({
      kind: "retry",
      delayMs: 9000,
      attempt: 1,
    });
    expect(backoff.nextDelayOrExhausted()).toEqual({ kind: "retry", delayMs: 1600, attempt: 2 });
  });

  it("resets after 60 seconds of healthy connection", () => {
    const clock = new ManualClock();
    const backoff = new ReconnectBackoff({ now: () => clock.now(), random: noJitter });
    backoff.nextDelayOrExhausted();
    backoff.nextDelayOrExhausted();

    backoff.markConnected();
    clock.advance(60 * SECOND);

    expect(backoff.nextDelayOrExhausted()).toEqual({ kind: "retry", delayMs: 1000, attempt: 1 });
  });

  it("does not reset when the connection was healthy for less than 60 seconds", () => {
    const clock = new ManualClock();
    const backoff = new ReconnectBackoff({ now: () => clock.now(), random: noJitter });
    backoff.nextDelayOrExhausted();

    backoff.markConnected();
    clock.advance(60 * SECOND - 1);

    expect(backoff.nextDelayOrExhausted()).toEqual({ kind: "retry", delayMs: 2000, attempt: 2 });
  });

  it("stays exhausted until a healthy period resets it", () => {
    const clock = new ManualClock();
    const backoff = new ReconnectBackoff({
      now: () => clock.now(),
      random: noJitter,
      maxRetries: 1,
    });

    backoff.nextDelayOrExhausted();
    expect(backoff.nextDelayOrExhausted()).toEqual({ kind: "exhausted" });
    expect(backoff.nextDelayOrExhausted()).toEqual({ kind: "exhausted" });
  });
});

describe("ErrorBurstGuard", () => {
  it("trips on the sixth error inside 30 seconds", () => {
    const clock = new ManualClock();
    const guard = new ErrorBurstGuard({ now: () => clock.now() });

    const results = Array.from({ length: 6 }, () => {
      clock.advance(SECOND);
      return guard.record();
    });

    expect(results).toEqual([false, false, false, false, false, true]);
    expect(guard.tripped).toBe(true);
  });

  it("forgets errors older than the window", () => {
    const clock = new ManualClock();
    const guard = new ErrorBurstGuard({ now: () => clock.now() });

    for (let index = 0; index < 5; index += 1) {
      guard.record();
    }
    clock.advance(30 * SECOND);

    expect(guard.record()).toBe(false);
    expect(guard.recentCount).toBe(1);
  });

  it("stays tripped until reset()", () => {
    const clock = new ManualClock();
    const guard = new ErrorBurstGuard({ now: () => clock.now(), maxErrors: 1 });
    guard.record();
    guard.record();
    clock.advance(10 * MINUTE);

    expect(guard.tripped).toBe(true);
    guard.reset();
    expect(guard.tripped).toBe(false);
    expect(guard.record()).toBe(false);
  });
});

describe("ResponseRateCap", () => {
  it("allows 6 acquisitions per rolling minute", () => {
    const clock = new ManualClock();
    const cap = new ResponseRateCap({ now: () => clock.now() });

    const first = Array.from({ length: 7 }, () => cap.tryAcquire());

    expect(first).toEqual([true, true, true, true, true, true, false]);
    expect(cap.remaining).toBe(0);
  });

  it("frees a slot exactly one minute after it was taken", () => {
    const clock = new ManualClock();
    const cap = new ResponseRateCap({ now: () => clock.now() });
    cap.tryAcquire();
    clock.advance(10 * SECOND);
    for (let index = 0; index < 5; index += 1) {
      cap.tryAcquire();
    }

    clock.advance(50 * SECOND - 1);
    expect(cap.tryAcquire()).toBe(false);
    clock.advance(1);

    expect(cap.tryAcquire()).toBe(true);
    expect(cap.tryAcquire()).toBe(false);
  });

  it("does not consume a slot when the acquisition is refused", () => {
    const clock = new ManualClock();
    const cap = new ResponseRateCap({ now: () => clock.now(), maxPerWindow: 1 });
    cap.tryAcquire();
    cap.tryAcquire();
    cap.tryAcquire();

    clock.advance(MINUTE);

    expect(cap.tryAcquire()).toBe(true);
  });
});

describe("DelegationRateGuard", () => {
  it("trips on the seventh delegation within a minute", () => {
    const clock = new ManualClock();
    const guard = new DelegationRateGuard({ now: () => clock.now() });

    const results = Array.from({ length: 7 }, () => guard.record());

    expect(results).toEqual([false, false, false, false, false, false, true]);
    expect(guard.tripped).toBe(true);
  });

  it("does not count delegations older than the window", () => {
    const clock = new ManualClock();
    const guard = new DelegationRateGuard({ now: () => clock.now() });
    for (let index = 0; index < 6; index += 1) {
      guard.record();
    }

    clock.advance(MINUTE);

    expect(guard.record()).toBe(false);
    expect(guard.tripped).toBe(false);
  });
});

describe("ToolChainGuard", () => {
  it("trips on the eleventh tool call without a reset", () => {
    const guard = new ToolChainGuard();

    const results = Array.from({ length: 11 }, () => guard.recordToolCall());

    expect(results.slice(0, 10)).toEqual(Array(10).fill(false));
    expect(results[10]).toBe(true);
    expect(guard.tripped).toBe(true);
  });

  it("starts a new chain after reset()", () => {
    const guard = new ToolChainGuard();
    for (let index = 0; index < 10; index += 1) {
      guard.recordToolCall();
    }

    guard.reset();

    expect(guard.chainLength).toBe(0);
    expect(guard.recordToolCall()).toBe(false);
    expect(guard.tripped).toBe(false);
  });
});
