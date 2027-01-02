import { EDIT_JOINED_MAX, EditMessage, type EditPieceMessage } from "#shared/live/messages.ts";

/**
 * An edit past one frame, joined from its pieces (docs/design/m5-coediting.md, section 5.6, Appendix A). Each list its
 * joined JSON names is counted by the schema before any entry is read (`counted()` in shared/live/messages.ts).
 *
 * A join holds the slices of one edit until its last piece: one join a socket, at most 8 MiB joined, 8 MiB joining an
 * account and 32 MiB across the server, past which the piece answers `busy`. An edit within one frame never joins, so
 * these bounds never meet it. A joined edit's bytes count until its task runs, never against the waiting input (section
 * 7, An edit in pieces).
 */

/** The bytes one account may hold in joins, and the server. */
export const JOINING = { account: EDIT_JOINED_MAX, server: 32 * 1024 * 1024 } as const;

/** The bytes every socket's joins hold, by account and across the server. */
export class JoinBytes {
  readonly limits: { account: number; server: number };
  readonly #byAccount = new Map<string, number>();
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

  /** Takes `bytes` for the account, or answers false past its bound or the server's, taking nothing. */
  take(account: string, bytes: number): boolean {
    const held = this.held(account);
    if (held + bytes > this.limits.account || this.#total + bytes > this.limits.server) return false;
    this.#byAccount.set(account, held + bytes);
    this.#total += bytes;
    return true;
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
 * What a piece comes to: the first piece, whose subscription the caller checks before anything more is kept, a piece
 * kept, the edit whole once its last piece came, a piece past the join's bytes answering `busy`, a later piece of a
 * join refused, dropped without a word, or a violation, which closes the socket `4003`.
 */
export type PieceRead =
  | { first: { page: string; n: number; m: number; histories: Readonly<Record<string, string>> } }
  | { kept: true }
  | { joined: Joined }
  | { busy: { page: string; n: number } }
  | { dropped: true }
  | { violation: string };

type Join = { page: string; n: number; m: number; of: number; next: number; histories: Readonly<Record<string, string>>; slices: string[]; bytes: number };

/** One socket's join of an edit in pieces. */
export class EditJoin {
  readonly #account: string;
  readonly #bytes: JoinBytes;
  #join: Join | null = null;
  /** The edit whose later pieces are dropped: a join refused `busy`, or by its subscription at its first piece. */
  #dropping: { page: string; n: number; of: number } | null = null;

  constructor(account: string, bytes: JoinBytes) {
    this.#account = account;
    this.#bytes = bytes;
  }

  /** Whether a join is open, so that a whole edit arriving now would break the order of the tab's edits. */
  get open(): boolean {
    return this.#join !== null;
  }

  piece(msg: EditPieceMessage): PieceRead {
    const { page, n, m, piece, slice } = msg;
    const dropping = this.#dropping;
    if (dropping !== null && dropping.page === page && dropping.n === n && dropping.of === piece.of && piece.i > 0) {
      if (piece.i === piece.of - 1) this.#dropping = null;
      return { dropped: true };
    }
    this.#dropping = null;
    const bytes = Buffer.byteLength(slice);
    if (piece.i === 0) {
      if (this.#join !== null) return { violation: "edit pieces interleaved" };
      if (!this.#bytes.take(this.#account, bytes)) return this.#busy(page, n, piece.of, 0);
      const histories = msg.histories ?? {};
      this.#join = { page, n, m, of: piece.of, next: 1, histories, slices: [slice], bytes };
      return { first: { page, n, m, histories } };
    }
    const join = this.#join;
    if (join === null || join.page !== page || join.n !== n || join.m !== m || join.of !== piece.of || join.next !== piece.i) return { violation: "edit piece out of order" };
    if (join.bytes + bytes > EDIT_JOINED_MAX || !this.#bytes.take(this.#account, bytes)) {
      this.abandon();
      return this.#busy(page, n, piece.of, piece.i);
    }
    join.slices.push(slice);
    join.bytes += bytes;
    join.next++;
    if (join.next < join.of) return { kept: true };
    this.#join = null;
    return this.#whole(join);
  }

  /** Drops the open join, its subscription having refused its first piece, and its later pieces with it. */
  refuse(): void {
    const join = this.#join;
    if (join === null) return;
    this.abandon();
    this.#dropping = { page: join.page, n: join.n, of: join.of };
  }

  /** Gives back what the open join holds, as when its socket closes. */
  abandon(): void {
    const join = this.#join;
    if (join === null) return;
    this.#join = null;
    this.#bytes.give(this.#account, join.bytes);
  }

  /** `busy` for the piece at `at`, the edit's later pieces dropped. */
  #busy(page: string, n: number, of: number, at: number): PieceRead {
    if (at < of - 1) this.#dropping = { page, n, of };
    return { busy: { page, n } };
  }

  #whole(join: Join): PieceRead {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.#bytes.give(this.#account, join.bytes);
    };
    const refused = (violation: string): PieceRead => {
      release();
      return { violation };
    };
    let json: unknown;
    try {
      json = JSON.parse(join.slices.join(""));
    } catch {
      return refused("joined edit not json");
    }
    const parsed = EditMessage.safeParse(json);
    if (!parsed.success) return refused("joined edit not an edit");
    const edit = parsed.data;
    // The first piece named each part's history, which its subscription was checked against before anything was kept.
    const named = Object.keys(join.histories).length === edit.parts.length && edit.parts.every((p) => join.histories[p.doc] === p.history);
    if (edit.page !== join.page || edit.n !== join.n || edit.m !== join.m || !named) return refused("joined edit unlike its pieces");
    return { joined: { edit, bytes: join.bytes, release } };
  }
}
