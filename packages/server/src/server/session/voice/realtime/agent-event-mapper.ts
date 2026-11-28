/**
 * Maps the bound agent's stream events to `RealtimeBridgeEvent`s. It only transforms: the caller
 * subscribes to the agent manager (`subscribe(cb, { agentId, replayState: false })`) and feeds each
 * event here, then pushes the result into the bridge.
 */
import type { AgentManagerEvent } from "../../../agent/agent-manager.js";
import type {
  AgentStreamEvent,
  AgentTimelineItem,
  ToolCallDetail,
  ToolCallTimelineItem,
} from "../../../agent/agent-sdk-types.js";
import {
  summarizePermissionRequest,
  summarizeToolDetail,
  truncateText,
} from "./timeline-digest.js";

export interface TurnSummaryInputs {
  /** Last assistant message of the turn, untruncated. Null when the turn produced none. */
  finalAssistantText: string | null;
  toolCallCount: number;
  failedToolCallCount: number;
  /** Distinct paths of completed edit/write tool calls. */
  changedFiles: readonly string[];
}

export type RealtimeBridgeEvent =
  | { type: "turn_finished"; eventId: string; summary: TurnSummaryInputs }
  | {
      type: "permission_requested";
      eventId: string;
      requestId: string;
      tool: string;
      summary: string;
    }
  | { type: "permission_resolved"; requestId: string }
  | { type: "run_error"; eventId: string; message: string }
  | { type: "progress"; eventId: string; line: string };

export const DEFAULT_MAPPER_PROGRESS_MIN_INTERVAL_MS = 2_000;

const PROGRESS_TOOL_SUMMARY_MAX_CHARS = 160;
const NOTABLE_START_DETAIL_TYPES: ReadonlySet<ToolCallDetail["type"]> = new Set([
  "shell",
  "edit",
  "write",
  "fetch",
  "sub_agent",
  "worktree_setup",
]);

type ToolCallStatus = ToolCallTimelineItem["status"];

/** Per-bridge turn accumulator. Create one per bound agent; it carries no agent id itself. */
export interface AgentEventMapperState {
  /** Count of turns that ended; names turns that carry no `turnId`. */
  turnOrdinal: number;
  assistantText: string;
  assistantMessageId: string | null;
  /** True while the next assistant chunk continues `assistantText`. */
  assistantOpen: boolean;
  toolCallStatuses: Map<string, ToolCallStatus>;
  changedFiles: Set<string>;
  lastProgressAt: number | null;
}

export function createAgentEventMapperState(): AgentEventMapperState {
  return {
    turnOrdinal: 0,
    assistantText: "",
    assistantMessageId: null,
    assistantOpen: false,
    toolCallStatuses: new Map(),
    changedFiles: new Set(),
    lastProgressAt: null,
  };
}

export interface AgentEventMapperContext {
  agentId: string;
  state: AgentEventMapperState;
  now: () => number;
  /** Minimum gap between emitted progress lines; the rest are dropped. */
  progressMinIntervalMs?: number;
}

function resetTurn(state: AgentEventMapperState): void {
  state.assistantText = "";
  state.assistantMessageId = null;
  state.assistantOpen = false;
  state.toolCallStatuses.clear();
  state.changedFiles.clear();
}

function endTurn(state: AgentEventMapperState): void {
  resetTurn(state);
  state.turnOrdinal += 1;
}

function turnKey(turnId: string | undefined, state: AgentEventMapperState): string {
  return turnId ?? `n${state.turnOrdinal}`;
}

function recordAssistantChunk(
  state: AgentEventMapperState,
  item: Extract<AgentTimelineItem, { type: "assistant_message" }>,
): void {
  const startsNewMessage =
    !state.assistantOpen ||
    (item.messageId !== undefined &&
      state.assistantMessageId !== null &&
      item.messageId !== state.assistantMessageId);
  state.assistantText = startsNewMessage ? item.text : state.assistantText + item.text;
  state.assistantMessageId = item.messageId ?? (startsNewMessage ? null : state.assistantMessageId);
  state.assistantOpen = true;
}

function progressLine(item: ToolCallTimelineItem): string {
  const summary = truncateText(
    summarizeToolDetail(item.detail).replace(/\s+/g, " ").trim(),
    PROGRESS_TOOL_SUMMARY_MAX_CHARS,
  );
  const label = `${item.name}(${summary})`;
  return item.status === "failed" ? `${label} failed` : `Running ${label}`;
}

function recordToolCall(
  item: ToolCallTimelineItem,
  turnId: string | undefined,
  ctx: AgentEventMapperContext,
): RealtimeBridgeEvent[] {
  const { state } = ctx;
  state.assistantOpen = false;
  const previous = state.toolCallStatuses.get(item.callId);
  state.toolCallStatuses.set(item.callId, item.status);
  if (
    item.status === "completed" &&
    (item.detail.type === "edit" || item.detail.type === "write")
  ) {
    state.changedFiles.add(item.detail.filePath);
  }

  const startedNotable =
    previous === undefined &&
    item.status === "running" &&
    NOTABLE_START_DETAIL_TYPES.has(item.detail.type);
  const newlyFailed = item.status === "failed" && previous !== "failed";
  if (!startedNotable && !newlyFailed) {
    return [];
  }

  const now = ctx.now();
  const minIntervalMs = ctx.progressMinIntervalMs ?? DEFAULT_MAPPER_PROGRESS_MIN_INTERVAL_MS;
  if (state.lastProgressAt !== null && now - state.lastProgressAt < minIntervalMs) {
    return [];
  }
  state.lastProgressAt = now;
  return [
    {
      type: "progress",
      eventId: `progress:${ctx.agentId}:${turnKey(turnId, state)}:${item.callId}:${item.status}`,
      line: progressLine(item),
    },
  ];
}

function mapTimelineEvent(
  event: Extract<AgentStreamEvent, { type: "timeline" }>,
  ctx: AgentEventMapperContext,
): RealtimeBridgeEvent[] {
  const { item } = event;
  switch (item.type) {
    case "assistant_message":
      recordAssistantChunk(ctx.state, item);
      return [];
    case "reasoning":
      return [];
    case "tool_call":
      return recordToolCall(item, event.turnId, ctx);
    default:
      ctx.state.assistantOpen = false;
      return [];
  }
}

function countFailedToolCalls(state: AgentEventMapperState): number {
  let failed = 0;
  for (const status of state.toolCallStatuses.values()) {
    if (status === "failed") {
      failed += 1;
    }
  }
  return failed;
}

function mapAgentEvent(
  event: AgentStreamEvent,
  ctx: AgentEventMapperContext,
): RealtimeBridgeEvent[] {
  const { state, agentId } = ctx;
  switch (event.type) {
    case "turn_started":
      resetTurn(state);
      return [];
    case "turn_completed": {
      const text = state.assistantText.trim();
      const mapped: RealtimeBridgeEvent = {
        type: "turn_finished",
        eventId: `turn_finished:${agentId}:${turnKey(event.turnId, state)}`,
        summary: {
          finalAssistantText: text.length > 0 ? state.assistantText : null,
          toolCallCount: state.toolCallStatuses.size,
          failedToolCallCount: countFailedToolCalls(state),
          changedFiles: [...state.changedFiles],
        },
      };
      endTurn(state);
      return [mapped];
    }
    case "turn_failed": {
      const mapped: RealtimeBridgeEvent = {
        type: "run_error",
        eventId: `run_error:${agentId}:${turnKey(event.turnId, state)}`,
        message: event.error,
      };
      endTurn(state);
      return [mapped];
    }
    case "turn_canceled":
      endTurn(state);
      return [];
    case "timeline":
      return mapTimelineEvent(event, ctx);
    case "permission_requested":
      return [
        {
          type: "permission_requested",
          eventId: `permission_requested:${agentId}:${event.request.id}`,
          requestId: event.request.id,
          tool: event.request.name,
          summary: summarizePermissionRequest(event.request),
        },
      ];
    case "permission_resolved":
      return [{ type: "permission_resolved", requestId: event.requestId }];
    default:
      return [];
  }
}

export function mapAgentStreamEventToBridgeEvents(
  event: AgentManagerEvent,
  ctx: AgentEventMapperContext,
): RealtimeBridgeEvent[] {
  if (event.type !== "agent_stream" || event.agentId !== ctx.agentId) {
    return [];
  }
  return mapAgentEvent(event.event, ctx);
}
