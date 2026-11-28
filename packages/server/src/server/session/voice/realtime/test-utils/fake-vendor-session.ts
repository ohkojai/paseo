import {
  RealtimeVendorError,
  type RealtimeConversationItem,
  type RealtimeResponseOptions,
  type RealtimeVendorConnectConfig,
  type RealtimeVendorEvent,
  type RealtimeVendorEventListener,
  type RealtimeVendorSession,
} from "../vendor/realtime-vendor.js";

export type FakeVendorCall =
  | { kind: "audio"; pcm24k: Buffer }
  | { kind: "item"; item: RealtimeConversationItem }
  | { kind: "response"; options: RealtimeResponseOptions | undefined }
  | { kind: "cancel" }
  | { kind: "truncate"; itemId: string; audioEndMs: number }
  | { kind: "close" };

/** Scripted vendor session: records what the engine sends and lets the test emit vendor events. */
export class FakeRealtimeVendorSession implements RealtimeVendorSession {
  readonly calls: FakeVendorCall[] = [];
  connectConfig: RealtimeVendorConnectConfig | null = null;
  private readonly listeners = new Set<RealtimeVendorEventListener>();
  private open = false;
  private closedEmitted = false;

  constructor(
    private readonly connectError: Error | null = null,
    private readonly connectGate: Promise<void> | null = null,
  ) {}

  get isOpen(): boolean {
    return this.open;
  }

  get items(): RealtimeConversationItem[] {
    return this.calls.flatMap((call) => (call.kind === "item" ? [call.item] : []));
  }

  get messageTexts(): string[] {
    return this.items.flatMap((item) => (item.type === "message" ? [item.text] : []));
  }

  get responses(): Array<RealtimeResponseOptions | undefined> {
    return this.calls.flatMap((call) => (call.kind === "response" ? [call.options] : []));
  }

  get truncations(): Array<{ itemId: string; audioEndMs: number }> {
    return this.calls.flatMap((call) =>
      call.kind === "truncate" ? [{ itemId: call.itemId, audioEndMs: call.audioEndMs }] : [],
    );
  }

  get cancelCount(): number {
    return this.calls.filter((call) => call.kind === "cancel").length;
  }

  get audioSent(): Buffer[] {
    return this.calls.flatMap((call) => (call.kind === "audio" ? [call.pcm24k] : []));
  }

  get closeCount(): number {
    return this.calls.filter((call) => call.kind === "close").length;
  }

  async connect(config: RealtimeVendorConnectConfig): Promise<void> {
    this.connectConfig = config;
    await this.connectGate;
    if (this.connectError) {
      throw this.connectError;
    }
    this.open = true;
  }

  sendAudio(pcm24k: Buffer): void {
    if (this.open) {
      this.calls.push({ kind: "audio", pcm24k });
    }
  }

  createItem(item: RealtimeConversationItem): void {
    this.requireOpen();
    this.calls.push({ kind: "item", item });
  }

  createResponse(options?: RealtimeResponseOptions): void {
    this.requireOpen();
    this.calls.push({ kind: "response", options });
  }

  cancelResponse(): void {
    this.requireOpen();
    this.calls.push({ kind: "cancel" });
  }

  truncate(itemId: string, audioEndMs: number): void {
    this.requireOpen();
    this.calls.push({ kind: "truncate", itemId, audioEndMs });
  }

  close(): void {
    if (this.closedEmitted) {
      return;
    }
    this.calls.push({ kind: "close" });
    this.open = false;
    this.closedEmitted = true;
    this.emit({ type: "closed", code: 1000, reason: "", byClient: true });
  }

  onEvent(listener: RealtimeVendorEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: RealtimeVendorEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /** The vendor dropped the connection without the client asking. */
  drop(code = 1006): void {
    this.open = false;
    this.closedEmitted = true;
    this.emit({ type: "closed", code, reason: "", byClient: false });
  }

  private requireOpen(): void {
    if (!this.open) {
      throw new RealtimeVendorError("not_connected", "fake session is not open");
    }
  }
}
