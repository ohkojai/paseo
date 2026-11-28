import type { IncomingHttpHeaders } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

export interface FakeRealtimeClientEvent {
  type: string;
  event_id?: string;
  [key: string]: unknown;
}

export interface FakeRealtimeUpgradeRequest {
  url: string;
  headers: IncomingHttpHeaders;
}

export interface FakeRealtimeServerOptions {
  /** Reply `session.updated` to every `session.update`. Default true. */
  acknowledgeSessionUpdate?: boolean;
  /** Reject the WebSocket upgrade with this HTTP response. */
  rejectUpgrade?: { status: number; message?: string; headers?: Record<string, string> };
}

export interface FakeRealtimeServer {
  /** Base URL to pass as the client's `baseUrl` (no query string). */
  baseUrl: string;
  upgradeRequests: FakeRealtimeUpgradeRequest[];
  received: FakeRealtimeClientEvent[];
  /** Resolves with the first not-yet-consumed client event of this type. */
  nextClientEvent(type: string): Promise<FakeRealtimeClientEvent>;
  sendEvent(event: Record<string, unknown>): void;
  closeClient(code: number, reason?: string): void;
  isClientConnected(): boolean;
  close(): Promise<void>;
}

interface Waiter {
  type: string;
  resolve: (event: FakeRealtimeClientEvent) => void;
}

function parseClientEvent(raw: string): FakeRealtimeClientEvent {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("type" in parsed)) {
    throw new Error(`Fake realtime server received a non-event frame: ${raw}`);
  }
  return parsed as FakeRealtimeClientEvent;
}

export async function startFakeOpenAIRealtimeServer(
  options: FakeRealtimeServerOptions = {},
): Promise<FakeRealtimeServer> {
  const acknowledgeSessionUpdate = options.acknowledgeSessionUpdate ?? true;
  const upgradeRequests: FakeRealtimeUpgradeRequest[] = [];
  const received: FakeRealtimeClientEvent[] = [];
  const unconsumed: FakeRealtimeClientEvent[] = [];
  const waiters: Waiter[] = [];
  let client: WebSocket | null = null;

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
    throw new Error("Fake realtime server bound to a pipe");
  }

  wss.on("connection", (socket) => {
    client = socket;
    socket.on("close", () => {
      if (client === socket) client = null;
    });
    socket.on("message", (data) => {
      const event = parseClientEvent(data.toString());
      received.push(event);
      if (acknowledgeSessionUpdate && event.type === "session.update") {
        socket.send(JSON.stringify({ type: "session.updated", event_id: "srv_1", session: {} }));
      }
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
    baseUrl: `ws://127.0.0.1:${address.port}/v1/realtime`,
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
    sendEvent(event) {
      if (!client) {
        throw new Error("Fake realtime server has no connected client");
      }
      client.send(JSON.stringify(event));
    },
    closeClient(code, reason) {
      client?.close(code, reason);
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
