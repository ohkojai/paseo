import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import type { VoiceRuntime } from "@/voice/voice-runtime";

type ActivityLogPayload = Extract<SessionOutboundMessage, { type: "activity_log" }>["payload"];

/**
 * The daemon reports that it ended realtime voice on its own (idle, session cap, quota, content
 * block) as an error activity log flagged `voiceEnded`. Older daemons never send the flag.
 */
export function handleVoiceEndedActivityLog(
  data: ActivityLogPayload,
  input: {
    serverId: string;
    voiceRuntime: Pick<VoiceRuntime, "handleVoiceEndedByServer"> | null;
    notifyError: (message: string) => void;
  },
): void {
  if (data.type !== "error" || data.metadata?.voiceEnded !== true) {
    return;
  }
  if (input.voiceRuntime?.handleVoiceEndedByServer(input.serverId)) {
    input.notifyError(data.content);
  }
}
