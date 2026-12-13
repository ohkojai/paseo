import type {
  AgentPermissionRequest,
  AgentTimelineItem,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "../../../agent/agent-sdk-types.js";
import { unwrapVoiceRequest } from "./voice-request.js";

export const DEFAULT_TIMELINE_ITEM_MAX_CHARS = 600;
const TOOL_SUMMARY_MAX_CHARS = 160;
const PERMISSION_SUMMARY_MAX_CHARS = 240;
const ELLIPSIS = "…";

/** Cuts to at most `maxChars` UTF-16 units, ending in an ellipsis and never splitting a surrogate pair. */
export function truncateText(text: string, maxChars: number): string {
  if (maxChars <= 0) {
    return "";
  }
  if (text.length <= maxChars) {
    return text;
  }
  if (maxChars === 1) {
    return ELLIPSIS;
  }
  let end = maxChars - 1;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}${ELLIPSIS}`;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function summarizeToolDetail(detail: ToolCallDetail): string {
  switch (detail.type) {
    case "shell":
      return detail.command;
    case "read":
    case "edit":
    case "write":
      return detail.filePath;
    case "search":
      return detail.query;
    case "fetch":
      return detail.url;
    case "sub_agent":
      return detail.description ?? detail.subAgentType ?? "";
    case "plain_text":
      return detail.label ?? "";
    case "worktree_setup":
      return detail.branchName;
    case "plan":
    case "unknown":
      return "";
  }
}

function summarizeToolCall(item: ToolCallTimelineItem): string {
  const summary = truncateText(
    collapseWhitespace(summarizeToolDetail(item.detail)),
    TOOL_SUMMARY_MAX_CHARS,
  );
  const status = item.status === "completed" ? "" : ` [${item.status}]`;
  return `tool: ${item.name}(${summary})${status}`;
}

export function summarizeTimelineItem(
  item: AgentTimelineItem,
  maxChars: number = DEFAULT_TIMELINE_ITEM_MAX_CHARS,
): string | null {
  switch (item.type) {
    case "user_message": {
      const { text, wasVoice } = unwrapVoiceRequest(item.text);
      const tag = wasVoice ? " (via voice)" : "";
      return `user${tag}: ${truncateText(text.trim(), maxChars)}`;
    }
    case "assistant_message":
      return `assistant: ${truncateText(item.text.trim(), maxChars)}`;
    case "tool_call":
      return truncateText(summarizeToolCall(item), maxChars);
    case "error":
      return `error: ${truncateText(item.message.trim(), maxChars)}`;
    case "notification":
      return `${item.level}: ${truncateText(item.message.trim(), maxChars)}`;
    case "todo":
      return `todo: ${item.items.length} item(s)`;
    case "reasoning":
    case "compaction":
    case "plugin":
    case "provider_switch":
      return null;
  }
}

export interface TimelineDigestOptions {
  maxItems: number;
  maxItemChars?: number;
  maxChars: number;
}

/**
 * One line per item, newest last. Keeps the newest `maxItems` summarizable items, then drops the
 * oldest lines until the joined text fits `maxChars`.
 */
export function buildTimelineDigestLines(
  items: readonly AgentTimelineItem[],
  options: TimelineDigestOptions,
): string[] {
  const maxItemChars = options.maxItemChars ?? DEFAULT_TIMELINE_ITEM_MAX_CHARS;
  const lines: string[] = [];
  for (const item of items) {
    const line = summarizeTimelineItem(item, maxItemChars);
    if (line !== null) {
      lines.push(line);
    }
  }
  const recent = options.maxItems > 0 ? lines.slice(-options.maxItems) : [];

  let total = 0;
  let firstKept = recent.length;
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const cost = recent[index].length + (total === 0 ? 0 : 1);
    if (total + cost > options.maxChars) {
      break;
    }
    total += cost;
    firstKept = index;
  }
  return recent.slice(firstKept);
}

export function summarizePermissionRequest(request: AgentPermissionRequest): string {
  const label = request.title?.trim() || request.name;
  const description = request.description ? collapseWhitespace(request.description) : "";
  const text = description
    ? `${label} (${request.kind}): ${description}`
    : `${label} (${request.kind})`;
  return truncateText(text, PERMISSION_SUMMARY_MAX_CHARS);
}

export function findRunningToolSummary(items: readonly AgentTimelineItem[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.type === "tool_call" && item.status === "running") {
      const summary = truncateText(
        collapseWhitespace(summarizeToolDetail(item.detail)),
        TOOL_SUMMARY_MAX_CHARS,
      );
      return `${item.name}(${summary})`;
    }
  }
  return null;
}
