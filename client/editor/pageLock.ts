/*
 * One person at a time on a page across tabs (docs/design/m3-pages.md,
 * section 5.5, D-261202-6 and D-261202-27): the tab that edits a page
 * holds a Web Lock named for the account and the page, and only that tab
 * saves it. Another tab shows the page read only with **Edit here**, a
 * handoff the holder takes part in over a BroadcastChannel: it answers at
 * once, finishes its saves, then releases the lock, which the asking
 * tab's queued request then takes. A holder that does not answer within 2
 * seconds, as a frozen tab cannot, or that cannot finish its saves, keeps
 * the lock, and the asking tab offers **Discard and edit here**, which
 * takes the lock from it (`steal`). So does a holder that answered but has
 * not let go within 12 seconds.
 *
 * Until commit 4 keeps unsaved edits on the device, the holder's last
 * saves must reach the server before it lets go.
 */

/** How long the asking tab waits for the holder to answer. */
export const HANDOFF_ANSWER_MS = 2_000;

/**
 * How long the asking tab waits, once the holder answered, for it to let
 * go: the holder's own 10 seconds to finish its saves and a margin. A
 * holder frozen after it answered cannot keep its own bound, so the asking
 * tab keeps this one and offers **Discard and edit here** (M3C-ASTRA-03).
 */
export const HANDOFF_FINISH_MS = 12_000;

type Message = { kind: "handoff"; from: string } | { kind: "ack"; to: string } | { kind: "refused"; to: string } | { kind: "stolen"; by: string };

/** What **Edit here** came to: this tab edits now, or the holder could not finish, or it never answered. */
export type HandoffResult = "granted" | "refused" | "timeout";

/** Whether this browser has what the editor needs, or opens every page read only (D-261202-27). */
export function locksSupported(): boolean {
  return typeof navigator !== "undefined" && "locks" in navigator && navigator.locks !== undefined && typeof BroadcastChannel !== "undefined";
}

/**
 * This tab's own holds on their way out, by lock name: a page that closes
 * keeps its lock until its last save lands, and the same page opened again
 * in this tab meanwhile, as a quick Back does or React's development
 * remount, waits for it rather than meeting it as another tab's.
 */
const leavingHere = new Map<string, Promise<void>>();

/** The lock's name and its channel's, for an account and a page. */
export function pageLockName(accountId: string, pageId: string): string {
  return `hoard.page.${accountId}.${pageId}`;
}

export class PageLock {
  /** This tab, in the channel's messages. */
  readonly tab = crypto.randomUUID();
  private readonly name: string;
  private readonly channel: BroadcastChannel;
  private releaseHeld: (() => void) | null = null;
  private readonly handOff: () => Promise<boolean>;
  private readonly lost: (why: "moved" | "stolen") => void;
  private readonly answers = new Map<string, (message: Message) => void>();
  private closed = false;
  /** The lock manager's ID for this tab's hold, to tell later whether the hold is still this tab's. */
  private heldBy: string | null = null;
  /** Settles once this lock's last request has let the lock go. */
  private released: Promise<void> = Promise.resolve();
  /** Whether `tryTake()` waited for this tab's own earlier hold of the page, whose last save may be newer than the page as read. */
  followedHere = false;

  /**
   * `handOff` finishes the page's saves when another tab asks, resolving
   * whether they reached the server. `lost` tells the page the lock went:
   * moved by a handoff, or stolen by **Discard and edit here**.
   */
  constructor(name: string, handlers: { handOff: () => Promise<boolean>; lost: (why: "moved" | "stolen") => void }) {
    this.name = name;
    this.handOff = handlers.handOff;
    this.lost = handlers.lost;
    this.channel = new BroadcastChannel(name);
    this.channel.onmessage = (event: MessageEvent<Message>) => void this.receive(event.data);
  }

  /** Whether this tab holds the lock. */
  holding(): boolean {
    return this.releaseHeld !== null;
  }

  private async receive(message: Message): Promise<void> {
    if (this.closed) return;
    if (message.kind === "ack" || message.kind === "refused") {
      this.answers.get(message.to)?.(message);
      return;
    }
    if (message.kind === "stolen") {
      // The lock's own promise says so too. Whichever comes first ends the editing here.
      if (this.releaseHeld) this.gone("stolen");
      return;
    }
    if (!this.releaseHeld) return;
    // A tab that was frozen while another took its lock hears the request late, and must not answer it as the holder.
    if (!(await this.stillHeld())) return;
    this.channel.postMessage({ kind: "ack", to: message.from } satisfies Message);
    const finished = await this.handOff();
    if (!this.releaseHeld) return;
    if (!finished) {
      this.channel.postMessage({ kind: "refused", to: message.from } satisfies Message);
      return;
    }
    this.gone("moved");
  }

  /** Ends this tab's hold, once, saying why. */
  private gone(why: "moved" | "stolen"): void {
    const release = this.releaseHeld;
    if (!release) return;
    this.releaseHeld = null;
    release();
    this.lost(why);
  }

  /** Asks for the lock, resolving whether it was granted. A queued request waits until `signal` ends it. */
  private request(options: LockOptions): Promise<boolean> {
    return new Promise((resolve) => {
      const held = navigator.locks
        .request(this.name, options, (lock) => {
          if (!lock || this.closed) {
            resolve(false);
            return undefined;
          }
          return new Promise<void>((release) => {
            this.releaseHeld = release;
            void navigator.locks.query().then((state) => {
              this.heldBy = state.held?.find((held) => held.name === this.name)?.clientId ?? null;
            });
            resolve(true);
          });
        })
        .catch(() => {
          // A stolen lock's request rejects, and so does a queued one its signal ended.
          if (this.releaseHeld) {
            this.releaseHeld = null;
            this.lost("stolen");
          }
          resolve(false);
        });
      this.released = held.then(() => undefined);
    });
  }

  /** Whether the lock manager still says this tab holds the lock, which a steal ends before this tab hears of it. */
  private async stillHeld(): Promise<boolean> {
    if (!this.releaseHeld) return false;
    const state = await navigator.locks.query();
    const holder = state.held?.find((held) => held.name === this.name)?.clientId ?? null;
    return holder !== null && (this.heldBy === null || holder === this.heldBy);
  }

  /** Takes the lock when no tab holds it, as a page opening for editing does. */
  async tryTake(): Promise<boolean> {
    const before = leavingHere.get(this.name);
    if (before) {
      this.followedHere = true;
      await before;
    }
    return this.request({ ifAvailable: true });
  }

  /**
   * **Edit here**: asks the holder to hand the page over, and waits for
   * the lock while it finishes its saves. Granted when it lets go, or when
   * no tab held it after all.
   */
  async editHere(): Promise<HandoffResult> {
    const queued = new AbortController();
    const taken = this.request({ signal: queued.signal });
    const answered = new Promise<Message | "timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), HANDOFF_ANSWER_MS);
      this.answers.set(this.tab, (message) => {
        if (message.kind === "ack") clearTimeout(timer);
        resolve(message);
      });
    });
    this.channel.postMessage({ kind: "handoff", from: this.tab } satisfies Message);
    const first = await Promise.race([taken.then((ok): "granted" | "timeout" => (ok ? "granted" : "timeout")), answered]);
    if (first === "granted") return this.settle("granted", queued);
    if (first === "timeout") return this.settle("timeout", queued);
    if (first.kind === "refused") return this.settle("refused", queued);
    // The holder answered and is finishing its saves: the lock comes once it lets go, or it refuses, or its time runs out.
    let late: ReturnType<typeof setTimeout> | undefined;
    const refused = new Promise<"refused">((resolve) => {
      late = setTimeout(() => resolve("refused"), HANDOFF_FINISH_MS);
      this.answers.set(this.tab, (message) => message.kind === "refused" && resolve("refused"));
    });
    const outcome = await Promise.race([taken.then((ok): HandoffResult => (ok ? "granted" : "refused")), refused]);
    clearTimeout(late);
    return this.settle(outcome, queued);
  }

  private settle(result: HandoffResult, queued: AbortController): HandoffResult {
    this.answers.delete(this.tab);
    if (result !== "granted") queued.abort();
    return result;
  }

  /** **Discard and edit here**: takes the lock from the tab that holds it, whose newest changes are lost. */
  async steal(): Promise<boolean> {
    const taken = await this.request({ steal: true });
    if (taken) this.channel.postMessage({ kind: "stolen", by: this.tab } satisfies Message);
    return taken;
  }

  /** Lets the lock go, if held, and stops listening. Settles once the lock manager has it back. */
  close(): Promise<void> {
    this.closed = true;
    const release = this.releaseHeld;
    this.releaseHeld = null;
    release?.();
    this.answers.clear();
    this.channel.close();
    return this.released;
  }

  /** Closes once `done` settles, as a page that closes does after its last save, and until then this tab's next hold of the page waits. */
  closeAfter(done: Promise<unknown>): void {
    const released = done.then(
      () => this.close(),
      () => this.close(),
    );
    leavingHere.set(this.name, released);
    void released.then(() => {
      if (leavingHere.get(this.name) === released) leavingHere.delete(this.name);
    });
  }
}
