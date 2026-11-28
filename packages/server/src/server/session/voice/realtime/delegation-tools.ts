import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentPermissionRequest, AgentTimelineItem } from "../../../agent/agent-sdk-types.js";
import type { ManagedAgent } from "../../../agent/agent-manager.js";
import type { RealtimeToolDefinition } from "./vendor/realtime-vendor.js";
import {
  buildTimelineDigestLines,
  findRunningToolSummary,
  summarizePermissionRequest,
  truncateText,
} from "./timeline-digest.js";
import { wrapVoiceRequest } from "./voice-request.js";

export const ASK_AGENT_MAX_REQUEST_CHARS = 8000;
export const RECENT_OUTPUT_MIN_ITEMS = 1;
export const RECENT_OUTPUT_MAX_ITEMS = 20;
const RECENT_OUTPUT_DEFAULT_ITEMS = 5;
const RECENT_OUTPUT_MAX_CHARS = 6000;
const STATUS_LOOKBACK_ITEMS = 20;
const ERROR_MESSAGE_MAX_CHARS = 200;
const REQUEST_ID_MAX_CHARS = 200;

export interface RealtimeAgentStatus {
  lifecycle: ManagedAgent["lifecycle"];
  lastError: string | null;
}

export interface SendVoiceRequestOptions {
  clientMessageId: string;
}

/**
 * The operations the realtime model may cause on its one bound agent. The engine wiring implements
 * this over the session's agent manager; this module never touches the manager directly.
 */
export interface RealtimeAgentHost {
  /** Resolves once the prompt is dispatched, not when the agent finishes. `text` is already wrapped. */
  sendVoiceRequest(agentId: string, text: string, options: SendVoiceRequestOptions): Promise<void>;
  getStatus(agentId: string): Promise<RealtimeAgentStatus>;
  /** Newest last. */
  getRecentTimelineItems(agentId: string, max: number): Promise<AgentTimelineItem[]>;
  getPendingPermissions(agentId: string): Promise<AgentPermissionRequest[]>;
  respondToPermission(agentId: string, requestId: string, allow: boolean): Promise<void>;
  interruptAgent(agentId: string): Promise<void>;
}

export interface RealtimeToolCall {
  callId: string;
  name: string;
  args: Readonly<Record<string, unknown>> | null;
}

export interface RealtimeDelegationTools {
  definitions: RealtimeToolDefinition[];
  /** Returns the `function_call_output` string. Never throws. */
  handle(call: RealtimeToolCall): Promise<string>;
}

export interface CreateDelegationToolsOptions {
  agentId: string;
  host: RealtimeAgentHost;
  createClientMessageId?: () => string;
}

const askAgentArgs = z.object({
  request: z
    .string({ error: "request must be a string" })
    .refine((value) => value.trim().length > 0, { error: "request must not be empty" })
    .refine((value) => value.length <= ASK_AGENT_MAX_REQUEST_CHARS, {
      error: `request must be at most ${ASK_AGENT_MAX_REQUEST_CHARS} characters`,
    }),
});

const getRecentOutputArgs = z.object({
  max_items: z
    .number({ error: "max_items must be an integer" })
    .int({ error: "max_items must be an integer" })
    .min(RECENT_OUTPUT_MIN_ITEMS, {
      error: `max_items must be between ${RECENT_OUTPUT_MIN_ITEMS} and ${RECENT_OUTPUT_MAX_ITEMS}`,
    })
    .max(RECENT_OUTPUT_MAX_ITEMS, {
      error: `max_items must be between ${RECENT_OUTPUT_MIN_ITEMS} and ${RECENT_OUTPUT_MAX_ITEMS}`,
    })
    .optional(),
});

const answerPermissionArgs = z.object({
  request_id: z
    .string({ error: "request_id must be a string" })
    .min(1, { error: "request_id must not be empty" })
    .max(REQUEST_ID_MAX_CHARS, { error: "request_id is too long" }),
  allow: z.boolean({ error: "allow must be true or false" }),
});

const EMPTY_OBJECT_SCHEMA = {
  type: "object",
  properties: {},
  additionalProperties: false,
} as const;

export const DELEGATION_TOOL_DEFINITIONS: readonly RealtimeToolDefinition[] = [
  {
    name: "ask_agent",
    description:
      "Send a request to the user's coding agent. Use this for anything about the code, project, files, or tasks. Returns immediately; the agent works in the background and you are told when it finishes.",
    parameters: {
      type: "object",
      properties: {
        request: {
          type: "string",
          description: "The full request for the coding agent, in plain text.",
        },
      },
      required: ["request"],
      additionalProperties: false,
    },
  },
  {
    name: "get_agent_status",
    description:
      "Check whether the coding agent is idle, running, or errored, what it is doing now, and any pending permission requests.",
    parameters: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "get_recent_output",
    description: "Read a short summary of the coding agent's most recent activity.",
    parameters: {
      type: "object",
      properties: {
        max_items: {
          type: "integer",
          minimum: RECENT_OUTPUT_MIN_ITEMS,
          maximum: RECENT_OUTPUT_MAX_ITEMS,
          description: `How many recent items to read (default ${RECENT_OUTPUT_DEFAULT_ITEMS}).`,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "answer_permission",
    description:
      "Allow or deny a pending permission request from the coding agent. Only call this after the user has clearly said yes or no.",
    parameters: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "The id of the pending permission request." },
        allow: { type: "boolean", description: "True to allow, false to deny." },
      },
      required: ["request_id", "allow"],
      additionalProperties: false,
    },
  },
  {
    name: "cancel_agent_run",
    description:
      "Stop the coding agent's current run. Only call this when the user explicitly asks to stop or cancel the agent's work.",
    parameters: EMPTY_OBJECT_SCHEMA,
  },
  {
    name: "wait_for_user",
    description:
      "Call this instead of speaking when the user has not addressed you, such as silence, background noise, or the user talking to someone else.",
    parameters: EMPTY_OBJECT_SCHEMA,
  },
];

function toJson(value: unknown): string {
  return JSON.stringify(value);
}

function errorOutput(error: string, message: string, extra?: Record<string, unknown>): string {
  return toJson({ error, message, ...extra });
}

function describeFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return truncateText(message, ERROR_MESSAGE_MAX_CHARS);
}

function invalidArguments(error: z.ZodError): string {
  const issue = error.issues[0];
  const field = issue?.path.length ? `${issue.path.join(".")}: ` : "";
  return errorOutput("invalid_arguments", `${field}${issue?.message ?? "invalid arguments"}`);
}

export function createDelegationTools(
  options: CreateDelegationToolsOptions,
): RealtimeDelegationTools {
  const { agentId, host } = options;
  const createClientMessageId = options.createClientMessageId ?? randomUUID;

  async function askAgent(args: RealtimeToolCall["args"]): Promise<string> {
    const parsed = askAgentArgs.safeParse(args);
    if (!parsed.success) {
      return invalidArguments(parsed.error);
    }
    await host.sendVoiceRequest(agentId, wrapVoiceRequest(parsed.data.request), {
      clientMessageId: createClientMessageId(),
    });
    return toJson({ status: "started" });
  }

  async function getAgentStatus(): Promise<string> {
    const [status, permissions, recentItems] = await Promise.all([
      host.getStatus(agentId),
      host.getPendingPermissions(agentId),
      host.getRecentTimelineItems(agentId, STATUS_LOOKBACK_ITEMS),
    ]);
    return toJson({
      status: status.lifecycle,
      current_tool: status.lifecycle === "running" ? findRunningToolSummary(recentItems) : null,
      last_error: status.lastError ? truncateText(status.lastError, ERROR_MESSAGE_MAX_CHARS) : null,
      pending_permissions: permissions.map((request) => ({
        request_id: request.id,
        summary: summarizePermissionRequest(request),
      })),
    });
  }

  async function getRecentOutput(args: RealtimeToolCall["args"]): Promise<string> {
    const parsed = getRecentOutputArgs.safeParse(args);
    if (!parsed.success) {
      return invalidArguments(parsed.error);
    }
    const maxItems = parsed.data.max_items ?? RECENT_OUTPUT_DEFAULT_ITEMS;
    const items = await host.getRecentTimelineItems(agentId, maxItems);
    const lines = buildTimelineDigestLines(items, {
      maxItems,
      maxChars: RECENT_OUTPUT_MAX_CHARS,
    });
    return toJson({ items: lines });
  }

  async function answerPermission(args: RealtimeToolCall["args"]): Promise<string> {
    const parsed = answerPermissionArgs.safeParse(args);
    if (!parsed.success) {
      return invalidArguments(parsed.error);
    }
    const { request_id: requestId, allow } = parsed.data;
    const pending = await host.getPendingPermissions(agentId);
    if (!pending.some((request) => request.id === requestId)) {
      return errorOutput(
        "unknown_permission_request",
        "No pending permission request with that id for this agent.",
        { pending_request_ids: pending.map((request) => request.id) },
      );
    }
    await host.respondToPermission(agentId, requestId, allow);
    return toJson({ status: allow ? "allowed" : "denied", request_id: requestId });
  }

  async function cancelAgentRun(): Promise<string> {
    await host.interruptAgent(agentId);
    return toJson({ status: "cancel_requested" });
  }

  async function dispatch(call: RealtimeToolCall): Promise<string> {
    switch (call.name) {
      case "ask_agent":
        return askAgent(call.args);
      case "get_agent_status":
        return getAgentStatus();
      case "get_recent_output":
        return getRecentOutput(call.args);
      case "answer_permission":
        return answerPermission(call.args);
      case "cancel_agent_run":
        return cancelAgentRun();
      case "wait_for_user":
        return toJson({ status: "ok" });
      default:
        return errorOutput(
          "unknown_tool",
          `Tool "${truncateText(call.name, 64)}" is not available.`,
        );
    }
  }

  return {
    definitions: [...DELEGATION_TOOL_DEFINITIONS],
    async handle(call) {
      try {
        return await dispatch(call);
      } catch (error) {
        return errorOutput("tool_failed", describeFailure(error));
      }
    },
  };
}
