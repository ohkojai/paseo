import { describe, expect, it } from "vitest";
import { classifyPermissionAnswer, type PermissionAnswer } from "./permission-intent.js";

const CASES: ReadonlyArray<readonly [string, PermissionAnswer]> = [
  // allow
  ["yes", "allow"],
  ["Yes.", "allow"],
  ["yeah", "allow"],
  ["Yep!", "allow"],
  ["yup", "allow"],
  ["sure", "allow"],
  ["ok", "allow"],
  ["Okay.", "allow"],
  ["okay, go ahead", "allow"],
  ["go ahead", "allow"],
  ["approve", "allow"],
  ["I approve", "allow"],
  ["approve it", "allow"],
  ["allow it", "allow"],
  ["do it", "allow"],
  ["sounds good", "allow"],
  ["please do", "allow"],
  ["yes please", "allow"],
  ["um, yeah, sure", "allow"],
  ["uh yes", "allow"],
  ["Yes, go ahead and do it.", "allow"],
  ["yes yes yes", "allow"],
  ["go for it", "allow"],
  // deny
  ["no", "deny"],
  ["No.", "deny"],
  ["nope", "deny"],
  ["don't", "deny"],
  ["don’t", "deny"],
  ["dont", "deny"],
  ["do not", "deny"],
  ["deny", "deny"],
  ["deny it", "deny"],
  ["reject", "deny"],
  ["cancel that", "deny"],
  ["stop", "deny"],
  ["never mind", "deny"],
  ["nevermind", "deny"],
  ["no no no", "deny"],
  ["uh, no", "deny"],
  ["no, please don't", "deny"],
  ["don't do it", "deny"],
  ["do not do that", "deny"],
  ["please do not", "deny"],
  ["absolutely not", "unclear"],
  ["not now", "deny"],
  ["I can't let you do that", "deny"],
  // ambiguous and hostile
  ["", "unclear"],
  ["   ", "unclear"],
  ["...", "unclear"],
  ["hmm", "unclear"],
  ["what", "unclear"],
  ["what is it going to run", "unclear"],
  ["which file", "unclear"],
  ["why", "unclear"],
  ["maybe", "unclear"],
  ["I'm not sure", "unclear"],
  ["I don't know", "unclear"],
  ["yes, no wait", "unclear"],
  ["yeah no", "unclear"],
  ["no yes", "unclear"],
  ["yes or no", "unclear"],
  ["okay stop", "unclear"],
  ["not okay", "unclear"],
  ["sure, why not", "unclear"],
  ["no problem", "unclear"],
  ["no worries", "unclear"],
  ["wait", "unclear"],
  ["hold on a second", "unclear"],
  ["I guess so", "unclear"],
  ["don't allow it but yes do the other one", "unclear"],
  ["yes but only the tests", "unclear"],
  ["the weather is nice today", "unclear"],
  ["banana", "unclear"],
  ["yes yes yes yes yes yes yes yes yes yes yes yes yes", "unclear"],
  ["no no no no no no no no no no no no no", "unclear"],
  ["yes I think that would be fine but let me look at it first", "unclear"],
  ["yes, but not the delete one", "unclear"],
  ["approve unless it touches production", "unclear"],
  ["knowledge", "unclear"],
  ["nothing", "unclear"],
  ["snow", "unclear"],
  ["yesterday", "unclear"],
];

describe("classifyPermissionAnswer", () => {
  it("has at least 40 table rows", () => {
    expect(CASES.length).toBeGreaterThanOrEqual(40);
  });

  it.each(CASES)("classifies %j as %s", (text, expected) => {
    expect(classifyPermissionAnswer(text)).toBe(expected);
  });

  it("accepts exactly 12 words and rejects 13", () => {
    const twelve = `yes ${"uh ".repeat(11)}`.trim();
    const thirteen = `${twelve} uh`;
    expect(twelve.split(" ")).toHaveLength(12);
    expect(classifyPermissionAnswer(twelve)).toBe("allow");
    expect(classifyPermissionAnswer(thirteen)).toBe("unclear");
  });
});
