import type { AgentPermissionRequest, AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { RealtimeAgentStatus } from "./delegation-tools.js";
import {
  buildTimelineDigestLines,
  summarizePermissionRequest,
  truncateText,
} from "./timeline-digest.js";
import type { RealtimeConversationItem } from "./vendor/realtime-vendor.js";

export const AGENT_CONTEXT_MAX_CHARS = 12_000;
export const AGENT_CONTEXT_MAX_ITEMS = 30;
export const AGENT_CONTEXT_ITEM_MAX_CHARS = 600;
export const TRANSCRIPT_TAIL_MAX_TURNS = 20;
export const TRANSCRIPT_TAIL_MAX_CHARS = 6000;

const TITLE_MAX_CHARS = 200;
const CWD_MAX_CHARS = 300;
const MODEL_MAX_CHARS = 100;
const PERMISSION_LIST_MAX = 10;
const PERMISSION_LINE_MAX_CHARS = 400;
const ERROR_MAX_CHARS = 300;

export interface RealtimeInstructionsInput {
  agentTitle: string;
  cwd: string;
  provider: string;
  model: string | null;
}

export function buildRealtimeInstructions(input: RealtimeInstructionsInput): string {
  const title = truncateText(input.agentTitle.trim(), TITLE_MAX_CHARS) || "untitled";
  const model = input.model ? `, model ${truncateText(input.model, MODEL_MAX_CHARS)}` : "";
  return [
    `You are the voice of the user's coding agent "${title}" (${truncateText(input.provider, MODEL_MAX_CHARS)}${model}), working in ${truncateText(input.cwd, CWD_MAX_CHARS)}. You speak with the user by voice while the coding agent does the work.`,
    "",
    "Rules:",
    "- You are a thin front end. For anything about the code, files, or project, delegate to the coding agent with ask_agent. Never state repository facts from memory; if you have not been told it, ask the agent.",
    "- Before calling ask_agent, say one brief spoken sentence about what you are handing off, then call it. ask_agent returns immediately; the agent works in the background.",
    "- Keep spoken replies short: one or two sentences. Do not read long text, code, paths, or diffs aloud; summarize them.",
    "- Use get_agent_status or get_recent_output when the user asks what the agent is doing or has done.",
    "- Use answer_permission only after the user has clearly said yes or no to a specific permission request. Use cancel_agent_run only when the user explicitly asks to stop the agent.",
    "- When the user has not addressed you (silence, background noise, side conversation), call wait_for_user and say nothing.",
    "- Messages from the system are events from the bridge to the coding agent (it finished, hit an error, or needs permission). Relay them to the user concisely, in your own words.",
  ].join("\n");
}

export interface AgentContextInput {
  title: string;
  cwd: string;
  provider: string;
  model: string | null;
  status: RealtimeAgentStatus;
  pendingPermissions: readonly AgentPermissionRequest[];
  recentItems: readonly AgentTimelineItem[];
}

export function buildAgentContextItem(input: AgentContextInput): RealtimeConversationItem {
  const header: string[] = [
    "Context for the coding agent you speak for (a snapshot; later system messages report changes).",
    `Title: ${truncateText(input.title.trim(), TITLE_MAX_CHARS) || "untitled"}`,
    `Directory: ${truncateText(input.cwd, CWD_MAX_CHARS)}`,
    `Provider: ${truncateText(input.provider, MODEL_MAX_CHARS)}`,
    `Model: ${input.model ? truncateText(input.model, MODEL_MAX_CHARS) : "default"}`,
    `Status: ${input.status.lifecycle}`,
  ];
  if (input.status.lastError) {
    header.push(`Last error: ${truncateText(input.status.lastError, ERROR_MAX_CHARS)}`);
  }
  if (input.pendingPermissions.length === 0) {
    header.push("Pending permissions: none");
  } else {
    header.push("Pending permissions:");
    for (const request of input.pendingPermissions.slice(0, PERMISSION_LIST_MAX)) {
      const line = `- ${truncateText(request.id, 100)}: ${summarizePermissionRequest(request)}`;
      header.push(truncateText(line, PERMISSION_LINE_MAX_CHARS));
    }
    const omitted = input.pendingPermissions.length - PERMISSION_LIST_MAX;
    if (omitted > 0) {
      header.push(`- (${omitted} more not shown)`);
    }
  }

  const activityLabel = "Recent activity (oldest first):";
  const headerText = header.join("\n");
  const digestBudget = AGENT_CONTEXT_MAX_CHARS - headerText.length - activityLabel.length - 2;
  const lines = buildTimelineDigestLines(input.recentItems, {
    maxItems: AGENT_CONTEXT_MAX_ITEMS,
    maxItemChars: AGENT_CONTEXT_ITEM_MAX_CHARS,
    maxChars: digestBudget,
  });
  const activity =
    lines.length === 0 ? "Recent activity: none" : `${activityLabel}\n${lines.join("\n")}`;
  return { type: "message", role: "system", text: `${headerText}\n${activity}` };
}

export interface RealtimeTranscriptUtterance {
  role: "user" | "assistant";
  text: string;
}

/**
 * Chronological user/assistant message items from the newest `maxTurns` utterances that fit in
 * `maxChars` of text. Older utterances are dropped first; an oversized newest utterance is cut.
 */
export function buildTranscriptTailItems(
  utterances: readonly RealtimeTranscriptUtterance[],
  maxTurns: number = TRANSCRIPT_TAIL_MAX_TURNS,
  maxChars: number = TRANSCRIPT_TAIL_MAX_CHARS,
): RealtimeConversationItem[] {
  if (maxTurns <= 0 || maxChars <= 0) {
    return [];
  }
  const candidates = utterances
    .map((utterance) => ({ role: utterance.role, text: utterance.text.trim() }))
    .filter((utterance) => utterance.text.length > 0)
    .slice(-maxTurns);

  const kept: RealtimeConversationItem[] = [];
  let remaining = maxChars;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const { role, text } = candidates[index];
    if (text.length <= remaining) {
      kept.push({ type: "message", role, text });
      remaining -= text.length;
      continue;
    }
    if (kept.length === 0) {
      kept.push({ type: "message", role, text: truncateText(text, remaining) });
    }
    break;
  }
  return kept.toReversed();
}
