import type { DeviceStore, Ticket } from "./deviceStore.ts";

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
 */

/** Why this tab's epoch went: no epoch is stored now (`gone`), or another one is (`moved`), and whether this tab did it. */
export type Lost = { why: "gone" | "moved"; local: boolean };

export type EpochDeps = {
  store: DeviceStore;
  /** Says on the device's channel that the epoch changed. */
  post: () => void;
};

export class EpochKeeper {
  readonly #deps: EpochDeps;
  #mine: string | null = null;
  #count = 0;
  readonly #listeners = new Set<(lost: Lost) => void>();

  constructor(deps: EpochDeps) {
    this.#deps = deps;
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
    const result = await this.#deps.store.leave(ticket, account, () => ticket.count === this.#count);
    if (result === "stale") return "stale";
    if (result) this.#deps.post();
    return "left";
  }

  /**
   * Adopts the session an answer named under `ticket` (DeviceStore's
   * `adopt()`): `stale` when anything moved since the ticket, and the
   * answer is dropped, and `unavailable` when the device keeps no storage,
   * so this tab keeps no copies.
   */
  async adopt(ticket: Ticket, account: string, session: string): Promise<"adopted" | "stale" | "unavailable"> {
    const result = await this.#deps.store.adopt(ticket, account, session, () => ticket.count === this.#count);
    if (result.kind === "adopted") {
      this.#mine = result.epoch;
      if (result.changed) this.#deps.post();
    } else if (result.kind === "unavailable") {
      this.#mine = null;
      // The epoch before is gone even so, and the device's other tabs hear of it.
      if (result.changed === true) this.#deps.post();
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
    await this.#deps.store.retire();
    this.#deps.post();
  }

  /**
   * A signal: another tab changed the epoch, or a writer here found the
   * stored one no longer this tab's. The count rises, and when the epoch
   * this tab holds is no longer stored, its listeners hear why.
   */
  heard(): void {
    this.#count++;
    const mine = this.#mine;
    if (mine === null) return;
    const now = this.#deps.store.epochRaw();
    if (now === mine) return;
    this.#mine = null;
    this.#tell({ why: now === null ? "gone" : "moved", local: false });
  }

  /** Tells `listener` each time this tab's epoch goes. Answers how to stop. */
  onLost(listener: (lost: Lost) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #tell(lost: Lost): void {
    for (const listener of [...this.#listeners]) listener(lost);
  }
}
