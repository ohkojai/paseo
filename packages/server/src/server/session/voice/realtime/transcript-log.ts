export const TRANSCRIPT_LOG_MAX_UTTERANCES = 200;
export const TRANSCRIPT_LOG_MAX_CHARS = 100_000;

export interface RealtimeUtterance {
  role: "user" | "assistant";
  text: string;
  /** Epoch ms. For a user utterance, when the user stopped speaking. */
  at: number;
}

interface LogEntry {
  role: "user" | "assistant";
  /** Null while a user utterance is reserved but its transcript has not arrived. */
  text: string | null;
  at: number;
  itemId: string | null;
}

/**
 * In-memory record of what was said, bounded by count and characters. The vendor delivers a user
 * transcript after the assistant has started answering, so the user's slot is reserved when they
 * stop speaking and filled in later, which keeps the order chronological.
 */
export class TranscriptLog {
  private entries: LogEntry[] = [];
  private totalChars = 0;

  /** Completed utterances, oldest first. */
  get utterances(): RealtimeUtterance[] {
    const completed: RealtimeUtterance[] = [];
    for (const entry of this.entries) {
      if (entry.text !== null) {
        completed.push({ role: entry.role, text: entry.text, at: entry.at });
      }
    }
    return completed;
  }

  reserveUser(itemId: string, at: number): void {
    this.entries.push({ role: "user", text: null, at, itemId });
  }

  completeUser(itemId: string, text: string, at: number): void {
    const trimmed = text.trim();
    const reserved = this.entries.find((entry) => entry.role === "user" && entry.itemId === itemId);
    if (reserved) {
      if (trimmed.length === 0) {
        this.entries = this.entries.filter((entry) => entry !== reserved);
        return;
      }
      reserved.text = trimmed;
      this.totalChars += trimmed.length;
      this.trim();
      return;
    }
    if (trimmed.length > 0) {
      this.append({ role: "user", text: trimmed, at, itemId });
    }
  }

  addAssistant(itemId: string, text: string, at: number): void {
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      this.append({ role: "assistant", text: trimmed, at, itemId });
    }
  }

  private append(entry: LogEntry): void {
    this.entries.push(entry);
    this.totalChars += entry.text?.length ?? 0;
    this.trim();
  }

  private trim(): void {
    while (
      this.entries.length > TRANSCRIPT_LOG_MAX_UTTERANCES ||
      (this.totalChars > TRANSCRIPT_LOG_MAX_CHARS && this.entries.length > 1)
    ) {
      const [oldest] = this.entries.splice(0, 1);
      this.totalChars -= oldest.text?.length ?? 0;
    }
  }
}
