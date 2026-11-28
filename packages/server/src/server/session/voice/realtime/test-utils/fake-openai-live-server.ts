import type { IncomingHttpHeaders } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

export interface FakeLiveClientEvent {
  type: string;
  event_id?: string;
  [key: string]: unknown;
}

export interface FakeLiveUpgradeRequest {
  url: string;
  headers: IncomingHttpHeaders;
}

export interface FakeLiveServerOptions {
  /** Reply `session.started` to the first `session.start`. Default true. */
  autoStart?: boolean;
  /** Reply `session.*.appended` to every append. Default true. */
  autoAcknowledgeAppends?: boolean;
  /** Reply `session.closed` to `session.close`. Default true. */
  autoClose?: boolean;
  sessionId?: string;
  expiresAt?: number;
  closeUsageSeconds?: number;
  /** Reject the WebSocket upgrade with this HTTP response. */
  rejectUpgrade?: { status: number; message?: string; headers?: Record<string, string> };
}

export interface FakeLiveServer {
  /** Base URL to pass as the client's `baseUrl` (no query string). */
  baseUrl: string;
  upgradeRequests: FakeLiveUpgradeRequest[];
  received: FakeLiveClientEvent[];
  /** Resolves with the first not-yet-consumed client event of this type. */
  nextClientEvent(type: string): Promise<FakeLiveClientEvent>;
  sendEvent(event: Record<string, unknown>): void;
  /** Sends a server error answering the given client event id (or none). */
  sendError(params: {
    type: string;
    code: string;
    message: string;
    clientEventId?: string | null;
  }): void;
  sendOutputAudio(pcm: Buffer): void;
  sendInputTranscript(delta: string, startMs: number, endMs: number): void;
  sendOutputTranscript(delta: string, startMs: number, endMs: number): void;
  sendDelegationCreated(id: string, offsetMs: number): void;
  sendClosed(reason: string, usageSeconds: number): void;
  closeClient(code: number, reason?: string): void;
  /** Drops the connection without a close handshake. */
  terminateClient(): void;
  isClientConnected(): boolean;
  close(): Promise<void>;
}

interface Waiter {
  type: string;
  resolve: (event: FakeLiveClientEvent) => void;
}

const APPENDED_EVENT: Readonly<Record<string, string>> = {
  "session.commentary.append": "session.commentary.appended",
  "session.thinking.append": "session.thinking.appended",
  "session.instructions.append": "session.instructions.appended",
};

function parseClientEvent(raw: string): FakeLiveClientEvent {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) {
    throw new Error(`Fake live server received a non-event frame: ${raw}`);
  }
  return parsed as FakeLiveClientEvent;
}

export async function startFakeOpenAILiveServer(
  options: FakeLiveServerOptions = {},
): Promise<FakeLiveServer> {
  const autoStart = options.autoStart ?? true;
  const autoAcknowledgeAppends = options.autoAcknowledgeAppends ?? true;
  const autoClose = options.autoClose ?? true;
  const upgradeRequests: FakeLiveUpgradeRequest[] = [];
  const received: FakeLiveClientEvent[] = [];
  const unconsumed: FakeLiveClientEvent[] = [];
  const waiters: Waiter[] = [];
  let client: WebSocket | null = null;
  let serverEventCounter = 0;
  let timelineMs = 0;

  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    verifyClient: (info, done) => {
      upgradeRequests.push({ url: info.req.url ?? "", headers: info.req.headers });
      if (options.rejectUpgrade) {
        const { status, message, headers } = options.rejectUpgrade;
        done(false, status, message, headers);
        return;
      }
      done(true);
    },
  });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  if (typeof address === "string") {
    throw new Error("Fake live server bound to a pipe");
  }

  function send(event: Record<string, unknown>): void {
    if (!client) {
      throw new Error("Fake live server has no connected client");
    }
    serverEventCounter += 1;
    client.send(JSON.stringify({ event_id: `srv_${serverEventCounter}`, ...event }));
  }

  function handleClientEvent(event: FakeLiveClientEvent): void {
    if (autoStart && event.type === "session.start") {
      send({
        type: "session.started",
        client_event_id: event.event_id,
        session: {
          id: options.sessionId ?? "live_fake_1",
          expires_at: options.expiresAt ?? 1788307200,
          status: "active",
        },
      });
    }
    const appended = APPENDED_EVENT[event.type];
    if (autoAcknowledgeAppends && appended) {
      timelineMs += 100;
      send({
        type: appended,
        client_event_id: event.event_id,
        start_ms: timelineMs,
        end_ms: timelineMs + 200,
      });
    }
    if (autoClose && event.type === "session.close") {
      send({
        type: "session.closed",
        client_event_id: event.event_id,
        reason: "close_requested",
        usage: { seconds: options.closeUsageSeconds ?? 7 },
      });
    }
  }

  wss.on("connection", (socket) => {
    client = socket;
    socket.on("close", () => {
      if (client === socket) client = null;
    });
    socket.on("message", (data) => {
      const event = parseClientEvent(data.toString());
      received.push(event);
      handleClientEvent(event);
      const waiterIndex = waiters.findIndex((waiter) => waiter.type === event.type);
      if (waiterIndex >= 0) {
        const [waiter] = waiters.splice(waiterIndex, 1);
        waiter.resolve(event);
        return;
      }
      unconsumed.push(event);
    });
  });

  return {
    baseUrl: `ws://127.0.0.1:${address.port}/v1/live/sessions`,
    upgradeRequests,
    received,
    nextClientEvent(type) {
      const index = unconsumed.findIndex((event) => event.type === type);
      if (index >= 0) {
        const [event] = unconsumed.splice(index, 1);
        return Promise.resolve(event);
      }
      return new Promise((resolve) => waiters.push({ type, resolve }));
    },
    sendEvent: send,
    sendError({ type, code, message, clientEventId }) {
      send({
        type: "error",
        error: {
          type,
          code,
          message,
          param: null,
          client_event_id: clientEventId ?? null,
        },
      });
    },
    sendOutputAudio(pcm) {
      send({ type: "session.output_audio.delta", delta: pcm.toString("base64") });
    },
    sendInputTranscript(delta, startMs, endMs) {
      send({ type: "session.input_transcript.delta", delta, start_ms: startMs, end_ms: endMs });
    },
    sendOutputTranscript(delta, startMs, endMs) {
      send({ type: "session.output_transcript.delta", delta, start_ms: startMs, end_ms: endMs });
    },
    sendDelegationCreated(id, offsetMs) {
      send({
        type: "session.delegation.created",
        offset_ms: offsetMs,
        delegation: { id, type: "delegation", target: "client" },
      });
    },
    sendClosed(reason, usageSeconds) {
      send({ type: "session.closed", reason, usage: { seconds: usageSeconds } });
    },
    closeClient(code, reason) {
      client?.close(code, reason);
    },
    terminateClient() {
      client?.terminate();
    },
    isClientConnected() {
      return client !== null;
    },
    async close() {
      for (const socket of wss.clients) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}
