import { Hold } from "../lib/hold.ts";

/*
 * One person at a time on a page across tabs (docs/design/m3-pages.md,
 * section 5.5, D-261202-6 and D-261202-27): the tab that edits a page
 * holds a Web Lock named for the account and the page, and only that tab
 * saves it. Another tab shows the page read only with **Edit here**, a
 * handoff the holder takes part in over a BroadcastChannel: it answers at
 * once, writes its newest edits and its pending save into the page's copy
 * on the device, then releases the lock, which the asking tab's queued
 * request then takes, and that tab sends the copy (section 5.6). A holder
 * that does not answer within 2 seconds, as a frozen tab cannot, or whose
 * device refuses the write, keeps the lock, and the asking tab offers
 * **Discard and edit here**, which takes the lock from it (`steal`). So
 * does a holder that answered but has not let go within 12 seconds. A
 * holder that keeps no copy, as with no storage, finishes its saves
 * before it lets go instead.
 *
 * Each time this tab gets the lock is an acquisition of its own, a `Hold`
 * that ends for good when that acquisition does, so a flow fenced on one
 * never acts under the next (M3D-ASTRA-23, M3D-SEC-13).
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

/** **Edit here**'s outcome, with the acquisition it got when granted. */
export type Handoff = { result: "granted"; hold: Hold } | { result: "refused" | "timeout" };

/** Whether this browser has what the editor needs, or opens every page read only (D-261202-27). */
export function locksSupported(): boolean {
  return typeof navigator !== "undefined" && "locks" in navigator && navigator.locks !== undefined && typeof BroadcastChannel !== "undefined";
}

/**
 * This tab's own holds on their way out, by lock name: a page that closes
 * keeps its lock until its last save lands, and the same page opened again
 * in this tab meanwhile, as a quick Back does or React's development
 * remount, waits for it rather than meeting it as another tab's. Every
 * request of this tab's counts until it settles and the lock is back, as
 * two sends, or a send that finds the lock held by a closing editor, may
 * be out at once, and the one that settles first must not clear the other's
 * (M3D-ASTRA-27, M3D-R5-OPUS-1).
 */
const leavingHere = new Map<string, Set<Promise<void>>>();

/** Counts `until` as one of this tab's holds of lock `name`, or a request for one, until it settles. */
function markHere(name: string, until: Promise<unknown>): void {
  const done = until.then(
    () => undefined,
    () => undefined,
  );
  const marks = leavingHere.get(name) ?? new Set<Promise<void>>();
  leavingHere.set(name, marks);
  marks.add(done);
  void done.then(() => {
    marks.delete(done);
    if (marks.size === 0 && leavingHere.get(name) === marks) leavingHere.delete(name);
  });
}

/** Waits for this tab's holds of lock `name` out now, answering whether there was one. */
async function leftHere(name: string): Promise<boolean> {
  const marks = leavingHere.get(name);
  if (marks === undefined) return false;
  await Promise.all(marks);
  return true;
}

/**
 * Marks a hold of the page's lock by this tab other than an editor's, as
 * the copy sender's (client/lib/sendCopies.ts) and **Discard my changes**'
 * (`discardCopy()`), so an editor opening the page here meanwhile waits for
 * it, then reads the page again, rather than meeting it as another tab's.
 */
export function holdHere(name: string, until: Promise<unknown>): void {
  markHere(name, until);
}

/**
 * Answers **Edit here** for a hold of this tab's that is not an editor's,
 * as the copy sender's: the asking tab hears at once that its request
 * arrived, and `asked` tells the holder, which lets the page go once the
 * request it has out is answered, so the asking tab takes the page with
 * no discard step (M3D-OPUS-9). Answers how to stop listening.
 */
export function answerHandoffs(name: string, asked: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  const channel = new BroadcastChannel(name);
  channel.onmessage = (event: MessageEvent) => {
    const message = event.data as Message | null;
    if (message?.kind !== "handoff") return;
    channel.postMessage({ kind: "ack", to: message.from } satisfies Message);
    asked();
  };
  return () => channel.close();
}

/**
 * Holds the page's lock while `run` runs, when no tab holds it, as the copy
 * sender does (client/lib/sendCopies.ts). An editor that opens the page in
 * this tab meanwhile waits for it, and one in another tab that asks with
 * **Edit here** is answered at once: `held` turns false, and the run lets
 * the page go once the request it has out is answered (M3D-OPUS-9). A
 * steal, **Discard and edit here**, turns it false too, and this waits for
 * the run to stop before it answers. Without Web Locks no page is edited,
 * so no copy is sent either.
 */
export function withPageLock<T>(owner: string, page: string, run: (held: () => boolean) => Promise<T>): Promise<T | null> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) return Promise.resolve(null);
  const name = pageLockName(owner, page);
  const hold: { running: Promise<T> | null; lost: boolean } = { running: null, lost: false };
  const request = locks.request(name, { ifAvailable: true }, (lock) => {
    if (lock === null) return null;
    let asked = false;
    const stop = answerHandoffs(name, () => {
      asked = true;
    });
    const running = run(() => !hold.lost && !asked).finally(stop);
    hold.running = running;
    return running;
  });
  // Marked from the moment it asks until the lock manager has the lock back, which comes after the run settles, not
  // only while the run runs: an editor of this tab that opens the page meanwhile waits for it, then finds the lock
  // free, and never meets this tab's own send as another tab's (M3D-OWNER-2).
  holdHere(name, request);
  // A stolen lock's request rejects at once while its run goes on, so the run is told and waited for.
  return request.catch(async (err: unknown) => {
    hold.lost = true;
    if (hold.running === null) throw err;
    await hold.running.catch(() => undefined);
    return null;
  });
}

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
  /** The acquisition this tab holds now, ended for good as it ends. */
  private current: Hold | null = null;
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

  /** The acquisition this tab holds now, or null. */
  acquisition(): Hold | null {
    return this.current;
  }

  /** Ends the acquisition held now, if any, for good. */
  private ended(): void {
    this.current?.end();
    this.current = null;
  }

  /**
   * Lets the lock go when `hold` is still the acquisition held, without
   * telling the page it went, as a take-up whose sign-in moved while it
   * waited does: the page shows read only, and **Edit here** asks again.
   */
  letGo(hold: Hold): void {
    if (this.current !== hold) return;
    const release = this.releaseHeld;
    this.releaseHeld = null;
    this.ended();
    release?.();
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
    // The acquisition that heard the request answers it, and lets go of it alone: one that ended while this waited, as
    // to a steal, leaves a later acquisition of this tab's to its own flows (M3D-ASTRA-23).
    const hold = this.current;
    if (hold === null) return;
    // A tab that was frozen while another took its lock hears the request late, and must not answer it as the holder.
    if (!(await this.stillHeld()) || this.current !== hold) return;
    this.channel.postMessage({ kind: "ack", to: message.from } satisfies Message);
    const finished = await this.handOff();
    if (this.current !== hold) return;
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
    this.ended();
    release();
    this.lost(why);
  }

  /** Asks for the lock, resolving the acquisition it got, or null. A queued request waits until `signal` ends it. */
  private request(options: LockOptions): Promise<Hold | null> {
    // A lock closed while its editor waited for this tab's own hold asks for nothing once the wait ends. Granted, it
    // would let the page go at once, but no mark covers that moment, so the next editor of this tab, asking beside it,
    // would meet the page held and say another tab edits it (E2E-FLAKE-1).
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => {
      const held = navigator.locks
        .request(this.name, options, (lock) => {
          if (!lock || this.closed) {
            resolve(null);
            return undefined;
          }
          return new Promise<void>((release) => {
            this.ended();
            const hold = new Hold();
            this.current = hold;
            this.releaseHeld = release;
            void navigator.locks.query().then((state) => {
              this.heldBy = state.held?.find((held) => held.name === this.name)?.clientId ?? null;
            });
            resolve(hold);
          });
        })
        .catch(() => {
          // A stolen lock's request rejects, and so does a queued one its signal ended.
          if (this.releaseHeld) {
            this.releaseHeld = null;
            this.ended();
            this.lost("stolen");
          }
          resolve(null);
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

  /** Takes the lock when no tab holds it, as a page opening for editing does, answering the acquisition, or null. */
  async tryTake(): Promise<Hold | null> {
    for (;;) {
      if (await leftHere(this.name)) this.followedHere = true;
      const taken = await this.request({ ifAvailable: true });
      // A hold of this tab's own that asked just before this did is waited for too, never met as another tab's.
      if (taken !== null || this.closed || !leavingHere.has(this.name)) return taken;
    }
  }

  /**
   * **Edit here**: asks the holder to hand the page over, and waits for
   * the lock while it finishes its saves. Granted when it lets go, or when
   * no tab held it after all.
   */
  async editHere(): Promise<Handoff> {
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
    const first = await Promise.race([taken.then((hold): "granted" | "timeout" => (hold !== null ? "granted" : "timeout")), answered]);
    if (first === "granted") return this.settle("granted", queued, taken);
    if (first === "timeout") return this.settle("timeout", queued, taken);
    if (first.kind === "refused") return this.settle("refused", queued, taken);
    // The holder answered and is finishing its saves: the lock comes once it lets go, or it refuses, or its time runs out.
    let late: ReturnType<typeof setTimeout> | undefined;
    const refused = new Promise<"refused">((resolve) => {
      late = setTimeout(() => resolve("refused"), HANDOFF_FINISH_MS);
      this.answers.set(this.tab, (message) => message.kind === "refused" && resolve("refused"));
    });
    const outcome = await Promise.race([taken.then((hold): HandoffResult => (hold !== null ? "granted" : "refused")), refused]);
    clearTimeout(late);
    return this.settle(outcome, queued, taken);
  }

  /** `taken` has answered the acquisition once the result is `granted`. */
  private async settle(result: HandoffResult, queued: AbortController, taken: Promise<Hold | null>): Promise<Handoff> {
    this.answers.delete(this.tab);
    if (result !== "granted") {
      queued.abort();
      return { result };
    }
    const hold = await taken;
    return hold === null ? { result: "refused" } : { result: "granted", hold };
  }

  /** **Discard and edit here**: takes the lock from the tab that holds it, whose newest changes are lost. Answers the acquisition, or null. */
  async steal(): Promise<Hold | null> {
    const taken = await this.request({ steal: true });
    if (taken !== null) this.channel.postMessage({ kind: "stolen", by: this.tab } satisfies Message);
    return taken;
  }

  /** Lets the lock go, if held, and stops listening. Settles once the lock manager has it back. */
  close(): Promise<void> {
    this.closed = true;
    const release = this.releaseHeld;
    this.releaseHeld = null;
    this.ended();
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
    markHere(this.name, released);
  }
}
