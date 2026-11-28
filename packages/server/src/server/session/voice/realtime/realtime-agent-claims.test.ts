import { describe, expect, it } from "vitest";
import { RealtimeAgentClaims } from "./realtime-agent-claims.js";

describe("RealtimeAgentClaims", () => {
  it("refuses a second claim on the same agent and allows other agents", () => {
    const claims = new RealtimeAgentClaims();

    const first = claims.claim("agent-a");

    expect(first).not.toBeNull();
    expect(claims.claim("agent-a")).toBeNull();
    expect(claims.claim("agent-b")).not.toBeNull();
  });

  it("frees the agent when the claim is released", () => {
    const claims = new RealtimeAgentClaims();
    const release = claims.claim("agent-a");

    release?.();

    expect(claims.claim("agent-a")).not.toBeNull();
  });

  it("ignores a repeated release once the agent was claimed again", () => {
    const claims = new RealtimeAgentClaims();
    const releaseFirst = claims.claim("agent-a");
    releaseFirst?.();
    const releaseSecond = claims.claim("agent-a");

    releaseFirst?.();

    expect(releaseSecond).not.toBeNull();
    expect(claims.claim("agent-a")).toBeNull();
  });
});
