import type { Role } from "#shared/campaigns.ts";
import { SOCKET_CAPS, type SocketCap } from "#shared/live/limits.ts";
import { liveKey } from "./keys.ts";

/**
 * Who holds a socket (docs/design/m5-coediting.md, sections 5.1 and 7): the
 * caps of 8 sockets a session, 32 an account, 16 an address and 400 a
 * server, the accounts holding floors, at most 400, and each socket by its
 * session and its campaign, so an ended session or a changed membership
 * finds every socket it must close.
 *
 * An upgrade takes its seat here before its last read of the session and
 * the membership (M5D-OPUS-33), so a session that ends or a member who
 * leaves in between finds the seat and marks it, and the socket closes
 * `4001` the moment it opens.
 *
 * An account's floors are held from its first seat to its last one's
 * release. Rooms, which hold floors past a socket's close
 * (D-261222-38), come with milestone 5a's later commits.
 */

export type Caps = { perSession: number; perAccount: number; perAddress: number; total: number; floorAccounts: number };

/** A socket's place, from its upgrade's last checks to its close. */
export type Seat = {
  readonly session: string;
  readonly account: string;
  readonly campaign: string;
  readonly address: string;
  /** Set once a session's end or a membership's change reached the seat, so the socket closes `4001` however far its upgrade got. */
  ended: boolean;
  /** Called when the seat is ended, once its socket exists. */
  onEnded: (() => void) | null;
  /**
   * The member's role, kept on the seat from the upgrade's last read, so a
   * recheck that lands before the socket opens is not lost, and the socket
   * reads it here (D-261223-111).
   */
  role: Role | null;
  /** How many membership reads have set `role`, by when they began: an older read never replaces a newer one's role. */
  roleRead: number;
};

export class SeatRegistry {
  readonly caps: Caps;
  #total = 0;
  readonly #bySession = new Map<string, Set<Seat>>();
  readonly #byAddress = new Map<string, number>();
  readonly #byCampaign = new Map<string, Set<Seat>>();
  /** Each account holding floors, with its seats. */
  readonly #floors = new Map<string, number>();

  constructor(caps: Partial<Caps> = {}) {
    this.caps = { ...SOCKET_CAPS, ...caps };
  }

  get total(): number {
    return this.#total;
  }

  /** How many accounts hold floors. */
  get floorAccounts(): number {
    return this.#floors.size;
  }

  sessionCount(session: string): number {
    return this.#bySession.get(session)?.size ?? 0;
  }

  addressCount(address: string): number {
    return this.#byAddress.get(address) ?? 0;
  }

  accountCount(account: string): number {
    return this.#floors.get(account) ?? 0;
  }

  /**
   * The cap one more socket would pass, or null when it fits every one, an
   * account new to the floors included. The person's own caps are read
   * first, so a tab told to close another is never told so for a cap that
   * closing one would not free.
   */
  refuses(session: string, address: string, account: string): SocketCap | null {
    const c = this.caps;
    if (this.sessionCount(session) >= c.perSession) return "session";
    if (this.accountCount(account) >= c.perAccount) return "account";
    if (this.addressCount(address) >= c.perAddress) return "address";
    if (this.#total >= c.total || (!this.#floors.has(account) && this.#floors.size >= c.floorAccounts)) return "server";
    return null;
  }

  /** Takes a seat when one fits, else names the cap that refused it. */
  take(fields: { session: string; account: string; campaign: string; address: string }): Seat | { refused: SocketCap } {
    liveKey(fields.campaign);
    const refused = this.refuses(fields.session, fields.address, fields.account);
    if (refused !== null) return { refused };
    const seat: Seat = { ...fields, ended: false, onEnded: null, role: null, roleRead: 0 };
    this.#total++;
    add(this.#bySession, seat.session, seat);
    add(this.#byCampaign, seat.campaign, seat);
    this.#byAddress.set(seat.address, this.addressCount(seat.address) + 1);
    this.#floors.set(seat.account, (this.#floors.get(seat.account) ?? 0) + 1);
    return seat;
  }

  /** Gives the seat back. Safe to call twice. */
  release(seat: Seat): void {
    if (!this.#bySession.get(seat.session)?.has(seat)) return;
    this.#total--;
    remove(this.#bySession, seat.session, seat);
    remove(this.#byCampaign, seat.campaign, seat);
    const address = this.addressCount(seat.address) - 1;
    if (address > 0) this.#byAddress.set(seat.address, address);
    else this.#byAddress.delete(seat.address);
    const floors = (this.#floors.get(seat.account) ?? 1) - 1;
    if (floors > 0) this.#floors.set(seat.account, floors);
    else this.#floors.delete(seat.account);
  }

  /** Ends every seat of these sessions: each one's socket closes, now or once it opens. */
  endSessions(sessions: readonly string[]): number {
    let ended = 0;
    for (const session of sessions) {
      for (const seat of [...(this.#bySession.get(session) ?? [])]) {
        end(seat);
        ended++;
      }
    }
    return ended;
  }

  /** The seats of these accounts in the campaign, whose membership must be read again. */
  seatsOf(campaign: string, accounts: ReadonlySet<string>): Seat[] {
    return [...(this.#byCampaign.get(campaign) ?? [])].filter((seat) => accounts.has(seat.account));
  }
}

/** Marks a seat ended and closes its socket when it has one. */
export function end(seat: Seat): void {
  if (seat.ended) return;
  seat.ended = true;
  seat.onEnded?.();
}

function add<K>(map: Map<K, Set<Seat>>, key: K, seat: Seat): void {
  let set = map.get(key);
  if (!set) map.set(key, (set = new Set()));
  set.add(seat);
}

function remove<K>(map: Map<K, Set<Seat>>, key: K, seat: Seat): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(seat);
  if (set.size === 0) map.delete(key);
}
