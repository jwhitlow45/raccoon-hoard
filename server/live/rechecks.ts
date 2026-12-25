import type { Role } from "#shared/campaigns.ts";
import { CHECK_MS, CHECK_RETRY_MS } from "#shared/live/limits.ts";
import { SYSTEM, type Executors } from "./executor.ts";
import { liveKey } from "./keys.ts";
import { end, type Seat } from "./registry.ts";

/**
 * What each campaign's executor reads again about its seats
 * (docs/design/m5-coediting.md, sections 5.2 and 5.9): after a hold's
 * write, and every 60 seconds on the system's own turn, each seat's
 * session and membership, read once a session. An ended session or a
 * departed member closes `4001`, and a member's role is kept on the seat.
 * The admin command ends sessions in a process of its own, which no
 * listener here hears, so the 60-second check is what closes those.
 *
 * A recheck reads every seat of the campaign in the registry, a socket's
 * and one whose upgrade is still running alike. An upgrade takes its seat
 * before its last read, so a seat the recheck does not see reads after
 * the write, and one it ends refuses its upgrade `401` or closes its
 * socket `4001` as it opens.
 *
 * A hold's recheck that fails ends every seat it was reading, since none
 * may keep access its write may have taken, and those sockets connect
 * again (D-261223-111). At a timed check nothing is known to have
 * changed, and one slow moment must not cut every tab of the server, so
 * a check whose read failed reads that campaign once more 10 seconds
 * later and ends its seats only when that fails too (D-261224-4). Each
 * campaign has a timer of its own while it has sockets: its first check
 * falls at a random point within 60 seconds of its first socket, and each
 * next one 60 seconds after the last one started, so the campaigns spread
 * out and none waits past a minute. A check that comes due while the last
 * one still runs follows right after it. A campaign
 * hold whose COMMIT's outcome stays unknown ends every seat of the
 * campaign the same way, without reading, since the write may still land
 * after any read (D-261223-134).
 *
 * The pages a socket holds open (server/live/pages.ts) are read again in
 * the same recheck, after the sessions and memberships: a page hold's
 * pages alone, and a campaign hold's or the check's every page. Only an
 * open socket has pages, so this part reads the sockets, not the seats.
 * A page hold whose outcome stayed unknown ends its page's subscription
 * on every socket that has it, without reading, `busy` with its retry
 * unless an open of the page waits behind it, and the page answers `busy`
 * to a viewer with access until the follow reads the write (D-261225-2).
 */

/** A socket as its campaign's rechecks see it, which keeps its campaign's executor and its checks while it is open, with the pages it holds. */
export type CheckedSocket = { readonly seat: Seat; readonly closing: boolean; readonly pages: { has(page: string): boolean } };

/** A session's state and its account's membership, with the turn of the read, so an older read never replaces a newer role. */
export type MemberRead = { turn: number; live: boolean; member: { role: Role; name: string } | null };

/** Whether the hold's write is known to have committed or aborted, or its COMMIT's outcome stayed unknown. */
export type Outcome = "known" | "unknown";

/** The open pages' part of a recheck: read again, or for an unknown outcome closed, with no read, and the rooms a failed or unknown recheck covers unloaded. */
export type PageRechecks<S> = {
  recheck(campaign: string, sockets: readonly S[], page: string | null): Promise<void>;
  drop(campaign: string, sockets: readonly S[], page: string): number;
  unload(campaign: string, page: string | null): void;
};

export type RechecksDeps<S extends CheckedSocket> = {
  executors: Executors;
  /** Every seat of the campaign, those whose upgrade is still running included. */
  seatsOf: (campaign: string) => readonly Seat[];
  pages: PageRechecks<S>;
  readMember: (session: string, account: string, campaign: string) => Promise<MemberRead>;
  setRole: (seat: Seat, turn: number, role: Role) => void;
  log: { error(fields: Record<string, unknown>, msg: string): void; warn(fields: Record<string, unknown>, msg: string): void };
  checkMs?: number;
  /** How long a timed check whose read failed waits to read once more. */
  retryMs?: number;
};

export class Rechecks<S extends CheckedSocket> {
  readonly #d: RechecksDeps<S>;
  readonly #byCampaign = new Map<string, Set<S>>();
  /** Campaigns with a timed check under way, waiting for its turn, reading or waiting to read once more, so at most one waits a campaign. */
  readonly #checking = new Set<string>();
  /** Campaigns whose next check came due while the last one still ran, so it follows right after it. */
  readonly #due = new Set<string>();
  readonly #checkMs: number;
  /** Each campaign's next timed check, while it has sockets. */
  readonly #timers = new Map<string, NodeJS.Timeout>();
  /** The second reads not yet queued. */
  readonly #later = new Set<NodeJS.Timeout>();
  #stopped = false;

  constructor(deps: RechecksDeps<S>) {
    this.#d = deps;
    this.#checkMs = deps.checkMs ?? CHECK_MS;
  }

  stop(): void {
    this.#stopped = true;
    for (const timer of [...this.#timers.values(), ...this.#later]) clearTimeout(timer);
    this.#timers.clear();
    this.#later.clear();
  }

  /** A socket opened: its campaign keeps its executor and its timed checks while it has sockets. */
  attach(s: S): void {
    const campaign = s.seat.campaign;
    let set = this.#byCampaign.get(campaign);
    if (!set) {
      this.#byCampaign.set(campaign, (set = new Set()));
      // A random point inside the period, so campaigns that open together spread out, and the first check waits no longer than a period.
      this.#schedule(campaign, Math.random() * this.#checkMs);
    }
    set.add(s);
    this.#d.executors.keep(campaign);
  }

  /** A socket closed. The campaign's last one takes its timer with it. */
  detach(s: S): void {
    const campaign = s.seat.campaign;
    const set = this.#byCampaign.get(campaign);
    if (!set?.delete(s)) return;
    if (set.size === 0) {
      this.#byCampaign.delete(campaign);
      clearTimeout(this.#timers.get(campaign));
      this.#timers.delete(campaign);
      this.#due.delete(campaign);
    }
    this.#d.executors.unkeep(campaign);
  }

  /**
   * A hold's recheck, run on the executor once its write is done: for a
   * campaign hold every seat of the campaign, its sessions and memberships
   * read again, then every page open on its sockets. A page hold changes
   * no membership, and reads only that page's subscriptions.
   */
  async recheck(campaign: string, page: string | null, outcome: Outcome = "known"): Promise<void> {
    const key = liveKey(campaign);
    if (page !== null) {
      const sockets = this.#open(key);
      if (outcome === "unknown") {
        const closed = this.#d.pages.drop(key, sockets, page);
        if (closed > 0) this.#d.log.warn({ campaignId: key, pageId: page, pages: closed }, "pages closed for a commit whose outcome is unknown");
        return;
      }
      // Taken before the read, which may already have closed the page on some of them when it fails.
      const holding = sockets.filter((s) => s.pages.has(page));
      try {
        await this.#d.pages.recheck(key, sockets, page);
      } catch (err) {
        this.#d.log.error({ err, campaignId: key, pageId: page }, "membership recheck failed");
        // The write may have changed what the page's room holds, and the next open would take it as it was.
        this.#d.pages.unload(key, page);
        for (const s of holding) end(s.seat);
      }
      return;
    }
    const seats = this.#d.seatsOf(key).filter((seat) => !seat.ended);
    if (outcome === "unknown") {
      // Every room of the campaign goes, as a page hold's unknown outcome takes its page's, since the write may have changed any.
      this.#d.pages.unload(key, null);
      if (seats.length === 0) return;
      this.#d.log.warn({ campaignId: key, sockets: seats.length }, "sockets closed for a commit whose outcome is unknown");
      for (const seat of seats) end(seat);
      return;
    }
    try {
      await this.#read(key, seats);
    } catch (err) {
      this.#d.log.error({ err, campaignId: key }, "membership recheck failed");
      this.#d.pages.unload(key, null);
      for (const seat of seats) end(seat);
    }
  }

  /** Runs one campaign's timed check now, on its executor's own turn, as the timer does. For the tests. */
  async checkNow(campaign: string): Promise<void> {
    await this.#d.executors.run(campaign, SYSTEM, 0, () => this.#timed(liveKey(campaign), false));
  }

  /** The campaign's sockets still open and not closing, those a load's `reset` reaches. */
  socketsOf(campaign: string): S[] {
    return this.#open(campaign);
  }

  /** The campaign's sockets still open and not closing, those whose pages a recheck reads. */
  #open(campaign: string): S[] {
    return [...(this.#byCampaign.get(campaign) ?? [])].filter((s) => !s.closing && !s.seat.ended);
  }

  /**
   * Reads each seat's session and membership, once a session, and ends or
   * sets the role of each, then every page open on the sockets left.
   * Throws when a read fails.
   */
  async #read(campaign: string, seats: readonly Seat[]): Promise<void> {
    const read = new Map<string, MemberRead>();
    for (const seat of seats) {
      if (seat.ended) continue;
      let r = read.get(seat.session);
      if (!r) read.set(seat.session, (r = await this.#d.readMember(seat.session, seat.account, campaign)));
      if (!r.live || r.member === null) end(seat);
      else this.#d.setRole(seat, r.turn, r.member.role);
    }
    await this.#d.pages.recheck(campaign, this.#open(campaign), null);
  }

  /** A timed check: a read that fails is tried once more after `retryMs`, and only a second failure ends the seats it was reading. */
  async #timed(campaign: string, again: boolean): Promise<void> {
    const seats = this.#d.seatsOf(campaign).filter((seat) => !seat.ended);
    // The check stays under way while its second read waits, and ends however its reads end, so no campaign stays marked for good.
    let reading = false;
    try {
      await this.#read(campaign, seats);
    } catch (err) {
      if (!again) {
        this.#d.log.warn({ err, campaignId: campaign }, "membership check failed, reading again");
        this.#after(this.#d.retryMs ?? CHECK_RETRY_MS, () => this.#queue(campaign, true));
        reading = true;
        return;
      }
      this.#d.log.error({ err, campaignId: campaign }, "membership recheck failed");
      this.#d.pages.unload(campaign, null);
      for (const seat of seats) end(seat);
    } finally {
      if (!reading) {
        this.#checking.delete(campaign);
        if (this.#due.delete(campaign)) this.#start(campaign);
      }
    }
  }

  /** Sets the campaign's next timed check `ms` from now, in place of any it had, while it has sockets. */
  #schedule(campaign: string, ms: number): void {
    if (this.#stopped || !this.#byCampaign.has(campaign)) return;
    clearTimeout(this.#timers.get(campaign));
    const timer = setTimeout(() => {
      this.#timers.delete(campaign);
      if (this.#checking.has(campaign)) this.#due.add(campaign);
      else this.#start(campaign);
    }, ms);
    timer.unref();
    this.#timers.set(campaign, timer);
  }

  #start(campaign: string): void {
    if (this.#stopped || !this.#byCampaign.has(campaign)) return;
    this.#checking.add(campaign);
    this.#queue(campaign, false);
  }

  #queue(campaign: string, again: boolean): void {
    this.#d.executors.queue(campaign, SYSTEM, 0, (release) => {
      // The next check comes a period after this one starts, however long it waited for its turn.
      if (!again) this.#schedule(campaign, this.#checkMs);
      this.#timed(campaign, again).finally(release);
    });
  }

  #after(ms: number, fn: () => void): void {
    if (this.#stopped) return;
    const timer = setTimeout(() => {
      this.#later.delete(timer);
      fn();
    }, ms);
    timer.unref();
    this.#later.add(timer);
  }
}
