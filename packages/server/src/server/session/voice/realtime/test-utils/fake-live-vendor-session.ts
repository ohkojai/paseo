import {
  LiveVendorError,
  type LiveCloseReason,
  type LiveVendorConnectConfig,
  type LiveVendorEvent,
  type LiveVendorEventListener,
  type LiveVendorSession,
} from "../vendor/live-vendor.js";

export type FakeLiveCall =
  | { kind: "audio"; pcm24k: Buffer }
  | { kind: "say"; text: string; delegationId: string | null }
  | { kind: "note"; text: string; delegationId: string | null }
  | { kind: "guide"; text: string }
  | { kind: "close" };

export interface FakeLiveVendorSessionOptions {
  connectError?: Error;
  /** Holds `connect()` until the promise settles. */
  connectGate?: Promise<void>;
  /** Epoch ms reported in the `started` event; null when the vendor reports none. */
  expiresAt?: number | null;
  /** Final usage reported by a graceful `close()`; null when the vendor never confirms it. */
  closeUsageSeconds?: number | null;
}

let sessionCounter = 0;

/** Scripted GPT-Live vendor session: records what the engine sends and emits events on demand. */
export class FakeLiveVendorSession implements LiveVendorSession {
  readonly calls: FakeLiveCall[] = [];
  connectConfig: LiveVendorConnectConfig | null = null;
  readonly sessionId: string;
  private readonly options: FakeLiveVendorSessionOptions;
  private readonly listeners = new Set<LiveVendorEventListener>();
  private open = false;
  private closedEmitted = false;

  constructor(options: FakeLiveVendorSessionOptions = {}) {
    this.options = options;
    sessionCounter += 1;
    this.sessionId = `live-${sessionCounter}`;
  }

  get isOpen(): boolean {
    return this.open;
  }

  get audioSent(): Buffer[] {
    return this.calls.flatMap((call) => (call.kind === "audio" ? [call.pcm24k] : []));
  }

  /** Audio that is not digital silence (the engine's keep-alive filler is all zeros). */
  get micAudioSent(): Buffer[] {
    return this.audioSent.filter((pcm) => pcm.some((byte) => byte !== 0));
  }

  get silenceFramesSent(): Buffer[] {
    return this.audioSent.filter((pcm) => pcm.every((byte) => byte === 0));
  }

  get says(): Array<{ text: string; delegationId: string | null }> {
    return this.calls.flatMap((call) =>
      call.kind === "say" ? [{ text: call.text, delegationId: call.delegationId }] : [],
    );
  }

  get notes(): Array<{ text: string; delegationId: string | null }> {
    return this.calls.flatMap((call) =>
      call.kind === "note" ? [{ text: call.text, delegationId: call.delegationId }] : [],
    );
  }

  get guides(): string[] {
    return this.calls.flatMap((call) => (call.kind === "guide" ? [call.text] : []));
  }

  /** Everything except audio, in order. */
  get commands(): FakeLiveCall[] {
    return this.calls.filter((call) => call.kind !== "audio");
  }

  get closeCount(): number {
    return this.calls.filter((call) => call.kind === "close").length;
  }

  async connect(config: LiveVendorConnectConfig): Promise<void> {
    this.connectConfig = config;
    await this.options.connectGate;
    if (this.options.connectError) {
      throw this.options.connectError;
    }
    this.open = true;
    this.emit({
      type: "started",
      sessionId: this.sessionId,
      expiresAt: this.options.expiresAt ?? null,
    });
  }

  sendAudio(pcm24k: Buffer): void {
    if (this.open) {
      this.calls.push({ kind: "audio", pcm24k });
    }
  }

  say(text: string, delegationId: string | null): void {
    this.requireOpen();
    this.calls.push({ kind: "say", text, delegationId });
  }

  note(text: string, delegationId: string | null): void {
    this.requireOpen();
    this.calls.push({ kind: "note", text, delegationId });
  }

  guide(text: string): void {
    this.requireOpen();
    this.calls.push({ kind: "guide", text });
  }

  async close(): Promise<number | null> {
    if (this.closedEmitted) {
      return null;
    }
    this.calls.push({ kind: "close" });
    this.open = false;
    this.closedEmitted = true;
    const usageSeconds =
      this.options.closeUsageSeconds === undefined ? 7 : this.options.closeUsageSeconds;
    this.emit({ type: "closed", reason: "close_requested", usageSeconds, byClient: true });
    return usageSeconds;
  }

  onEvent(listener: LiveVendorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: LiveVendorEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** The vendor ended the session, or the connection dropped without the client asking. */
  serverClose(
    reason: LiveCloseReason = "connection_lost",
    usageSeconds: number | null = null,
  ): void {
    this.open = false;
    this.closedEmitted = true;
    this.emit({ type: "closed", reason, usageSeconds, byClient: false });
  }

  private requireOpen(): void {
    if (!this.open) {
      throw new LiveVendorError("not_connected", "fake live session is not open");
    }
  }
}
