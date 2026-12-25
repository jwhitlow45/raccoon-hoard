import type { Role } from "#shared/campaigns.ts";
import { CHECK_MS } from "#shared/live/limits.ts";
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
 * A recheck that fails ends every seat it was reading, since none may
 * keep access it may have lost, and those sockets connect again
 * (D-261223-111). A campaign hold whose COMMIT's outcome stays unknown
 * ends every seat of the campaign the same way, without reading, since
 * the write may still land after any read (D-261223-134).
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
};

export class Rechecks {
  readonly #d: RechecksDeps;
  readonly #byCampaign = new Map<string, Set<CheckedSocket>>();
  /** Campaigns with a 60-second check queued and not yet run, so at most one waits a campaign. */
  readonly #checking = new Set<string>();
  readonly #timer: NodeJS.Timeout;

  constructor(deps: RechecksDeps) {
    this.#d = deps;
    // One timer for the server, which queues each campaign's check on its executor's own turn.
    this.#timer = setInterval(() => this.#checkAll(), deps.checkMs ?? CHECK_MS);
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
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
      const read = new Map<string, MemberRead>();
      for (const seat of seats) {
        if (seat.ended) continue;
        let r = read.get(seat.session);
        if (!r) read.set(seat.session, (r = await this.#d.readMember(seat.session, seat.account, campaign)));
        if (!r.live || r.member === null) end(seat);
        else this.#d.setRole(seat, r.turn, r.member.role);
      }
    } catch (err) {
      this.#d.log.error({ err, campaignId: campaign }, "membership recheck failed");
      for (const seat of seats) end(seat);
    }
  }

  /** Runs one campaign's 60-second check now, on its executor's own turn, as the timer does. For the tests. */
  async checkNow(campaign: string): Promise<void> {
    await this.#d.executors.run(campaign, SYSTEM, 0, () => this.recheck(campaign, null));
  }

  #checkAll(): void {
    for (const campaign of this.#byCampaign.keys()) {
      if (this.#checking.has(campaign)) continue;
      this.#checking.add(campaign);
      this.#d.executors.queue(campaign, SYSTEM, 0, (release) => {
        this.#checking.delete(campaign);
        this.recheck(campaign, null).finally(release);
      });
    }
  }
}
