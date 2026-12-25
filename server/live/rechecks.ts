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
 * later and ends its seats only when that fails too (D-261224-4). The
 * timer spreads the campaigns' checks over its 60 seconds. A campaign
 * hold whose COMMIT's outcome stays unknown ends every seat of the
 * campaign the same way, without reading, since the write may still land
 * after any read (D-261223-134).
 */

/** A socket, which keeps its campaign's executor and its checks while it is open. */
export type CheckedSocket = { readonly seat: Seat };

/** A session's state and its account's membership, with the turn of the read, so an older read never replaces a newer role. */
export type MemberRead = { turn: number; live: boolean; member: { role: Role; name: string } | null };

/** Whether the hold's write is known to have committed or aborted, or its COMMIT's outcome stayed unknown. */
export type Outcome = "known" | "unknown";

export type RechecksDeps = {
  executors: Executors;
  /** Every seat of the campaign, those whose upgrade is still running included. */
  seatsOf: (campaign: string) => readonly Seat[];
  readMember: (session: string, account: string, campaign: string) => Promise<MemberRead>;
  setRole: (seat: Seat, turn: number, role: Role) => void;
  log: { error(fields: Record<string, unknown>, msg: string): void; warn(fields: Record<string, unknown>, msg: string): void };
  checkMs?: number;
  /** How long a timed check whose read failed waits to read once more. */
  retryMs?: number;
};

export class Rechecks {
  readonly #d: RechecksDeps;
  readonly #byCampaign = new Map<string, Set<CheckedSocket>>();
  /** Campaigns with a timed check waiting, to start, to run or to read once more, so at most one waits a campaign. */
  readonly #checking = new Set<string>();
  readonly #checkMs: number;
  readonly #timer: NodeJS.Timeout;
  /** The checks the timer spread over its period, and the second reads, not yet queued. */
  readonly #later = new Set<NodeJS.Timeout>();

  constructor(deps: RechecksDeps) {
    this.#d = deps;
    this.#checkMs = deps.checkMs ?? CHECK_MS;
    // One timer for the server, which spreads the campaigns' checks over its period, each on its executor's own turn.
    this.#timer = setInterval(() => this.#checkAll(), this.#checkMs);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    for (const timer of this.#later) clearTimeout(timer);
    this.#later.clear();
  }

  /** A socket opened: its campaign keeps its executor while it has sockets. */
  attach(s: CheckedSocket): void {
    const campaign = s.seat.campaign;
    let set = this.#byCampaign.get(campaign);
    if (!set) this.#byCampaign.set(campaign, (set = new Set()));
    set.add(s);
    this.#d.executors.keep(campaign);
  }

  /** A socket closed. */
  detach(s: CheckedSocket): void {
    const campaign = s.seat.campaign;
    const set = this.#byCampaign.get(campaign);
    if (!set?.delete(s)) return;
    if (set.size === 0) this.#byCampaign.delete(campaign);
    this.#d.executors.unkeep(campaign);
  }

  /**
   * A hold's recheck, run on the executor once its write is done: for a
   * campaign hold every seat of the campaign, its sessions and memberships
   * read again. A page hold changes no membership, and no page is open on
   * a socket yet, so it reads nothing.
   */
  async recheck(campaign: string, page: string | null, outcome: Outcome = "known"): Promise<void> {
    if (page !== null) return;
    const seats = this.#d.seatsOf(liveKey(campaign)).filter((seat) => !seat.ended);
    if (outcome === "unknown") {
      if (seats.length === 0) return;
      this.#d.log.warn({ campaignId: campaign, sockets: seats.length }, "sockets closed for a commit whose outcome is unknown");
      for (const seat of seats) end(seat);
      return;
    }
    try {
      await this.#read(campaign, seats);
    } catch (err) {
      this.#d.log.error({ err, campaignId: campaign }, "membership recheck failed");
      for (const seat of seats) end(seat);
    }
  }

  /** Runs one campaign's timed check now, on its executor's own turn, as the timer does. For the tests. */
  async checkNow(campaign: string): Promise<void> {
    await this.#d.executors.run(campaign, SYSTEM, 0, () => this.#timed(liveKey(campaign), false));
  }

  /** Reads each seat's session and membership, once a session, and ends or sets the role of each. Throws when a read fails. */
  async #read(campaign: string, seats: readonly Seat[]): Promise<void> {
    const read = new Map<string, MemberRead>();
    for (const seat of seats) {
      if (seat.ended) continue;
      let r = read.get(seat.session);
      if (!r) read.set(seat.session, (r = await this.#d.readMember(seat.session, seat.account, campaign)));
      if (!r.live || r.member === null) end(seat);
      else this.#d.setRole(seat, r.turn, r.member.role);
    }
  }

  /** A timed check: a read that fails is tried once more after `retryMs`, and only a second failure ends the seats it was reading. */
  async #timed(campaign: string, again: boolean): Promise<void> {
    const seats = this.#d.seatsOf(campaign).filter((seat) => !seat.ended);
    try {
      await this.#read(campaign, seats);
    } catch (err) {
      if (!again) {
        this.#d.log.warn({ err, campaignId: campaign }, "membership check failed, reading again");
        this.#after(this.#d.retryMs ?? CHECK_RETRY_MS, () => this.#queue(campaign, true));
        return;
      }
      this.#d.log.error({ err, campaignId: campaign }, "membership recheck failed");
      for (const seat of seats) end(seat);
    }
    this.#checking.delete(campaign);
  }

  #checkAll(): void {
    const campaigns = [...this.#byCampaign.keys()].filter((campaign) => !this.#checking.has(campaign));
    campaigns.forEach((campaign, i) => {
      this.#checking.add(campaign);
      this.#after(Math.floor((i * this.#checkMs) / campaigns.length), () => this.#queue(campaign, false));
    });
  }

  #queue(campaign: string, again: boolean): void {
    this.#d.executors.queue(campaign, SYSTEM, 0, (release) => {
      this.#timed(campaign, again).finally(release);
    });
  }

  #after(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.#later.delete(timer);
      fn();
    }, ms);
    timer.unref();
    this.#later.add(timer);
  }
}
