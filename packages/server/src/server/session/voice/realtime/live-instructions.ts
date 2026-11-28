import type { AgentPermissionRequest, AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { RealtimeAgentStatus } from "./realtime-agent-types.js";
import {
  buildTimelineDigestLines,
  summarizePermissionRequest,
  truncateText,
} from "./timeline-digest.js";

export const AGENT_CONTEXT_MAX_CHARS = 12_000;
export const AGENT_CONTEXT_MAX_ITEMS = 30;
export const AGENT_CONTEXT_ITEM_MAX_CHARS = 600;

export interface RealtimeInstructionsInput {
  agentTitle: string;
  cwd: string;
  provider: string;
  model: string | null;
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

export interface RealtimeTranscriptUtterance {
  role: "user" | "assistant";
  text: string;
}

export const LIVE_INSTRUCTIONS_MAX_CHARS = 3000;
export const LIVE_START_INPUT_MAX_MESSAGES = 128;
export const LIVE_START_INPUT_MAX_CHARS = 24_000;

const TITLE_MAX_CHARS = 200;
const CWD_MAX_CHARS = 300;
const PROVIDER_MAX_CHARS = 100;
const MODEL_MAX_CHARS = 100;
const PERMISSION_LIST_MAX = 10;
const PERMISSION_LINE_MAX_CHARS = 400;
const ERROR_MAX_CHARS = 300;
const GUIDE_TEXT_MAX_CHARS = 1200;
const ELLIPSIS = "\u2026";

/** Mirrors GPT-Live's `session.start.input` message shape; reconciled with the vendor type later. */
export interface LiveInputItem {
  role: "developer" | "user" | "assistant";
  text: string;
}

/** The cap on the text inside a say/tell guide, after escaping. A guide may not exceed 500 tokens. */
export const LIVE_GUIDE_TEXT_MAX_CHARS = GUIDE_TEXT_MAX_CHARS;

function escapeGuideText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Single-lined, escaped so the text cannot close the `<say>` tag, capped without cutting an entity. */
function prepareGuideText(text: string): string {
  const escaped = escapeGuideText(text.replace(/\s+/g, " ").trim());
  const cut = truncateText(escaped, GUIDE_TEXT_MAX_CHARS);
  if (cut === escaped) {
    return escaped;
  }
  return `${cut.slice(0, -1).replace(/&[a-z]{0,3}$/, "")}${ELLIPSIS}`;
}

/**
 * A `guide` (`session.instructions.append`) that GPT-Live speaks verbatim, once the model and the
 * user are both quiet. Used for what must not be paraphrased: permission requests and decisions,
 * errors. `<`, `>` and `&` in `text` are escaped.
 */
export function buildSayGuide(text: string): string {
  return `Read the following exactly, without an introduction or explanation: <say>${prepareGuideText(text)}</say>`;
}

/** A `guide` asking the model to tell the user something in its own short words. Quotes become `'`. */
export function buildTellGuide(text: string): string {
  return `Tell the user now, in one or two short sentences: "${prepareGuideText(text).replace(/"/g, "'")}"`;
}

function singleLine(text: string, maxChars: number): string {
  return truncateText(text.replace(/\s+/g, " ").trim(), maxChars);
}

export function buildLiveInstructions(input: RealtimeInstructionsInput): string {
  const title = singleLine(input.agentTitle, TITLE_MAX_CHARS) || "untitled";
  const provider = singleLine(input.provider, PROVIDER_MAX_CHARS);
  const model = input.model ? `, model ${singleLine(input.model, MODEL_MAX_CHARS)}` : "";
  return [
    `You are the voice interface to the user's coding agent "${title}" (${provider}${model}), working in ${singleLine(input.cwd, CWD_MAX_CHARS)}. You talk with the user while the agent does the work. You are a thin front end: the agent does the engineering, you listen and speak.`,
    "",
    'Backchannel policy: Short acknowledgements such as "mm-hm" while the user is talking are fine. Do not take the floor until the user has finished.',
    "",
    "Interruption policy: When the user interrupts, stop talking right away and listen. Interrupting means stop talking, not cancel work: the agent keeps working unless the user clearly asks to stop it.",
    "",
    "Delegation policy:",
    "Backend tools: the user's coding agent, reached by delegating. Its results and progress reach you as results and notes.",
    "Delegate to the backend when: every request about the code or project, new instructions, corrections, the user's answers to questions you asked on the agent's behalf including approvals and denials, requests to run or change anything.",
    "Do not delegate when: greetings, small talk, clarifying questions, status questions answerable from the notes you received.",
    "Delegate to the backend before giving an answer that depends on backend work. Do not guess the result while waiting.",
    "Never state repository facts from memory.",
    "Never say that you approved, denied, ran or changed anything yourself. The system reports results and approvals.",
    "",
    "Speaking: Keep spoken replies brief, one or two sentences. Do not read code, paths or diffs aloud; summarize them.",
    "When you receive results or notes from the agent, relay them in your own words. Progress notes are silent context: answer status questions from them, and do not narrate progress unprompted.",
  ].join("\n");
}

function buildLiveContextText(input: AgentContextInput, maxChars: number): string {
  const header: string[] = [
    "Context for the coding agent you speak for. This is a snapshot; later changes arrive as notes and results.",
    `Title: ${singleLine(input.title, TITLE_MAX_CHARS) || "untitled"}`,
    `Directory: ${singleLine(input.cwd, CWD_MAX_CHARS)}`,
    `Provider: ${singleLine(input.provider, PROVIDER_MAX_CHARS)}`,
    `Model: ${input.model ? singleLine(input.model, MODEL_MAX_CHARS) : "default"}`,
    `Status: ${input.status.lifecycle}`,
  ];
  if (input.status.lastError) {
    header.push(`Last error: ${singleLine(input.status.lastError, ERROR_MAX_CHARS)}`);
  }
  if (input.pendingPermissions.length === 0) {
    header.push("Pending permissions: none");
  } else {
    header.push("Pending permissions:");
    for (const request of input.pendingPermissions.slice(0, PERMISSION_LIST_MAX)) {
      const line = `- ${singleLine(request.id, 100)}: ${summarizePermissionRequest(request)}`;
      header.push(truncateText(line, PERMISSION_LINE_MAX_CHARS));
    }
    const omitted = input.pendingPermissions.length - PERMISSION_LIST_MAX;
    if (omitted > 0) {
      header.push(`- (${omitted} more not shown)`);
    }
  }

  const activityLabel = "Recent activity (oldest first):";
  const headerText = header.join("\n");
  const digestBudget = maxChars - headerText.length - activityLabel.length - 2;
  const lines = buildTimelineDigestLines(input.recentItems, {
    maxItems: AGENT_CONTEXT_MAX_ITEMS,
    maxItemChars: AGENT_CONTEXT_ITEM_MAX_CHARS,
    maxChars: Math.max(0, digestBudget),
  });
  const activity =
    lines.length === 0 ? "Recent activity: none" : `${activityLabel}\n${lines.join("\n")}`;
  return truncateText(`${headerText}\n${activity}`, maxChars);
}

export interface LiveStartInputOptions {
  context: AgentContextInput;
  transcriptTail: readonly RealtimeTranscriptUtterance[];
  maxMessages?: number;
  maxChars?: number;
}

/**
 * The `input` history for a GPT-Live session: one developer message with the agent's state, then
 * the newest part of the spoken transcript that fits. Both limits count the whole result; older
 * transcript turns are dropped first and the newest is cut only when it is the only one left.
 */
export function buildLiveStartInput(options: LiveStartInputOptions): LiveInputItem[] {
  const maxMessages = options.maxMessages ?? LIVE_START_INPUT_MAX_MESSAGES;
  const maxChars = options.maxChars ?? LIVE_START_INPUT_MAX_CHARS;
  if (maxMessages < 1 || maxChars < 1) {
    return [];
  }
  const developerText = buildLiveContextText(
    options.context,
    Math.min(AGENT_CONTEXT_MAX_CHARS, maxChars),
  );
  const items: LiveInputItem[] = [{ role: "developer", text: developerText }];

  let remainingChars = maxChars - developerText.length;
  let remainingMessages = maxMessages - 1;
  const tail: LiveInputItem[] = [];
  const candidates = options.transcriptTail
    .map((utterance) => ({ role: utterance.role, text: utterance.text.trim() }))
    .filter((utterance) => utterance.text.length > 0);
  for (let index = candidates.length - 1; index >= 0 && remainingMessages > 0; index -= 1) {
    const { role, text } = candidates[index];
    if (text.length <= remainingChars) {
      tail.push({ role, text });
      remainingChars -= text.length;
      remainingMessages -= 1;
      continue;
    }
    if (tail.length === 0 && remainingChars > 0) {
      tail.push({ role, text: truncateText(text, remainingChars) });
    }
    break;
  }
  items.push(...tail.toReversed());
  return items;
}
