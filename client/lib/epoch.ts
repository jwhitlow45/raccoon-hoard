import { endedBetween, isFirstMark, parseEpoch, type DeviceStore, type Seen, type Ticket } from "./deviceStore.ts";

/*
 * This tab's side of the sign-in epoch (docs/design/m3-pages.md, section
 * 5.6, SEC-02, SEC-08, SEC-12). The epoch is the account's ID, the
 * session's ID and a random mark, stored once for the device. Sign-in
 * writes it, and so does a tab that starts and finds none, each through
 * `adopt()` under the ticket its request took as it began. This tab keeps
 * the epoch it adopted (`mine()`), and every copy write, send and replay
 * checks that it is still the stored one, so nothing is written or sent
 * for a sign-in that ended: after a sign-out, `Clear-Site-Data`, or a
 * later sign-in of the same or another account.
 *
 * A ticket holds the stored epoch and the tab's count of invalidations,
 * which every local and cross-tab signal raises: this tab's own sign-in
 * and sign-out, and another tab's change to the epoch, said on a
 * BroadcastChannel with the `storage` event as the fallback. On a signal
 * that the epoch moved, this tab tells its editors first, which cancel
 * their pending writes and timers and clear their memory, and only then
 * does storage change.
 *
 * A tab that holds no epoch can still hold something that should go with
 * the device's sign-in, as a name held before the tab adopted its epoch
 * (docs/design/m3-pages.md, D-261202-43). So the tab keeps the stored
 * epoch as it last read it (`#known`), and when another tab's change takes
 * that one away, as a sign-out does even when the server then refuses it,
 * its listeners hear of it as they would of their own (M4-HELD-CROSS-TAB,
 * D-261206-29). Such a tab cannot tell its own sign-in's session from
 * another of the same account (OPUS-1), and a signal it reads late may
 * find a later sign-in's epoch stored over the one that ended (SOL-02). So
 * it goes by the device's end mark (`DeviceStore.endedRaw()`), which every
 * sign-out, and every sign-in that ends another account's epoch, writes
 * anew: the epoch it read went only when the mark moved since.
 */

/**
 * Why this tab's epoch went, or while it holds none the stored one it last
 * read: no epoch is stored now, or the same account's after a sign-out,
 * as the same session's under a new mark that a sign-out the server
 * refused publishes (`gone`), or another session's is (`moved`), and
 * whether this tab did it.
 */
export type Lost = { why: "gone" | "moved"; local: boolean };

export type EpochDeps = {
  store: DeviceStore;
  /** Says on the device's channel that the epoch changed, and with `first` that the end mark stored with it is a sign-in's own. */
  post: (first: boolean) => void;
};

export class EpochKeeper {
  readonly #deps: EpochDeps;
  #mine: string | null = null;
  /**
   * The stored epoch as this tab last read it. It stands for nothing after
   * this tab's own sign-in, until the tab reads storage again, since the
   * epoch stored then is the sign-in it left, not one it holds anything for.
   */
  #known: string | null;
  /**
   * The epoch stored as this tab's own sign-in began, which no late signal
   * makes `#known` again while that sign-in waits for its own: a signal
   * sent before the sign-in still reads it (SOL-01).
   */
  #left: string | null = null;
  /** The device's end mark as this tab last read it. */
  #ended: string | null;
  #count = 0;
  readonly #listeners = new Set<(lost: Lost) => void>();
  readonly #endListeners = new Set<() => void>();

  constructor(deps: EpochDeps) {
    this.#deps = deps;
    // The mark before the epoch. A write between the two reads leaves the older mark beside the epoch read, and the
    // next signal finds the mark moved and hears the loss, a torn read included (SOL-03, OPUS-8).
    this.#ended = deps.store.endedRaw();
    this.#known = deps.store.epochRaw();
  }

  /** The epoch this tab adopted, as stored, or null: signed out, not yet adopted, ended, or no storage. */
  mine(): string | null {
    return this.#mine;
  }

  /** What a request that can adopt session state takes as it starts. */
  ticket(): Ticket {
    return { stored: this.#deps.store.epochRaw(), count: this.#count };
  }

  /** Whether nothing moved since `ticket` was taken, as far as this tab can tell before the final check under the lock. */
  fresh(ticket: Ticket): boolean {
    return ticket.count === this.#count && ticket.stored === this.#deps.store.epochRaw();
  }

  /** A local signal: this tab signed in or out, so a ticket taken before it is stale. */
  invalidate(): void {
    this.#count++;
  }

  /**
   * A sign-in in this tab: the epoch it held is no longer its sign-in's,
   * whoever signed in, so its editors stop now and no copy is taken up,
   * written or sent until the new sign-in's epoch is adopted (M3D-SEC-01).
   */
  forsake(): void {
    this.#count++;
    this.#left = this.#deps.store.epochRaw();
    this.#known = null;
    if (this.#mine === null) return;
    this.#mine = null;
    this.#tell({ why: "moved", local: true });
  }

  /**
   * A sign-in as `account` that adopted no epoch: another account's epoch
   * and copies go, and the other tabs hear of it, unless anything moved
   * since `ticket`, and then nothing goes (`stale`, M3D-SEC-07).
   */
  async leave(ticket: Ticket, account: string): Promise<"left" | "stale"> {
    let ended: string | null = null;
    const result = await this.#deps.store.leave(ticket, account, () => ticket.count === this.#count, (mark) => (ended = mark));
    if (result === "stale") return "stale";
    // The epoch the cleanup kept, the one its ticket saw, or none once it removed another account's.
    this.#took(result ? null : ticket.stored, ended);
    if (result) this.#deps.post(isFirstMark(ended));
    return "left";
  }

  /**
   * Adopts the session an answer named under `ticket` (DeviceStore's
   * `adopt()`): `stale` when anything moved since the ticket, and the
   * answer is dropped, and `unavailable` when the device keeps no storage,
   * so this tab keeps no copies.
   */
  async adopt(ticket: Ticket, account: string, session: string): Promise<"adopted" | "stale" | "unavailable"> {
    let ended: string | null = null;
    const result = await this.#deps.store.adopt(ticket, account, session, () => ticket.count === this.#count, (mark) => (ended = mark));
    if (result.kind !== "stale") this.#took(result.kind === "adopted" ? result.epoch : null, ended);
    if (result.kind === "adopted") {
      this.#mine = result.epoch;
      if (result.changed) this.#deps.post(isFirstMark(ended));
    } else if (result.kind === "unavailable") {
      this.#mine = null;
      // The epoch before is gone even so, and the device's other tabs hear of it.
      if (result.changed === true) this.#deps.post(isFirstMark(ended));
    }
    return result.kind;
  }

  /**
   * Sign-out and account deletion: this tab's editors stop first, then the
   * epoch and every copy go, then the other tabs hear of it.
   */
  async retire(): Promise<void> {
    this.#count++;
    this.#mine = null;
    this.#tell({ why: "gone", local: true });
    let ended: string | null = null;
    await this.#deps.store.retire((mark) => (ended = mark));
    this.#took(null, ended);
    this.#deps.post(isFirstMark(ended));
  }

  /**
   * A signal: another tab changed the epoch, or a writer here found the
   * stored one no longer this tab's. The count rises, and when the epoch
   * this tab holds is no longer stored, its listeners hear why. A tab that
   * holds none hears why the stored epoch it last read went, once the end
   * mark moved, so what it holds for the device's sign-in goes too
   * (M4-HELD-CROSS-TAB). Until a loss, such a tab keeps the last epoch it
   * read: an empty slot no sign-out made, as a full device's refusal, takes
   * nothing from it, so a later sign-out still does.
   *
   * `first` is what the channel's message says of its change (`post`). The
   * message and what storage shows come to a tab each their own way, so
   * the message can be first.
   */
  heard(first = false): void {
    this.#count++;
    const read = this.#snapshot();
    // Another tab wrote between the reads. Its post and `storage` event bring a clean read next, so nothing is
    // recorded from this one, which could pair an epoch with a mark that does not describe it (SOL-03, OPUS-8).
    if (read === null) return;
    // The device's first sign-in, whose mark storage does not show yet: read now, it would look like a sign-out whose
    // mark was refused. The mark's own `storage` event comes as it lands. A tab that read a mark or an epoch before
    // finds them cleared instead, as `Clear-Site-Data` does unheard, and a sign-out's own message is never this one.
    if (first && read.ended === null && this.#ended === null && this.#mine === null && this.#known === null) return;
    const { ended: endedNow, epoch: now } = read;
    // No mark at all while the slot is empty may be a sign-out whose mark the device refused, so it counts as one: a
    // false loss drops a held name with words, a missed one keeps it past a sign-out (SOL-04).
    const unmarked = endedNow === null && now === null;
    const ended = endedNow !== this.#ended || unmarked;
    const over = endedBetween(this.#ended, endedNow) || unmarked;
    this.#ended = endedNow;
    const holding = this.#mine !== null;
    const lost = this.#mine ?? this.#known;
    // A moved mark over the very epoch a tab with none read means that read was torn, as a start that never read a
    // settled state: no write moves the mark while an epoch stays stored, so it counts as a loss.
    const why = lost === null || (now === lost && (holding || !ended)) ? null : lossOf(lost, now, holding, ended);
    if (over || why === "gone") for (const listener of [...this.#endListeners]) listener();
    if (why === null) {
      if (now !== null && now !== this.#left) this.#known = now;
      return;
    }
    this.#known = now;
    this.#mine = null;
    this.#tell({ why, local: false });
  }

  /**
   * The tab shows again, after it was hidden or came back from the
   * browser's cache, where signals may not have reached it. Only a moved
   * end mark is worth a signal, so nothing it has under way goes stale for
   * a look at another tab.
   */
  woken(): void {
    if (this.#deps.store.endedRaw() !== this.#ended) this.heard();
  }

  /**
   * Tells `listener` each time another tab ended the device's sign-in,
   * whether or not this tab held its epoch or ever read it, just before
   * those of `onLost()`. Answers how to stop.
   */
  onEnded(listener: () => void): () => void {
    this.#endListeners.add(listener);
    return () => this.#endListeners.delete(listener);
  }

  /** Tells `listener` each time this tab's epoch goes, or while it holds none, the stored one it last read. Answers how to stop. */
  onLost(listener: (lost: Lost) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * This tab wrote storage itself, and `epoch` and `ended` are what its
   * write left, read under `hoard.storage` as one state, so its own sign-in
   * no longer waits. Read again after the write, a sign-out another tab
   * made meanwhile could hide that epoch (SOL-03).
   */
  #took(epoch: string | null, ended: string | null): void {
    this.#left = null;
    this.#known = epoch;
    this.#ended = ended;
  }

  /**
   * The end mark and the epoch as one state: the mark, the epoch, then the
   * mark again, or null when the two marks differ because another tab
   * wrote between the reads. Storage gives no lock to readers, and a
   * retirement or an adoption between a mark read and an epoch read would
   * otherwise record a mark that misses the end (SOL-03, OPUS-8).
   */
  #snapshot(): { ended: string | null; epoch: string | null } | null {
    const ended = this.#deps.store.endedRaw();
    const epoch = this.#deps.store.epochRaw();
    return this.#deps.store.endedRaw() === ended ? { ended, epoch } : null;
  }

  #tell(lost: Lost): void {
    for (const listener of [...this.#listeners]) listener(lost);
  }
}

/**
 * How the epoch `lost` went, now that `now` is stored, or null when that
 * is no loss to a tab that holds no epoch, `ended` saying whether the
 * device's end mark moved since the tab last read it. A tab that holds
 * none loses only what a sign-out or another account's sign-in ended: it
 * cannot tell its own sign-in's new session from another of the same
 * account (OPUS-1), and the slot may already hold a later sign-in's epoch
 * when it reads (SOL-02, OPUS-4). The same account's epoch after an end,
 * or the same session's under a new mark, which only a retirement in
 * between allows, is `gone`: usually a sign-out came and no other sign-in
 * took over. A tab that holds its epoch also hears `gone` when the end
 * mark moved and the stored epoch is the same account's under another
 * session, as when it missed two other sign-ins. That is a real loss too,
 * though no sign-out of its own made it.
 */
function lossOf(lost: string, now: string | null, holding: boolean, ended: boolean): Lost["why"] | null {
  if (!holding && !ended) return null;
  if (now === null) return "gone";
  const was = parseEpoch(lost);
  const is = parseEpoch(now);
  if (was === null || is === null || was.account !== is.account) return "moved";
  return was.session === is.session || ended ? "gone" : "moved";
}
