// Keeping an open file current: when to read it again, and whether what was
// read is newer than what is shown. Pure: the reader gives it the reading and
// says when to check (its timer, and the window coming back into view).

/** What a read of a file says about it: enough to tell it from what is shown. */
export interface Read {
  type: string;
  sha?: string;
}

/**
 * Whether `next` is the file as it is now and differs from what is shown,
 * `shownSha`. A diff is a change a thread made, not the file: it is never
 * replaced. Text cow holds has no sha and no file behind it.
 */
export function isNewer(shownSha: string | null, next: Read): boolean {
  if (shownSha === null || shownSha === "" || next.type === "diff" || typeof next.sha !== "string") return false;
  return next.sha !== shownSha;
}

/**
 * Reads a file again when asked, one read at a time. A check asked for while
 * a read is running is not lost: the file is read again once it ends, since
 * the running read may have started before the file changed. After `stop`
 * nothing that comes back is used.
 */
export class Freshness<T extends Read> {
  private running = false;
  private again = false;
  private stopped = false;

  private readonly shownSha: string;
  private readonly read: () => Promise<T>;
  private readonly onNewer: (next: T) => void;

  constructor(shownSha: string, read: () => Promise<T>, onNewer: (next: T) => void) {
    this.shownSha = shownSha;
    this.read = read;
    this.onNewer = onNewer;
  }

  check(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    this.again = false;
    this.read().then(
      (next) => {
        this.running = false;
        if (this.stopped) return;
        if (isNewer(this.shownSha, next)) {
          // What is shown is replaced: this watch is done, and the reader starts one for the new text.
          this.stopped = true;
          this.onNewer(next);
          return;
        }
        if (this.again) this.check();
      },
      // A file that cannot be read for a moment keeps what is showing.
      () => {
        this.running = false;
        if (!this.stopped && this.again) this.check();
      },
    );
  }

  stop(): void {
    this.stopped = true;
  }
}

/** A time of day as the reader's heading gives it: 09:05:07, on a 24-hour clock. */
export function clockTime(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}
