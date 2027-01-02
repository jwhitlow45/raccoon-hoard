import { EDIT_JOINED_MAX, EDIT_SLICE_MAX, EditMessage, STRUCTURE_MAX, structureOf, type EditPieceMessage } from "#shared/live/messages.ts";
import type { Clock } from "./budgets.ts";

/**
 * An edit past one frame, joined from its pieces (docs/design/m5-coediting.md, section 5.6, Appendix A). Its `{`, `[`
 * and `,` are counted as its slices come, and a join past `STRUCTURE_MAX` of them ends before anything is parsed. Each
 * list its joined JSON names is counted by the schema before any entry is read (`counted()` in shared/live/messages.ts).
 *
 * A join holds the slices of one edit until its last piece: one join a socket, at most 8 MiB joined, 8 MiB joining an
 * account and 32 MiB across the server, past which the piece answers `busy`. An edit within one frame never joins, so
 * these bounds never meet it. A joined edit's bytes count until its task runs, never against the waiting input (section
 * 7, An edit in pieces).
 *
 * A join whose pieces stop coming would hold its bytes for as long as its socket lives, so a join that is in the way
 * gives way, with no timer: at the server's bound the open join of the account holding the most, where it holds more
 * than the asker then would, as the send buffers do, and at an account's own bound that account's joins with no piece
 * for 30 seconds, which a phone's slowest line still sends within. A join that gives way answers its edit `busy` once,
 * and its later pieces are dropped (OPUS-4, FABLE-6, OPUS-14).
 */

/** The bytes one account may hold in joins, and the server. */
export const JOINING = { account: EDIT_JOINED_MAX, server: 32 * 1024 * 1024 } as const;

/** The milliseconds with no piece after which a join gives way at its account's own bound. */
export const JOIN_IDLE_MS = 30_000;

/** An open join as the bytes know it: its account, what it holds, when its last piece came, and how it gives way. */
export type OpenJoin = { readonly account: string; bytes: number; last: number; readonly giveWay: () => void };

/** The bytes every socket's joins hold, by account and across the server, and each join still open. */
export class JoinBytes {
  readonly limits: { account: number; server: number };
  readonly #byAccount = new Map<string, number>();
  readonly #open = new Map<string, Set<OpenJoin>>();
  #total = 0;

  constructor(limits: Partial<{ account: number; server: number }> = {}) {
    this.limits = { ...JOINING, ...limits };
  }

  get total(): number {
    return this.#total;
  }

  held(account: string): number {
    return this.#byAccount.get(account) ?? 0;
  }

  /**
   * Takes `bytes` at `now` for `join`, which is open from then on, the joins in the way giving way first, or answers
   * false past its account's bound or the server's, taking nothing.
   */
  take(join: OpenJoin, bytes: number, now: number): boolean {
    const { account } = join;
    if (this.held(account) + bytes > this.limits.account) {
      for (const idle of [...(this.#open.get(account) ?? [])]) if (idle !== join && now - idle.last >= JOIN_IDLE_MS) idle.giveWay();
      if (this.held(account) + bytes > this.limits.account) return false;
    }
    while (this.#total + bytes > this.limits.server) {
      const most = this.#most(account);
      if (most === null || this.held(most) <= this.held(account) + bytes) return false;
      const before = this.#total;
      this.#stalest(most).giveWay();
      if (this.#total >= before) throw new Error("a join gave way and gave nothing back");
    }
    this.#byAccount.set(account, this.held(account) + bytes);
    this.#total += bytes;
    join.bytes += bytes;
    join.last = now;
    let open = this.#open.get(account);
    if (open === undefined) this.#open.set(account, (open = new Set()));
    open.add(join);
    return true;
  }

  /** The join is no longer open: it is whole, or it went. What it holds stays until it is given back. */
  closed(join: OpenJoin): void {
    const open = this.#open.get(join.account);
    if (open === undefined) return;
    open.delete(join);
    if (open.size === 0) this.#open.delete(join.account);
  }

  /** Of the accounts other than `asker` with a join open, the one holding the most, or null. */
  #most(asker: string): string | null {
    let most: string | null = null;
    for (const account of this.#open.keys()) if (account !== asker && (most === null || this.held(account) > this.held(most))) most = account;
    return most;
  }

  /** The account's open join whose last piece came longest ago, the one holding the most on a tie. */
  #stalest(account: string): OpenJoin {
    let pick: OpenJoin | null = null;
    for (const join of this.#open.get(account)!) if (pick === null || join.last < pick.last || (join.last === pick.last && join.bytes > pick.bytes)) pick = join;
    return pick!;
  }

  give(account: string, bytes: number): void {
    const held = this.held(account) - bytes;
    if (held < 0 || this.#total - bytes < 0) throw new Error("a join gave back more bytes than it took");
    if (held === 0) this.#byAccount.delete(account);
    else this.#byAccount.set(account, held);
    this.#total -= bytes;
  }
}

/** An edit whole, with the bytes its join holds until its task runs, which `release()` gives back once. */
export type Joined = { edit: EditMessage; bytes: number; release: () => void };

/**
 * What a piece comes to: the first piece kept, a first piece its subscription refused, which took nothing and which
 * `admits` already answered, a later piece kept, the edit whole once its last piece came, a piece past the join's bytes,
 * which the caller answers `busy`, a later piece of a join refused, dropped without a word, or a violation, which closes
 * the socket `4003`. Each is about the page, number and histories of the piece the caller holds.
 */
export type PieceRead =
  | { first: true }
  | { refused: true }
  | { kept: true }
  | { joined: Joined }
  | { busy: true }
  | { dropped: true }
  | { violation: string };

type Join = { page: string; n: number; m: number; of: number; next: number; histories: Readonly<Record<string, string>>; slices: string[]; bytes: number; structure: number };

/** The edit of a join that gave way, which its socket answers `busy`. */
export type GaveWay = { page: string; n: number; m: number };

/** One socket's join of an edit in pieces. */
export class EditJoin {
  readonly #account: string;
  readonly #bytes: JoinBytes;
  readonly #now: Clock;
  readonly #gaveWay: (gone: GaveWay) => void;
  readonly #admits: (first: EditPieceMessage) => boolean;
  /** The open join as the bytes know it, one for the socket's whole life, since it holds one join at a time. */
  readonly #open: OpenJoin;
  #join: Join | null = null;
  /** The edit whose later pieces are dropped: a join refused `busy`, by its subscription at its first piece, or one that gave way. */
  #dropping: { page: string; n: number; of: number } | null = null;

  /**
   * `admits` asks a first piece's subscription, which answers an edit it refuses, and `gaveWay` answers the edit of a
   * join that gave way to another's piece.
   */
  constructor(account: string, bytes: JoinBytes, opts: { now?: Clock; gaveWay?: (gone: GaveWay) => void; admits?: (first: EditPieceMessage) => boolean } = {}) {
    this.#account = account;
    this.#bytes = bytes;
    this.#now = opts.now ?? Date.now;
    this.#gaveWay = opts.gaveWay ?? (() => undefined);
    this.#admits = opts.admits ?? (() => true);
    this.#open = { account, bytes: 0, last: 0, giveWay: () => this.#giveWay() };
  }

  /** Whether a join is open, so that a whole edit arriving now would break the order of the tab's edits. */
  get open(): boolean {
    return this.#join !== null;
  }

  piece(msg: EditPieceMessage): PieceRead {
    const { page, n, m, piece, slice } = msg;
    // A tab cuts every slice but the last at the bound, so a short one only stretches a join out (OPUS-14).
    if (piece.i < piece.of - 1 && slice.length !== EDIT_SLICE_MAX) return { violation: "edit slice short of its bound" };
    const dropping = this.#dropping;
    if (dropping !== null && dropping.page === page && dropping.n === n && dropping.of === piece.of && piece.i > 0) {
      if (piece.i === piece.of - 1) this.#dropping = null;
      return { dropped: true };
    }
    this.#dropping = null;
    const bytes = Buffer.byteLength(slice);
    const structure = structureOf(slice);
    if (piece.i === 0) {
      if (this.#join !== null) return { violation: "edit pieces interleaved" };
      if (structure > STRUCTURE_MAX) return { violation: "joined edit past its structure" };
      // Its subscription is asked before any byte is taken, so an edit it refuses makes no other join give way (FABLE-16).
      if (!this.#admits(msg)) {
        this.#drop(page, n, piece.of, 0);
        return { refused: true };
      }
      this.#open.bytes = 0;
      if (!this.#bytes.take(this.#open, bytes, this.#now())) return this.#busy(page, n, piece.of, 0);
      const histories = msg.histories ?? {};
      this.#join = { page, n, m, of: piece.of, next: 1, histories, slices: [slice], bytes, structure };
      return { first: true };
    }
    const join = this.#join;
    if (join === null || join.page !== page || join.n !== n || join.m !== m || join.of !== piece.of || join.next !== piece.i) return { violation: "edit piece out of order" };
    join.structure += structure;
    if (join.structure > STRUCTURE_MAX) {
      this.abandon();
      return { violation: "joined edit past its structure" };
    }
    if (join.bytes + bytes > EDIT_JOINED_MAX || !this.#bytes.take(this.#open, bytes, this.#now())) {
      this.abandon();
      return this.#busy(page, n, piece.of, piece.i);
    }
    join.slices.push(slice);
    join.bytes += bytes;
    join.next++;
    if (join.next < join.of) return { kept: true };
    this.#join = null;
    this.#bytes.closed(this.#open);
    return this.#whole(join);
  }

  /** Gives back what the open join holds, as when its socket closes. */
  abandon(): void {
    const join = this.#join;
    if (join === null) return;
    this.#join = null;
    this.#bytes.closed(this.#open);
    this.#bytes.give(this.#account, join.bytes);
  }

  /** The open join gives way to another's piece: it goes, its later pieces are dropped, and its socket answers its edit. */
  #giveWay(): void {
    const join = this.#join;
    if (join === null) return;
    this.abandon();
    this.#dropping = { page: join.page, n: join.n, of: join.of };
    this.#gaveWay({ page: join.page, n: join.n, m: join.m });
  }

  /** `busy` for the piece at `at`, the edit's later pieces dropped. */
  #busy(page: string, n: number, of: number, at: number): PieceRead {
    this.#drop(page, n, of, at);
    return { busy: true };
  }

  /** Drops the pieces of the edit after the one at `at`. */
  #drop(page: string, n: number, of: number, at: number): void {
    if (at < of - 1) this.#dropping = { page, n, of };
  }

  #whole(join: Join): PieceRead {
    // `release` outlives the join while its edit waits for its task, so it keeps the count alone: holding the join would
    // keep its slices beside the parsed edit, twice the bytes the joins counted (FABLE-4).
    const { bytes } = join;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#bytes.give(this.#account, bytes);
    };
    const refused = (violation: string): PieceRead => {
      release();
      return { violation };
    };
    const text = join.slices.join("");
    join.slices.length = 0;
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return refused("joined edit not json");
    }
    const parsed = EditMessage.safeParse(json);
    if (!parsed.success) return refused("joined edit not an edit");
    const edit = parsed.data;
    // The first piece named each part's history, which its subscription was checked against before anything was kept.
    const named = Object.keys(join.histories).length === edit.parts.length && edit.parts.every((p) => join.histories[p.doc] === p.history);
    if (edit.page !== join.page || edit.n !== join.n || edit.m !== join.m || !named) return refused("joined edit unlike its pieces");
    return { joined: { edit, bytes, release } };
  }
}
