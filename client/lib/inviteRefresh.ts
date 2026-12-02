/**
 * When Members asks the server for its invite list again
 * (docs/design/m2-campaigns.md, section 5.4). An invite sent by email is
 * made when its email's turn comes in the server's mail queue, which can
 * be minutes after the server answered the send while a slow relay works
 * through the mail ahead of it. So after a send the page asks at once,
 * every 3 seconds for the first 30 seconds, then every 10 seconds, until
 * 2 minutes after the latest send, whatever the lists hold. A newer send
 * starts it again at 3 seconds. Nothing here counts invites: two sends'
 * invites can be made minutes apart, another DM's sends add to the same
 * list, and an email that is skipped or dropped makes none, so no count
 * of them says when the last one is made. Requests are numbered, and only
 * the newest one's answer counts, so an older list that answers late
 * never hides a newer one.
 */

/** How often the list is asked for in the first 30 seconds after a send. */
export const SENT_POLL_MS = 3_000;
/** How long after a send the list is asked for every 3 seconds. */
export const SENT_FAST_MS = 30_000;
/** How often the list is asked for after the first 30 seconds. */
export const SENT_SLOW_POLL_MS = 10_000;
/** How long after the latest send the page asks. */
export const SENT_WAIT_MS = 2 * 60_000;

export type Clock = {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const realClock: Clock = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class InviteRefresh {
  readonly #load: () => void;
  readonly #clock: Clock;
  #asked = 0;
  /** Whether the page is on show, so a send may ask. */
  #live = false;
  /** How long after the latest send its newest ask was planned. */
  #at = 0;
  #timer: unknown = null;

  /** `load` asks for the list once, calling `ask()` for its number and taking the answer only while `isLatest()` says it is the newest. */
  constructor(load: () => void, clock: Clock = realClock) {
    this.#load = load;
    this.#clock = clock;
  }

  /** A number for one list request. */
  ask(): number {
    return ++this.#asked;
  }

  /** Whether the answer to request `n` is still the newest asked for, so the page takes it. */
  isLatest(n: number): boolean {
    return n === this.#asked;
  }

  /** The page is on show, so a send asks from now on. */
  start(): void {
    this.#live = true;
  }

  /** The page is gone: the asking ends, and a send whose answer comes after this asks nothing until `start()`. */
  stop(): void {
    this.#live = false;
    this.#cancel();
  }

  /** A send the server took: the list is asked for at once, then every 3 seconds, then every 10, until 2 minutes after this send. */
  sent(): void {
    if (!this.#live) return;
    this.#cancel();
    this.#at = 0;
    this.#load();
    this.#schedule();
  }

  /**
   * Plans the next ask, unless it would come after the 2 minutes. The time
   * since the send is counted in planned waits rather than read from a
   * clock, so a timer that fires late never adds or drops an ask.
   */
  #schedule(): void {
    const wait = this.#at < SENT_FAST_MS ? SENT_POLL_MS : SENT_SLOW_POLL_MS;
    if (this.#at + wait > SENT_WAIT_MS) return;
    this.#at += wait;
    this.#timer = this.#clock.setTimeout(() => {
      this.#timer = null;
      this.#load();
      this.#schedule();
    }, wait);
  }

  #cancel(): void {
    if (this.#timer !== null) this.#clock.clearTimeout(this.#timer);
    this.#timer = null;
  }
}

/** Calls `load` each time the tab is shown again, as a DM coming back to Members expects the list to be current. Returns the way to stop. */
export function onShown(doc: Pick<Document, "addEventListener" | "removeEventListener" | "visibilityState">, load: () => void): () => void {
  const listener = () => {
    if (doc.visibilityState === "visible") load();
  };
  doc.addEventListener("visibilitychange", listener);
  return () => doc.removeEventListener("visibilitychange", listener);
}
