import { describe, expect, it, vi } from "vitest";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { handleVoiceEndedActivityLog } from "@/voice/voice-ended";

type ActivityLogPayload = Extract<SessionOutboundMessage, { type: "activity_log" }>["payload"];

function createLog(overrides: Partial<ActivityLogPayload>): ActivityLogPayload {
  return {
    id: "log-1",
    timestamp: new Date(0),
    type: "error",
    content: "Voice ended after 5 minutes of silence.",
    ...overrides,
  };
}

function createHarness(handled: boolean) {
  const voiceRuntime = { handleVoiceEndedByServer: vi.fn().mockReturnValue(handled) };
  const notifyError = vi.fn();
  return { voiceRuntime, notifyError, input: { serverId: "server-1", voiceRuntime, notifyError } };
}

describe("handleVoiceEndedActivityLog", () => {
  it("stops voice for the host and shows the message once", () => {
    const { voiceRuntime, notifyError, input } = createHarness(true);

    handleVoiceEndedActivityLog(
      createLog({ metadata: { voiceEnded: true, reasonCode: "idle_timeout" } }),
      input,
    );

    expect(voiceRuntime.handleVoiceEndedByServer).toHaveBeenCalledExactlyOnceWith("server-1");
    expect(notifyError).toHaveBeenCalledExactlyOnceWith("Voice ended after 5 minutes of silence.");
  });

  it("shows nothing when voice was not active for that host", () => {
    const { voiceRuntime, notifyError, input } = createHarness(false);

    handleVoiceEndedActivityLog(createLog({ metadata: { voiceEnded: true } }), input);

    expect(voiceRuntime.handleVoiceEndedByServer).toHaveBeenCalledOnce();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("leaves voice running for an ordinary error log", () => {
    const { voiceRuntime, notifyError, input } = createHarness(true);

    handleVoiceEndedActivityLog(createLog({ metadata: { voiceAbortFailed: true } }), input);
    handleVoiceEndedActivityLog(createLog({}), input);

    expect(voiceRuntime.handleVoiceEndedByServer).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("ignores the flag on a log that is not an error", () => {
    const { voiceRuntime, notifyError, input } = createHarness(true);

    handleVoiceEndedActivityLog(
      createLog({ type: "system", metadata: { voiceEnded: true } }),
      input,
    );

    expect(voiceRuntime.handleVoiceEndedByServer).not.toHaveBeenCalled();
    expect(notifyError).not.toHaveBeenCalled();
  });

  it("does nothing without a voice runtime", () => {
    const notifyError = vi.fn();

    handleVoiceEndedActivityLog(createLog({ metadata: { voiceEnded: true } }), {
      serverId: "server-1",
      voiceRuntime: null,
      notifyError,
    });

    expect(notifyError).not.toHaveBeenCalled();
  });
});
