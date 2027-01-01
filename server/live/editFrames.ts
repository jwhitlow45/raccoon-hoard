import { SECRETS_MAX } from "#shared/editor/check.ts";
import { DOCS_A_PAGE, EDIT_BOUNDS, EDIT_JOINED_MAX, EditMessage, STREAMS_MAX, type EditPieceMessage } from "#shared/live/messages.ts";

/**
 * An edit as the socket reads it (docs/design/m5-coediting.md, sections 5.5 and 5.6, Appendix A): its lists counted
 * before the message is parsed, and an edit past one frame joined from its pieces.
 *
 * zod reads every entry of a record or an array before it looks at the count, so a frame of thousands of one-letter
 * keys would cost the thread a check and an issue for each before its bound refused it. Each list a client names is
 * counted here first, in a plain loop, and a message past one closes the socket `4003` without zod ever running over
 * it.
 *
 * A join holds the slices of one edit until its last piece: one join a socket, at most 8 MiB joined, 8 MiB joining an
 * account and 32 MiB across the server, past which the piece answers `busy`. An edit within one frame never joins, so
 * these bounds never meet it. A joined edit's bytes count until its task runs, never against the waiting input (section
 * 7, An edit in pieces).
 */

/** The bytes one account may hold in joins, and the server. */
export const JOINING = { account: EDIT_JOINED_MAX, server: 32 * 1024 * 1024 } as const;

/** The most entries a list of the client's may hold: the bound of the schema that reads it after the count. */
const LISTS = {
  links: EDIT_BOUNDS.links,
  docs: DOCS_A_PAGE,
  add: EDIT_BOUNDS.add,
  delete: EDIT_BOUNDS.delete,
  move: EDIT_BOUNDS.move,
  order: SECRETS_MAX,
} as const;

/** Whether `value` is an object with more own keys than `max`. */
function keysPast(value: unknown, max: number): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  let n = 0;
  for (const key in value) {
    if (Object.hasOwn(value, key) && ++n > max) return true;
  }
  return false;
}

function arrayPast(value: unknown, max: number): boolean {
  return Array.isArray(value) && value.length > max;
}

/**
 * Whether a parsed frame holds a list past its bound: an edit's `links`, `base`, `own`, `parts` and `streams`, its secrets' `add`,
 * `delete` and `move` and each one's `order`, a piece's `histories`, and an open's `have`. A value of the wrong kind
 * passes here, and the schema refuses it after.
 */
export function listsPast(json: unknown): boolean {
  if (typeof json !== "object" || json === null) return false;
  const msg = json as Record<string, unknown>;
  if (msg.t === "open") return keysPast(msg.have, LISTS.docs);
  if (msg.t !== "edit") return false;
  if (keysPast(msg.histories, LISTS.docs) || keysPast(msg.links, LISTS.links) || keysPast(msg.base, LISTS.docs) || keysPast(msg.own, LISTS.docs)) return true;
  if (arrayPast(msg.parts, LISTS.docs) || arrayPast(msg.streams, STREAMS_MAX)) return true;
  const secrets = msg.secrets;
  if (typeof secrets !== "object" || secrets === null) return false;
  const { add, delete: deleted, move } = secrets as Record<string, unknown>;
  if (arrayPast(add, LISTS.add) || arrayPast(deleted, LISTS.delete) || arrayPast(move, LISTS.move)) return true;
  const ordersPast = (list: unknown) => Array.isArray(list) && list.some((entry: unknown) => typeof entry === "object" && entry !== null && arrayPast((entry as Record<string, unknown>).order, LISTS.order));
  return ordersPast(add) || ordersPast(move);
}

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
    if (listsPast(json)) return refused("joined edit past a list's bound");
    const parsed = EditMessage.safeParse(json);
    if (!parsed.success) return refused("joined edit not an edit");
    const edit = parsed.data;
    // The first piece named each part's history, which its subscription was checked against before anything was kept.
    const named = Object.keys(join.histories).length === edit.parts.length && edit.parts.every((p) => join.histories[p.doc] === p.history);
    if (edit.page !== join.page || edit.n !== join.n || edit.m !== join.m || !named) return refused("joined edit unlike its pieces");
    return { joined: { edit, bytes: join.bytes, release } };
  }
}
