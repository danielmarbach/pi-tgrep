/** A live scan walks .git and the index directory, which an indexed search never returns. */
export const LIVE_SCAN_ARGS = ["--no-index", "-g", "!.git", "-g", "!.tgrep"];

/** Tracks tool calls that may change files, so searches can skip an index that hasn't caught up yet. */
export class WriteTracker {
  /** How long after a write the server's file watcher may still be serving old contents. */
  static readonly SETTLE_MS = 3_000;

  private readonly inFlight = new Set<string>();
  private lastWriteEnd = Number.NEGATIVE_INFINITY;

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  begin(id: string): void {
    this.inFlight.add(id);
  }

  end(id: string): void {
    if (this.inFlight.delete(id)) this.lastWriteEnd = this.now();
  }

  recent(): boolean {
    return this.inFlight.size > 0 || this.now() - this.lastWriteEnd < WriteTracker.SETTLE_MS;
  }

  clear(): void {
    this.inFlight.clear();
    this.lastWriteEnd = Number.NEGATIVE_INFINITY;
  }
}
