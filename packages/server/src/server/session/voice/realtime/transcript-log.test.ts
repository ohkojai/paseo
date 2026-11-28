import { describe, expect, it } from "vitest";
import {
  TRANSCRIPT_LOG_MAX_CHARS,
  TRANSCRIPT_LOG_MAX_UTTERANCES,
  TranscriptLog,
} from "./transcript-log.js";

describe("TranscriptLog", () => {
  it("keeps a user utterance ahead of the assistant reply that finished before its transcript arrived", () => {
    const log = new TranscriptLog();

    log.reserveUser("u1", 100);
    log.addAssistant("a1", "Sure, checking.", 300);
    log.completeUser("u1", " run the tests ", 450);

    expect(log.utterances).toEqual([
      { role: "user", text: "run the tests", at: 100 },
      { role: "assistant", text: "Sure, checking.", at: 300 },
    ]);
  });

  it("hides a reserved utterance until its transcript arrives and drops empty transcripts", () => {
    const log = new TranscriptLog();

    log.reserveUser("u1", 100);
    expect(log.utterances).toEqual([]);

    log.completeUser("u1", "   ", 200);
    log.addAssistant("a1", "", 210);

    expect(log.utterances).toEqual([]);
  });

  it("appends a user transcript that had no reservation", () => {
    const log = new TranscriptLog();

    log.completeUser("u9", "hello", 50);

    expect(log.utterances).toEqual([{ role: "user", text: "hello", at: 50 }]);
  });

  it("caps the number of utterances, oldest first", () => {
    const log = new TranscriptLog();

    for (let index = 0; index < TRANSCRIPT_LOG_MAX_UTTERANCES + 5; index += 1) {
      log.addAssistant(`a${index}`, `line ${index}`, index);
    }

    const { utterances } = log;
    expect(utterances).toHaveLength(TRANSCRIPT_LOG_MAX_UTTERANCES);
    expect(utterances[0].text).toBe("line 5");
    expect(utterances.at(-1)?.text).toBe(`line ${TRANSCRIPT_LOG_MAX_UTTERANCES + 4}`);
  });

  it("caps total characters, oldest first, but always keeps the newest utterance", () => {
    const log = new TranscriptLog();
    const big = "x".repeat(TRANSCRIPT_LOG_MAX_CHARS / 2 + 1);

    log.addAssistant("a1", big, 1);
    log.addAssistant("a2", big, 2);
    log.addAssistant("a3", "tail", 3);

    expect(log.utterances.map((utterance) => utterance.text.length)).toEqual([big.length, 4]);
  });
});
