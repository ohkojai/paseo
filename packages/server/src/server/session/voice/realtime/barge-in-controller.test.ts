import { describe, expect, it } from "vitest";
import {
  BargeInController,
  isBackchannelText,
  type BargeInControllerOptions,
} from "./barge-in-controller.js";
import { ManualClock } from "./test-utils/manual-clock.js";

describe("isBackchannelText", () => {
  it.each([
    "mm",
    "Mm.",
    "mmm",
    "mhm",
    "Mhm.",
    "mm-hm",
    "Mm-hmm.",
    "mmhmm",
    "hmm",
    "uh-huh",
    "Uh-huh.",
    "uh huh",
    "yeah",
    "Yeah.",
    "yep",
    "yup",
    "okay",
    "Okay.",
    "ok",
    "right",
    "Right.",
    "sure",
    "i see",
    "I see.",
    "got it",
    "Got it!",
    "yeah, okay",
    "mm-hm, yeah",
    "okay, got it",
    "",
    "   ",
    "...",
  ])("treats %j as a backchannel", (text) => {
    expect(isBackchannelText(text)).toBe(true);
  });

  it.each([
    "yes",
    "Yes.",
    "no",
    "stop",
    "wait",
    "Stop, wait.",
    "yeah stop",
    "okay but run the tests first",
    "hold on",
    "run the tests",
    "actually",
    "right now",
    "got it wrong",
    "yeah yeah yeah yeah yeah",
    "uh",
  ])("treats %j as speech", (text) => {
    expect(isBackchannelText(text)).toBe(false);
  });

  it.each(["yeah", "Yep.", "okay", "ok", "sure", "yeah, okay"])(
    "treats %j as an answer, not a backchannel, while an approval is pending",
    (text) => {
      expect(isBackchannelText(text, { approvalPending: true })).toBe(false);
    },
  );

  it.each(["mm-hm", "uh-huh", "i see", "got it", "right", "hmm", ""])(
    "keeps %j a backchannel while an approval is pending",
    (text) => {
      expect(isBackchannelText(text, { approvalPending: true })).toBe(true);
    },
  );
});

type Call = "hold" | "release" | "drop" | "end";

function setup(options: Partial<BargeInControllerOptions> = {}) {
  const clock = new ManualClock(0);
  const calls: Array<{ call: Call; at: number }> = [];
  const model = { loudUntil: Number.NEGATIVE_INFINITY, approval: false };
  const record = (call: Call) => () => calls.push({ call, at: clock.now() });
  const controller = new BargeInController({
    clock,
    hold: record("hold"),
    release: record("release"),
    dropAndSquelch: record("drop"),
    endSquelch: record("end"),
    isModelSpeaking: (withinMs) => {
      const lastLoud = Math.min(model.loudUntil, clock.now());
      return clock.now() - lastLoud < withinMs;
    },
    isApprovalPending: () => model.approval,
    ...options,
  });
  return {
    clock,
    controller,
    model,
    calls,
    names: () => calls.map((entry) => entry.call),
    speakFor(ms: number) {
      model.loudUntil = clock.now() + ms;
    },
    speakForever() {
      model.loudUntil = Number.POSITIVE_INFINITY;
    },
    stopModel() {
      model.loudUntil = clock.now();
    },
  };
}

describe("BargeInController onset and transcript decision", () => {
  it("holds once at onset and ignores a repeated onset", () => {
    const { controller, names } = setup();
    controller.onUserSpeechStarted();
    controller.onUserSpeechStarted();

    expect(names()).toEqual(["hold"]);
    expect(controller.phase).toBe("holding");
  });

  it("releases on a backchannel delta and ignores later deltas of the same onset", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(1100);
    controller.onUserTranscriptDelta("Mm-hmm.");
    controller.onUserTranscriptDelta("stop talking");
    clock.advance(5000);

    expect(names()).toEqual(["hold", "release"]);
    expect(controller.phase).toBe("idle");
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("treats a non-backchannel delta as an interruption and squelches while the model talks", () => {
    const { clock, controller, calls, names, speakFor } = setup({ pollMs: 10 });
    speakFor(1250);
    controller.onUserSpeechStarted();
    clock.advance(1170);
    controller.onUserTranscriptDelta("Stop, wait.");

    expect(names()).toEqual(["hold", "drop"]);
    expect(controller.phase).toBe("squelching");

    clock.advance(329);
    expect(names()).toEqual(["hold", "drop"]);
    clock.advance(1);
    // The model's last loud frame was at 1250, so it has been silent for 250 ms at 1500.
    expect(calls[2]).toEqual({ call: "end", at: 1500 });
    expect(controller.phase).toBe("idle");
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("ends the squelch at once when the model is already quiet", () => {
    const { clock, controller, names } = setup();
    controller.onUserSpeechStarted();
    clock.advance(800);
    controller.onUserTranscriptDelta("hey wait a second");

    expect(names()).toEqual(["hold", "drop", "end"]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("skips blank deltas and decides on the first non-blank one", () => {
    const { controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("  ");
    controller.onUserTranscriptDelta("");
    expect(names()).toEqual(["hold"]);

    controller.onUserTranscriptDelta("no");
    expect(names()).toEqual(["hold", "drop"]);
  });

  it("reads yeah as an answer, not a backchannel, while an approval is pending", () => {
    const { controller, model, names, speakForever } = setup();
    speakForever();
    model.approval = true;
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("Yeah.");

    expect(names()).toEqual(["hold", "drop"]);
  });

  it("ignores transcript deltas, stops and ends while idle", () => {
    const { controller, names } = setup();
    controller.onUserTranscriptDelta("hello there");
    controller.onUserSpeechStopped();

    expect(names()).toEqual([]);
    expect(controller.phase).toBe("idle");
  });
});

describe("BargeInController 1.5 s rule", () => {
  it("releases when the model is still speaking 1.5 s after onset", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(1499);
    expect(names()).toEqual(["hold"]);
    clock.advance(1);

    expect(names()).toEqual(["hold", "release"]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("treats a model that is no longer loud as interrupted", () => {
    const { clock, controller, calls, speakFor } = setup();
    speakFor(900);
    controller.onUserSpeechStarted();
    clock.advance(1500);

    expect(calls.map((entry) => entry.call)).toEqual(["hold", "drop", "end"]);
    expect(calls[1].at).toBe(1500);
  });

  it("counts the model as speaking when it was loud within 250 ms and not before", () => {
    const loud = setup();
    loud.speakFor(1500 - 249);
    loud.controller.onUserSpeechStarted();
    loud.clock.advance(1500);
    expect(loud.names()).toEqual(["hold", "release"]);

    const quiet = setup();
    quiet.speakFor(1500 - 250);
    quiet.controller.onUserSpeechStarted();
    quiet.clock.advance(1500);
    expect(quiet.names()).toEqual(["hold", "drop", "end"]);
  });

  it("does not decide at 1.5 s once the detector has stopped; the stop rule governs", () => {
    const { clock, controller, calls, names } = setup();
    controller.onUserSpeechStarted();
    clock.advance(500);
    controller.onUserSpeechStopped();
    clock.advance(1000);
    expect(names()).toEqual(["hold"]);

    clock.advance(999);
    expect(names()).toEqual(["hold"]);
    clock.advance(1);
    expect(calls[1]).toEqual({ call: "release", at: 2500 });
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe("BargeInController detector stop", () => {
  it("releases 2.0 s after the stop when no transcript arrived", () => {
    const { clock, controller, calls } = setup();
    controller.onUserSpeechStarted();
    clock.advance(300);
    controller.onUserSpeechStopped();
    clock.advance(1999);
    expect(calls).toHaveLength(1);
    clock.advance(1);

    expect(calls[1]).toEqual({ call: "release", at: 2300 });
  });

  it("lets a transcript that arrives inside the window decide, and cancels the stop timer", () => {
    const { clock, controller, calls, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(500);
    controller.onUserSpeechStopped();
    clock.advance(700);
    controller.onUserTranscriptDelta("wait");
    expect(names()).toEqual(["hold", "drop"]);
    clock.advance(10_000);

    // No release from the cancelled stop timer; the squelch ends 1.5 s after the stop (at 500).
    expect(names()).toEqual(["hold", "drop", "end"]);
    expect(calls[2].at).toBe(2000);
  });

  it("ends the squelch 1.5 s after the stop even when the model keeps talking", () => {
    const { clock, controller, calls, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(500);
    controller.onUserTranscriptDelta("stop");
    clock.advance(500);
    controller.onUserSpeechStopped();
    clock.advance(1499);
    expect(calls.map((entry) => entry.call)).toEqual(["hold", "drop"]);
    clock.advance(1);

    expect(calls[2]).toEqual({ call: "end", at: 2500 });
    expect(clock.pendingTimerCount).toBe(0);
  });

  it("counts the squelch window from the stop when the decision comes later", () => {
    const { clock, controller, calls, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(300);
    controller.onUserSpeechStopped();
    clock.advance(1200);
    controller.onUserTranscriptDelta("stop it");
    expect(calls.map((entry) => entry.call)).toEqual(["hold", "drop"]);
    clock.advance(299);
    expect(calls).toHaveLength(2);
    clock.advance(1);

    expect(calls[2]).toEqual({ call: "end", at: 1800 });
  });

  it("ends the squelch at once when the user stopped more than 1.5 s ago", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    controller.onUserSpeechStopped();
    // The stop rule would release at 2.0 s, so the transcript arrives just inside it.
    clock.advance(1990);
    controller.onUserTranscriptDelta("stop it");

    expect(names()).toEqual(["hold", "drop", "end"]);
  });

  it("ends the squelch when the model falls silent, whichever comes first", () => {
    const { clock, controller, calls, speakFor } = setup();
    speakFor(2000);
    controller.onUserSpeechStarted();
    clock.advance(1000);
    controller.onUserTranscriptDelta("stop it");
    clock.advance(1000);
    controller.onUserSpeechStopped();
    clock.advance(400);

    // Model silent 250 ms at 2250, long before 1.5 s after the stop at 2000.
    expect(calls.map((entry) => entry.call)).toEqual(["hold", "drop", "end"]);
    expect(calls[2].at).toBe(2250);
  });
});

describe("BargeInController repeated onsets", () => {
  it("extends the hold when the detector flaps: no second hold, stop timer cancelled", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(300);
    controller.onUserSpeechStopped();
    clock.advance(500);
    controller.onUserSpeechStarted();
    clock.advance(5000);

    // The stop timer (2.0 s after the first stop) was cancelled; the 1.5 s rule releases.
    expect(names()).toEqual(["hold", "release"]);
  });

  it("anchors the 1.5 s rule on the first onset", () => {
    const { clock, controller, calls, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(300);
    controller.onUserSpeechStopped();
    clock.advance(500);
    controller.onUserSpeechStarted();
    clock.advance(699);
    expect(calls).toHaveLength(1);
    clock.advance(1);

    expect(calls[1]).toEqual({ call: "release", at: 1500 });
  });

  it("decides at once on a second onset after the 1.5 s deadline passed unattended", () => {
    const { clock, controller, names } = setup();
    controller.onUserSpeechStarted();
    clock.advance(200);
    controller.onUserSpeechStopped();
    clock.advance(1700);
    controller.onUserSpeechStarted();

    // No transcript, model quiet, 1.9 s after the first onset: interruption.
    expect(names()).toEqual(["hold", "drop", "end"]);
  });

  it("extends a squelch when the user speaks again", () => {
    const { clock, controller, calls, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    clock.advance(400);
    controller.onUserTranscriptDelta("stop");
    controller.onUserSpeechStopped();
    clock.advance(1000);
    controller.onUserSpeechStarted();
    clock.advance(1000);
    // The first stop-based end (at 1900) was cancelled by the second onset.
    expect(calls.map((entry) => entry.call)).toEqual(["hold", "drop"]);

    controller.onUserSpeechStopped();
    clock.advance(1500);

    expect(calls[2]).toEqual({ call: "end", at: 3900 });
    expect(calls.filter((entry) => entry.call === "hold")).toHaveLength(1);
  });

  it("starts a fresh hold for the next onset after a decision", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("mm");
    controller.onUserSpeechStopped();
    clock.advance(100);
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("wait a moment");

    expect(names()).toEqual(["hold", "release", "hold", "drop"]);
  });

  it("does not hold again for a still-active onset after a release", () => {
    const { controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("mm");
    controller.onUserSpeechStarted();

    expect(names()).toEqual(["hold", "release"]);
  });
});

describe("BargeInController dispose", () => {
  it("cancels every timer and ignores later input", () => {
    const { clock, controller, names, speakForever } = setup();
    speakForever();
    controller.onUserSpeechStarted();
    controller.onUserSpeechStopped();
    controller.dispose();
    controller.onUserSpeechStarted();
    controller.onUserTranscriptDelta("stop");
    clock.advance(10_000);

    expect(names()).toEqual(["hold"]);
    expect(clock.pendingTimerCount).toBe(0);
  });
});
