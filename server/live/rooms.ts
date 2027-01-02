import type pg from "pg";
import * as Y from "yjs";
import { liveDoc } from "#shared/live/liveDoc.ts";
import type { LiveDocState, UnstoredWhy } from "#shared/live/messages.ts";
import { asOneRequest, CheckoutTimeout, CommitOutcomeUnknown } from "../auth/tx.ts";
import { lockCampaignShared, withScope } from "../campaigns/scope.ts";
import { PoolBusy } from "../db.ts";
import { projectDocuments, type StoredDocument } from "../pages/project.ts";
import { anchorsIn, BODY_FRAGMENT, documentHolds, drawClient, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { convertPart } from "./bounds.ts";
import { buildAgain, compactedAnchors, countHistory, exactCount, jsonBytesOf, pastBound, shrinks, type Compacted, type HistoryCount, type HistoryRead, type Weighed } from "./compact.ts";
import { APPLY_CPU_MS, ApplyPastClock, boundedApply, CONFLICT_STEPS, ConflictsPastBound } from "./conflicts.ts";
import { handleKinds, type UnstoredHandle } from "./corrections.ts";
import { SYSTEM, type Executors } from "./executor.ts";
import { heldStructs } from "./scratch.ts";

/**
 * Rooms (docs/design/m5-coediting.md, sections 1, 5.3 and 5.8, Appendix
 * J): one for each page a writer has open, holding its decoded documents,
 * the body's and each secret's, each with its history and the state
 * vector of what is stored. A writer's open loads the room, on the
 * executor in its own task, under the writer's scope, never a preview's,
 * whose write policies read the actor alone (PREVIEW-WRITE-POLICIES).
 *
 * The load takes each document by Appendix J's rule, in one transaction
 * that takes the campaign's lock in shared mode and holds the page's row,
 * as a save does: a state with a history as stored, and a document with no
 * state, a state with no history, as 4c's saves and Duplicate left one, or
 * one the counting step marked unreadable, built from its JSON under a new
 * history and a client drawn at random for that build, stored at once with
 * its count as its build count (ROOMS-FABLE-11). A stored state that
 * decodes and holds other text than its JSON, read back through the
 * editor's schema, is built again the same way, since the JSON is the
 * record, with the line `document state differs from its JSON` at warn
 * naming the page, and the secret, by ID, with the code `differs`. A body
 * built again gets each secret's anchor built again from its `at`. The
 * unreadable bytes go only in the statement that stores the build, and a
 * JSON that cannot be built overwrites nothing: the page stays readable as
 * it is over HTTP, the open answers `busy`, and the line
 * `document unbuildable` names the page, and the secret, by ID, with its
 * code (D-261225-7). A build's bytes are counted in the page's
 * `text_bytes` and never refused, since a build changes no JSON.
 *
 * Only a DM writes a page that holds secrets, and a DM reads every
 * secret, so a writer's load holds every document of its page.
 *
 * A room stores what its accepted edits changed, each document on its
 * own timer (section 5.8), through the `store` it is given, which part
 * C's last piece feeds with edits. It unloads on the system's own turn 60
 * seconds after its last subscription in edit mode closes and 10 minutes
 * after it loaded or last accepted an edit, storing first, at shutdown,
 * storing first, at a store an archive or a trash ended, at one that found
 * another revision, when a write outside it gave one of its documents another
 * history, which server/live/pages.ts finds at each recheck and follows
 * with a load of its own (section 6, rule 3), and when a recheck covering
 * it failed to read or its write's outcome stayed unknown, since that
 * write may have changed what it holds (ROOMS-OPUS-2).
 *
 * Each document's history is counted toward its compaction bound, read at
 * the load, raised by each change of the document and read exactly at each
 * store (D-261222-149, D-261222-40, server/live/compact.ts). A timed store,
 * the retry's, an unload's or a hold's, and the compaction the edit's
 * wiring asks for after an edit, write a document they find past its bound
 * built again from its own JSON, under a new history, and the room takes
 * that document only once the store commits, so a store refused or failed
 * changes nothing in the room and the next store compacts again
 * (D-261225-53). A store an edit waits for (`storeFirst()`) builds nothing,
 * and the wiring's compaction after it covers its documents.
 */

/**
 * A room's document: its decoded state, its history, the state vector of what is stored, its history's count toward
 * its compaction bound, which a load gives and `countFor()` reads from the document where none was given, whether
 * the room built it from its JSON, at the load or a compaction, which a scratch applies with no clock while the count
 * has taken no change since (D-261225-38), and its `secret_rev`, the revision of the store whose secret action last
 * took blocks from it, which a copy's edit is checked against (D-261222-159).
 */
export type RoomDoc = { ydoc: Y.Doc; history: string; storedSv: Uint8Array; count?: HistoryCount; built?: boolean; secretRev?: number };

/**
 * A room document's count (server/live/compact.ts), read from the document where it has none yet: a secret an edit
 * added, whose history begins with the state the room first held, and a document a test built by hand. The count
 * begins there, so every later change counts. A subscription keeps the count's changes it was last brought up to
 * (server/live/pages.ts), so a compaction's `reset` knows whether it was sent every change the document holds. Null
 * for a document that does not convert, which a room never holds.
 */
export function countFor(doc: RoomDoc): HistoryCount | null {
  if (doc.count !== undefined) return doc.count;
  const read = exactCount(doc.ydoc, heldStructs(doc.ydoc));
  return read === null ? null : (doc.count = countHistory(doc.ydoc, read.count));
}

/** A secret's document, with its anchor into the body and its place among the secrets at the anchor's index, as the room holds them. */
export type RoomSecret = RoomDoc & { anchor: Uint8Array; place: number };

/** A handle an accepted edit added or a correction renewed that no store has written, as a room keeps it (section 5.7). */
export type RoomHandle = UnstoredHandle & {
  /** Its target, null for a renewed handle whose old row's page is gone. */
  target: string | null;
  /** Whether a correction renewed it, so its store passes it in `renewed` and not as a new link. */
  renewed: boolean;
  /**
   * The account whose edit set its target, which an edit that sets or changes the target sets anew. A store another
   * account runs reads the target under this one's scope where the save refuses it (STORE-OPUS-16). Null for a handle
   * a deletion keeps (`rowsKept()` in server/live/stores.ts), which is renewed and so never refused for its reader.
   */
  account: string | null;
};

export type Room = {
  readonly campaign: string;
  readonly page: string;
  /** The account whose open loaded it, under whose scope a recheck reads its histories when no one edits it. */
  readonly loader: string;
  /**
   * The client the room writes its own corrections as, drawn anew at each
   * load, so two loads never write one client's clocks twice (section 5.7).
   */
  readonly client: number;
  /** The page's owner, null for a DM page, which decides who its last store may run as (section 2). */
  readonly owner: string | null;
  readonly body: RoomDoc;
  /** Every secret of the page, by ID, in page order. */
  readonly secrets: Map<string, RoomSecret>;
  /** Handles accepted edits added or corrections renewed that no store has written, until one does or the room unloads (section 5.7). */
  readonly handles: Map<string, RoomHandle>;
  /**
   * The IDs of the page's deleted secrets: each in `page_deleted_secrets` with no secret of that ID stored on the page,
   * read at the load, and each a store of this room deleted since. A stored secret wins, so a secret a save from
   * milestone 4c put back under a deleted ID is not refused at every edit (D-261222-18).
   */
  readonly deleted: Set<string>;
};

/**
 * What the database held of a room's page when the room last loaded or stored (STORE-FABLE-6): each stored
 * document's history, and each stored secret's anchor, its index among the body's blocks and its place there, as the
 * load read them or the store wrote or kept them, never as the room holds them since. A recheck compares what it reads
 * with this, so it asks only whether somebody else wrote since: a secret an edit added or moved that no store has
 * written is in neither. Also the handles each stored secret's JSON holds, for which a store waits (STORE-OPUS-3).
 */
export type StoredPage = { histories: Map<string, string>; secrets: Map<string, { anchor: Uint8Array; at: number; place: number }>; handles: Map<string, ReadonlySet<string>> };

/** Each secret's anchor, its index among the body's blocks and its place among the secrets at that index, by ID. */
export type SecretPlaces = ReadonlyMap<string, { anchor: Uint8Array; at: number; place: number }>;

/**
 * What a load answers: the room, with the documents it built, each under a
 * new history, `body` or a secret's ID, or `gone` for a page its loader may
 * not read, or `busy`. An open of a room already loaded changes nothing.
 */
/**
 * A room an open took, with the page's revision its load read, or null for a room loaded before the open, and what the
 * database held of its page then, which a load from the database always gives.
 */
export type Loaded = { room: Room; changed: Set<string>; rev: number | null; stored?: StoredPage } | { refused: "gone" | "busy" };

export type RoomLoad = (campaign: string, account: string, page: string) => Promise<Loaded>;

export type RoomLog = { info?(fields: Record<string, unknown>, msg: string): void; warn(fields: Record<string, unknown>, msg: string): void; error(fields: Record<string, unknown>, msg: string): void };

/**
 * A store a room asks for (section 5.8): the documents it writes, each
 * one's last accepted change time, the accounts whose accepted edits it
 * holds, newest first, and the page's revision the room last loaded or
 * stored, which guards it. `changes` gives the last change no store wrote
 * of every document the room holds unstored, those outside the store too,
 * which a secret the store places takes (STORE-FABLE-13). `moves` gives
 * the last move no store wrote of each secret the room holds one of, an
 * edit stored first's own moves among them, which alone decide which
 * written secrets a store that leaves the body as stored places anew and
 * which time stamps a pair a move swapped (STORE-FABLE-15, STORE-OPUS-17).
 * `first` is the edit of a store an edit waits for, whose scratches it
 * writes in place of the room's documents.
 */
export type StoreAsk = {
  room: Room;
  rev: number;
  docs: ReadonlySet<string>;
  times: ReadonlyMap<string, string>;
  changes: ReadonlyMap<string, string>;
  moves: ReadonlyMap<string, string>;
  authors: readonly string[];
  first?: StoreFirst;
  /** The documents it writes built again from their own JSON, in place of the room's (`Rooms.#compactions()`). */
  compacted?: Compactions;
};

/**
 * The documents a store writes built again from their own JSON, each under a new history with its build count, and
 * with the body the anchor of every secret of the room into the body built again, at the index it had (section 7,
 * D-261222-149). The store writes them in place of the room's documents, and the room takes them once it commits.
 */
export type Compactions = { docs: ReadonlyMap<string, Compacted>; anchors: ReadonlyMap<string, Uint8Array> | null };

/**
 * A document's count as a store wrote it, exact: its JSON's bytes and its state's, and the build count where the state
 * it wrote began a history, a secret's first or a build's, which is that state's own struct count (D-261222-40).
 */
export type StoredCount = { json: number; bytes: number; build?: number };

/**
 * An edit the room stores before it takes it (section 5.5, Appendix L
 * step 8): a secret action (D-261222-17), another edit with an `add`, or
 * one that adds or removes a top-level block of the body (D-261222-24).
 * Its store writes the edit's scratches in place of the room's documents,
 * each secret the edit moves as the room holds it, and each secret that
 * joins them for a handle it shares with one (`#join()`), and nothing else
 * of the room, so each document the edit leaves keeps its own timer.
 */
export type StoreFirst = {
  edit: Accepted;
  /** The edit's collected scratches by document: each document it changes, each secret it adds among them. */
  scratches: ReadonlyMap<string, Y.Doc>;
  /**
   * Every secret the page holds after the edit, with its anchor into the body and its place among the secrets at the
   * anchor's index, as the room will hold them. A secret of the room it leaves out is one the edit deletes.
   */
  places: ReadonlyMap<string, { anchor: Uint8Array; place: number }>;
  /** Each secret the edit adds, with the history the room gives it. */
  histories: ReadonlyMap<string, string>;
  /** Each document the edit took blocks from, whose `secret_rev` the store's transaction sets to its revision (D-261222-159). */
  took: ReadonlySet<string>;
  /** The handles the edit added or its corrections renewed, which the room holds only once it takes the edit unstored. */
  handles: ReadonlyMap<string, RoomHandle>;
  /** A secret action, which every refusal refuses, and not another edit, which a refusal for room leaves unstored. */
  action: boolean;
};

/**
 * How a store ended: stored at a revision, with each document's state
 * vector as written and each secret's anchor, index and place as the
 * store wrote or kept it. Refused by a bound while its writers may still write,
 * which keeps the edits and tries again. Ended by an archive, a trash or
 * no writer left, with the refusal of the last try as a DM where one was
 * made (D-261222-19), after which the room unloads. Or another revision
 * found, after which the room unloads and its page loads again.
 */
export type StoreOutcome =
  | { stored: number; svs: ReadonlyMap<string, Uint8Array>; places?: SecretPlaces; counts?: ReadonlyMap<string, StoredCount> }
  | { refused: UnstoredWhy; dead?: ReadonlySet<string> }
  | FirstRefusal
  | { ended: "campaign_archived" | "page_in_trash" }
  | { ended: "no_writer"; why?: UnstoredWhy }
  | { changed: true };

/**
 * A refusal only a store an edit waits for answers: the campaign's cap on
 * secrets, as a save's `409` has it, and an edit whose account no longer
 * writes the page by the time its store holds the campaign's lock.
 */
export type FirstRefusal = { refused: "secret_limit"; max: number } | { refused: "read_only" };

/**
 * How an edit stored first ended (Appendix L step 8, Appendix B): stored
 * at a revision and taken, which relays it with that revision for
 * writers. An edit that is no secret action taken unstored after a
 * refusal for room, relayed as any edit is (D-261222-140). Refused with the
 * store's reason, nothing taken. Another revision found, or a COMMIT whose
 * answer was lost, after which the page loaded again and the edit is
 * answered `stale` with `waiting`. Or the room gone before the edit could
 * be taken, which is never answered `accepted`.
 */
export type FirstOutcome =
  | { stored: number }
  | { unstored: UnstoredWhy }
  | { refused: UnstoredWhy | "read_only" | "campaign_archived" | "page_in_trash" }
  | { refused: "secret_limit"; max: number }
  | { changed: true }
  | { unloaded: true };

export type RoomStore = (ask: StoreAsk) => Promise<StoreOutcome>;

/**
 * The key of a tab's watermark, its account and its tab: a tab ID is its own client's choice, so two accounts may name
 * one, and neither may hear the other's edit number (STORE-FABLE-10). An account ID holds no space.
 */
export function markOf(account: string, tab: string): string {
  return `${account} ${tab}`;
}

/** What a room's stores tell its page's subscriptions, which server/live/pages.ts sends (section 5.8, Appendix A). */
export type RoomTold = {
  /** A store committed: its revision, each document it wrote with its state vector, and each tab's highest accepted edit number, by `markOf()`. */
  stored(room: Room, rev: number, docs: ReadonlyMap<string, Uint8Array>, marks: ReadonlyMap<string, number>): void;
  /** A document's store was refused, once for each new reason, until a store writes it. */
  unstored(room: Room, doc: string, why: UnstoredWhy): void;
  /**
   * The room unloaded holding changes no store holds, in these documents, after it took them out of the registry.
   * Answers how many subscriptions it closed.
   */
  lost(room: Room, docs: ReadonlySet<string>): number;
  /**
   * A store found another revision: the room is out of the registry, with what no store holds in `docs`, and its page
   * loads again, in the store's own task, so no edit or open falls between the two.
   */
  changed(room: Room, docs: ReadonlySet<string>): Promise<void>;
  /**
   * A store committed documents built again, which the room now holds under their new histories: each with the history
   * the room held before and its count as it stood, in the store's own task, before its `stored`.
   */
  compacted(room: Room, was: ReadonlyMap<string, { history: string; count: HistoryCount | null }>): void;
  /** A load registered the page's room, in the load's own task, before any open or edit meets it. */
  loaded(room: Room): void;
  /** The tabs, by `markOf()`, with a socket that holds the page, whose marks a room keeps while nothing is unstored. */
  tabs?: (room: Room) => ReadonlySet<string>;
};

/**
 * Why a room unloaded, as `live store unloaded` names it (Appendix D): the last try's refusal or `no_writer` when no
 * writer was left for its store (D-261222-19), its own timers, the shutdown, an archive or a trash, a write outside it
 * that gave one of its documents another history or moved a secret, or a recheck whose read failed or whose write's
 * outcome stayed unknown.
 */
export type UnloadWhy = UnstoredWhy | "no_writer" | "left" | "idle" | "shutdown" | "archived" | "trashed" | "rewritten" | "unknown";

export type RoomsDeps = {
  load: RoomLoad;
  executors: Executors;
  log: RoomLog;
  /** Absent, nothing a room holds is stored, as before edits reach rooms. */
  store?: RoomStore;
  told?: RoomTold;
  /** 60 seconds after the last subscription in edit mode closes. */
  leftMs?: number;
  /** 10 minutes after the load or the last accepted edit. */
  idleMs?: number;
  /** A document stores 1 second after its own last accepted edit. */
  quietMs?: number;
  /** And at most 5 seconds after its own first unstored one. */
  firstMs?: number;
  /** A refused or failed store tries again after 5 seconds, doubling up to `RETRY_MAX_MS`. */
  retryMs?: number;
  /** The client of a compaction's build, drawn at random by default (D-261222-152). */
  draw?: () => number;
};

export const ROOM_LEFT_MS = 60_000;
export const STORE_QUIET_MS = 1_000;
export const STORE_FIRST_MS = 5_000;
export const STORE_RETRY_MS = 5_000;
export const STORE_RETRY_MAX_MS = 60_000;

/** How often a page whose JSON cannot be built writes its error line again, while its tabs retry the open. */
export const UNBUILDABLE_LOG_MS = 600_000;

/** The pages whose last line the load keeps the time of, past which it forgets the oldest, so the map stays small. */
const UNBUILDABLE_KEPT = 1_000;
export const ROOM_IDLE_MS = 600_000;

/** A document's changes no store holds yet (section 5.8). */
type Unstored = {
  /** When the first accepted edit no store holds arrived, by the room's clock, and the last. */
  first: number;
  last: number;
  /** The last accepted change's time, `clock_timestamp()` in its edit's task, which the store moves `updated_at` toward. */
  changedAt: string;
  /**
   * A secret's last accepted move's time until a store writes its place, its own store or the body's. Only a move
   * changes a secret's order against another's, so typing in a moved secret moves this time no more (STORE-FABLE-15,
   * STORE-OPUS-17).
   */
  movedAt: string | null;
  /** The accounts whose accepted edits changed it, by the order of their last. */
  authors: Map<string, number>;
  /** The last store's refusal, until a store writes it. A refused document tries again on the room's retry alone. */
  refused: UnstoredWhy | null;
  /**
   * Whether its last store was refused or threw, so it tries again on the room's retry alone, never on a timer an edit
   * sets, until a store writes it: a store that fails at every try waits as long as a refused one (STORE-FABLE-2).
   */
  retries: boolean;
  /** The stores refused since one last wrote it, which `live store unstored` counts. */
  tries: number;
  timer: ReturnType<typeof setTimeout> | null;
};

type Held = {
  room: Room;
  left: ReturnType<typeof setTimeout> | null;
  idle: ReturnType<typeof setTimeout>;
  /** The page's revision the room loaded or last stored. */
  rev: number;
  unstored: Map<string, Unstored>;
  /** Each tab's highest accepted edit number, by `markOf()`. */
  marks: Map<string, number>;
  /** The wait before the next try after a refused or failed store, 0 while none failed. */
  retry: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /** When the retry timer comes due, by the room's clock, while one is set. */
  retryAt: number;
  /** The secrets placed beside a block no store holds yet, whose stores wait for the body's (M5-ANCHOR-UNSTORED). */
  waiting: Set<string>;
  /** What the database held of the page when the room last loaded or stored. */
  stored: StoredPage;
};

/**
 * An edit the room applied, as its task tells the room: the account and
 * the tab that sent it, the edit's number, its time from
 * `clock_timestamp()`, and each document it changed, `urgent` where it
 * added links or images, which store at once, `moved` for a secret its
 * `move` list names, since a secret it types in and moves has a scratch
 * like one it only types in.
 */
export type Accepted = { account: string; tab: string; n: number; at: string; docs: ReadonlyMap<string, { urgent: boolean; moved?: boolean }> };

export class Rooms {
  readonly #d: RoomsDeps;
  readonly #rooms = new Map<string, Held>();
  #stopped = false;
  /** Orders accepted edits, so a store runs as the account of the newest one it holds. */
  #seq = 0;

  constructor(deps: RoomsDeps) {
    this.#d = deps;
  }

  get(campaign: string, page: string): Room | null {
    return this.#rooms.get(key(campaign, page))?.room ?? null;
  }

  /** Each document of the page's room whose store was refused, with the last refusal, until a store writes it. */
  refused(campaign: string, page: string): Map<string, UnstoredWhy> {
    const out = new Map<string, UnstoredWhy>();
    for (const [doc, u] of this.#rooms.get(key(campaign, page))?.unstored ?? []) if (u.refused !== null) out.set(doc, u.refused);
    return out;
  }

  /** The campaign's rooms, or the one of its page. */
  list(campaign: string, page: string | null): Room[] {
    return [...this.#rooms.values()].map((h) => h.room).filter((room) => room.campaign === campaign && (page === null || room.page === page));
  }

  /** The rooms loaded, for the tests. */
  get size(): number {
    return this.#rooms.size;
  }

  /** The documents of the room with changes no store holds, for the tests and the subscriptions an unload closes. */
  unstoredOf(room: Room): Set<string> {
    const held = this.#rooms.get(key(room.campaign, room.page));
    return held?.room === room ? new Set(held.unstored.keys()) : new Set();
  }

  /** The page's room, loaded by `account` when none is, on the executor in the open's own task. */
  async open(campaign: string, account: string, page: string): Promise<Loaded> {
    const held = this.#rooms.get(key(campaign, page));
    if (held) {
      this.#writing(held);
      return { room: held.room, changed: new Set(), rev: null };
    }
    if (this.#stopped) return { refused: "busy" };
    const loaded = await this.#d.load(campaign, account, page);
    if ("refused" in loaded) return loaded;
    // A shutdown during the load finds no room to drop, so the load's documents go here (ROOMS-ASTRA-04, ROOMS-OPUS-9).
    if (this.#stopped) {
      loaded.room.body.ydoc.destroy();
      for (const doc of loaded.room.secrets.values()) doc.ydoc.destroy();
      return { refused: "busy" };
    }
    // Another load cannot have landed meanwhile: both run on the campaign's executor, one task at a time.
    const fresh: Held = { room: loaded.room, left: null, idle: setTimeout(() => undefined, 0), rev: loaded.rev ?? 0, unstored: new Map(), marks: new Map(), retry: 0, retryTimer: null, retryAt: 0, waiting: new Set(), stored: loaded.stored ?? storedOf(loaded.room) };
    clearTimeout(fresh.idle);
    fresh.idle = this.#idleTimer(fresh);
    this.#rooms.set(key(campaign, page), fresh);
    this.#d.told?.loaded(loaded.room);
    return loaded;
  }

  /**
   * Drops the mark of each tab no socket holds the page with, once a store leaves nothing unstored, before its `stored`,
   * which reaches only the sockets on the page, and a tab that opens the page again learns what is stored from its
   * `opened`. So the marks, which each store copies whole, hold only the tabs on the page and those with edits no store
   * took yet (FABLE-14).
   */
  #forgetTabs(held: Held): void {
    if (held.unstored.size > 0) return;
    const holding = this.#d.told?.tabs?.(held.room);
    if (holding === undefined) return;
    for (const mark of [...held.marks.keys()]) if (!holding.has(mark)) held.marks.delete(mark);
  }

  /**
   * An edit the room applied, in that edit's task on the campaign's
   * executor (section 5.8). Each document it changed stores 1 second after
   * its own last accepted edit, at most 5 seconds after its own first
   * unstored one, and at once for one that added links or images. A
   * document whose last store was refused or threw waits for the room's
   * retry, so a full disk or a database away is not tried at every edit
   * (STORE-FABLE-2). The room's idle timer starts
   * again. During a shutdown the edit is recorded as unstored all the
   * same, with no timer, so the shutdown's store, which runs after it on
   * the executor, takes it (EDIT-OPUS-26).
   *
   * Answers whether the room still holds the edit. An edit it answers
   * false for, as one whose room went before its task started, is never
   * answered `accepted`, so the tab keeps its changes and its device copy
   * (LIVE-ASTRA-16).
   */
  accepted(room: Room, edit: Accepted): boolean {
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room) return false;
    const now = Date.now();
    const seq = ++this.#seq;
    // An edit that changes nothing where nothing is unstored was answered stored already, and its mark would wait for a
    // store that drops it, which no such edit brings (SOCKET-ASTRA-05).
    if (edit.docs.size > 0 || held.unstored.size > 0) {
      const mark = markOf(edit.account, edit.tab);
      held.marks.set(mark, Math.max(held.marks.get(mark) ?? 0, edit.n));
    }
    this.#active(held);
    for (const [doc, { urgent, moved }] of edit.docs) {
      let u = held.unstored.get(doc);
      if (!u) held.unstored.set(doc, (u = { first: now, last: now, changedAt: edit.at, movedAt: null, authors: new Map(), refused: null, retries: false, tries: 0, timer: null }));
      u.last = now;
      u.changedAt = edit.at;
      if (moved === true) u.movedAt = edit.at;
      u.authors.set(edit.account, seq);
      if (u.retries || this.#stopped) continue;
      if (u.timer !== null) clearTimeout(u.timer);
      const due = urgent ? 0 : Math.max(0, Math.min(u.last + (this.#d.quietMs ?? STORE_QUIET_MS), u.first + (this.#d.firstMs ?? STORE_FIRST_MS)) - now);
      const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
        if (u.timer === timer) u.timer = null;
        this.#storeLater(held, new Set([doc]));
      }, due);
      timer.unref();
      u.timer = timer;
    }
    return true;
  }

  /**
   * The reason an edit that writes into `docs` is refused, nothing taken (D-261225-53, D-261225-58): one of them whose
   * store was refused for room is past twice its own bound by the room's count, and the edit does not make its text
   * smaller (`shrinks()`). A store refused changes nothing in the room, so without this a room whose store is refused
   * for room would hold a history growing without end, which no compaction can shorten until a store stands. Once room
   * frees, the retry compacts the document before it stores (section 5.8). An edit that cuts the text is the writer's
   * own way out, and it passes. Null for any other state, where the edit's check goes on. The count's JSON bytes move
   * only at a read, so a paste that grew the JSON would read as a history past its bound: the room's document is read
   * exactly before an edit is refused, once for each state of it, so a tab that keeps sending costs no conversion of
   * the room's document each time.
   *
   * Each of `docs` is a document the edit writes into, once it is checked and corrected, with the reach of the room's
   * document measured after the room's last change and the edit's result weighed after the corrections and before
   * `collect()`. The room counts its own document's structs. A secret that is only moved, or one the edit deletes, is
   * not asked.
   */
  grownRefused(room: Room, docs: Iterable<{ doc: string; reach: number; edit: Weighed }>): UnstoredWhy | null {
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room) return null;
    for (const { doc, reach, edit } of docs) {
      const why = held.unstored.get(doc)?.refused ?? null;
      const roomDoc = docOf(room, doc);
      const count = why === null || roomDoc === undefined ? null : countFor(roomDoc);
      if (why === null || roomDoc === undefined || count === null || shrinks({ reach, structs: heldStructs(roomDoc.ydoc) }, edit) || !pastBound(roomDoc.ydoc, count, 2)) continue;
      if (count.exactAt !== count.changes) {
        const read = exactCount(roomDoc.ydoc, count.build);
        if (read === null) continue;
        exactly(count, read.count);
      }
      if (pastBound(roomDoc.ydoc, count, 2)) return why;
    }
    return null;
  }

  /** A document's count toward its compaction bound as last read, for the tests. */
  counted(room: Room, doc: string): HistoryRead | null {
    const held = this.#rooms.get(key(room.campaign, room.page));
    const roomDoc = held?.room === room ? docOf(room, doc) : undefined;
    const count = roomDoc === undefined ? null : countFor(roomDoc);
    return count === null ? null : { build: count.build, json: count.json, bytes: count.bytes };
  }

  /**
   * The reason a new secret at `anchor` is refused (M5-ANCHOR-UNSTORED):
   * the body's store was refused for it, and the body's stored state lacks
   * the block the anchor names. Stored then, the secret's anchor would
   * resolve nowhere in what is stored once the room unloads with the body's
   * changes. Null when the anchor resolves in what is stored, or when the
   * body's store only waits for its timer, which a timed store of the
   * secret then waits for. For an edit stored first that state is a fault:
   * every edit that adds a top-level block of the body is stored first, so
   * no block the edit's secret is placed beside waits for the body's timer,
   * and the store would throw on an anchor the body it leaves lacks.
   */
  anchorRefused(room: Room, anchor: Uint8Array): UnstoredWhy | null {
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room || anchorStored(room.body, anchor)) return null;
    return held.unstored.get("body")?.refused ?? null;
  }

  /**
   * Stores an edit before the room takes it, in that edit's own task on the
   * campaign's executor, so nothing changes the room between the store and
   * the take (section 5.5, Appendix L step 8). The store runs as the edit's
   * account alone. Once it commits, `take` applies the scratches to the
   * room, adds and removes the edit's secrets, relays the edit and answers
   * it, and then the documents it wrote are stored: their own timers end
   * and their writers hear `stored`. A store refused for room takes an edit
   * that is no secret action all the same, unstored, as `accepted()` takes
   * any edit, its documents then waiting for the room's retry
   * (D-261222-24). Any other refusal takes nothing (D-261222-17), the
   * campaign's cap on secrets among them. A store that found another
   * revision loads the page again in this task, before the edit is
   * answered, and one an archive or a trash ended unloads the room.
   *
   * A store whose COMMIT lost its answer may stand or not, and nobody can
   * tell which (`CommitOutcomeUnknown`). It is taken as one that found
   * another revision: the room drops, what it held unstored and each
   * document of the edit are told lost, the page loads again from what is
   * stored, and the caller answers the edit `stale` with `waiting`. A store
   * that stood keeps each history, so the load resets no one, and only a
   * holder ended `busy` opens again and takes the edit's structs, which
   * every later relay builds on. The tab's copy of the edit then either
   * changes nothing, the store having stood, or goes in again, so the edit
   * ends on the page once, and no store of the dropped room can write over
   * it. Any other throw of the store rolled it back: it takes nothing,
   * leaves the room as it was, and goes on to the caller. A `take` that
   * throws leaves the room half taken, so the room drops, its unstored
   * documents and the edit's are told lost, and the page loads again from
   * what is stored before that throw goes on: with the edit after a store
   * that stood, and without it after a refusal for room.
   */
  async storeFirst(room: Room, first: StoreFirst, take: (taken: { stored: number } | { unstored: UnstoredWhy }) => void): Promise<FirstOutcome> {
    const store = this.#d.store;
    if (store === undefined) throw new Error("a room with no store was asked to store an edit first");
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room) return { unloaded: true };
    const deleted = [...room.secrets.keys()].filter((id) => !first.places.has(id));
    // Each secret the edit moves joins with its scratches, though the edit changes nothing of its own: the take moves it
    // in the room, and no timer of its own would store the move (STORE-OPUS-14, STORE-FABLE-14). It joins before the
    // secrets whose handles it holds do.
    const moved = [...first.edit.docs.keys()].filter((doc) => doc !== "body" && !first.scratches.has(doc) && first.places.has(doc) && room.secrets.has(doc));
    const docs = new Set([...first.scratches.keys(), ...moved]);
    this.#join(held, docs, first, deleted);
    let outcome: StoreOutcome;
    const waits = this.#waitsForBody(room, first, docs);
    if (waits !== null) {
      outcome = { refused: waits };
    } else {
      // A secret that joined takes its own last change's time, the edit's documents the edit's, a moved one's older change
      // no store took included.
      const times = new Map([...docs].map((doc) => [doc, first.scratches.has(doc) || moved.includes(doc) ? first.edit.at : held.unstored.get(doc)!.changedAt]));
      // Each document the edit changes, its scratches' and its moved secrets', takes the edit's time.
      const changes = new Map([...[...held.unstored].map(([doc, u]) => [doc, u.changedAt] as const), ...[...first.edit.docs.keys(), ...docs].map((doc) => [doc, times.get(doc) ?? first.edit.at] as const)]);
      // The edit's own moves count as moves in its own store, though no `accepted()` has recorded them yet.
      const moves = new Map([...movesOf(held), ...[...first.edit.docs].filter(([, d]) => d.moved === true).map(([doc]) => [doc, first.edit.at] as const)]);
      try {
        outcome = await store({ room, rev: held.rev, docs, times, changes, moves, authors: [first.edit.account], first });
      } catch (err) {
        if (!(err instanceof CommitOutcomeUnknown)) throw err;
        this.#d.log.error({ err, campaignId: room.campaign, pageId: room.page }, "room store failed");
        if (this.#rooms.get(key(room.campaign, room.page)) !== held) return { unloaded: true };
        const lost = new Set([...held.unstored.keys(), ...docs]);
        this.#drop(held);
        await this.#d.told?.changed(room, lost);
        return { changed: true };
      }
      if (this.#rooms.get(key(room.campaign, room.page)) !== held) return { unloaded: true };
    }
    if ("stored" in outcome) {
      try {
        take({ stored: outcome.stored });
      } catch (err) {
        // The relay may have reached some holders of the edit's documents and not others.
        const lost = new Set([...[...held.unstored.keys()].filter((doc) => !deleted.includes(doc)), ...docs]);
        this.#drop(held);
        await this.#d.told?.changed(room, lost);
        throw err;
      }
      held.rev = outcome.stored;
      this.#stood(held);
      const mark = markOf(first.edit.account, first.edit.tab);
      held.marks.set(mark, Math.max(held.marks.get(mark) ?? 0, first.edit.n));
      this.#active(held);
      const written = new Map<string, Uint8Array>();
      for (const doc of docs) {
        const sv = outcome.svs.get(doc);
        const roomDoc = docOf(room, doc);
        if (sv === undefined || roomDoc === undefined) throw new Error("an edit stored first was not taken into its room");
        roomDoc.storedSv = sv;
        storedCount(roomDoc, outcome.counts?.get(doc));
        this.#forget(held, doc);
        written.set(doc, sv);
      }
      for (const id of deleted) {
        this.#forget(held, id);
        room.deleted.add(id);
      }
      for (const id of first.histories.keys()) room.deleted.delete(id);
      this.#wrote(held, written.keys(), deleted, outcome.places);
      // Read in the edit's own task, so the marks name no edit after it.
      this.#forgetTabs(held);
      this.#d.told?.stored(room, outcome.stored, written, new Map(held.marks));
      // A secret that waited for a deleted one waits for no store now, and the deleted one's timer that would have
      // started it is gone with it (STORE-OPUS-15, STORE-FABLE-16).
      if (written.size > 0 || deleted.length > 0) this.#storeWaiting(held);
      return { stored: outcome.stored };
    }
    if ("refused" in outcome) {
      if (first.action || !isUnstoredWhy(outcome.refused)) return outcome;
      try {
        take({ unstored: outcome.refused });
      } catch (err) {
        // Nothing of the edit is on disk, and the room may hold part of it with no timer that stores it.
        const lost = new Set([...held.unstored.keys(), ...docs]);
        this.#drop(held);
        await this.#d.told?.changed(room, lost);
        throw err;
      }
      // A handle the store found dead keeps its null target, so no later store asks again (STORE-OPUS-1).
      const dead = "dead" in outcome ? outcome.dead : undefined;
      for (const [handle, h] of first.handles) room.handles.set(handle, dead?.has(handle) === true ? { ...h, target: null, renewed: true } : h);
      this.accepted(room, first.edit);
      this.#refused(held, docs, outcome.refused);
      this.#retry(held);
      return { unstored: outcome.refused };
    }
    if ("changed" in outcome) {
      const lost = new Set(held.unstored.keys());
      this.#drop(held);
      await this.#d.told?.changed(room, lost);
      return { changed: true };
    }
    // Only the timed stores' last try ends with no writer: an edit's own store answers `read_only` in its place.
    if (outcome.ended === "no_writer") return { refused: "read_only" };
    this.#lose(held, outcome.ended === "page_in_trash" ? "trashed" : "archived");
    return { refused: outcome.ended };
  }

  /**
   * The room's own apply of an edit it did not store first threw part way, so the room may hold some of the edit and not
   * the rest, with no timer that stores it: the room drops, its unstored documents and `docs`, those the edit changed or
   * moved, are told lost, and the page loads again from what is stored, as after a `take` of `storeFirst()` that throws.
   * The caller logs the throw and answers the edit as one whose room went.
   */
  async halfTaken(room: Room, docs: Iterable<string>): Promise<void> {
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room) return;
    const lost = new Set([...held.unstored.keys(), ...docs]);
    this.#drop(held);
    await this.#d.told?.changed(room, lost);
  }

  /**
   * Adds to an edit stored first each secret it does not write that holds changes no store took and whose stored JSON
   * holds a handle a secret of the store holds, again until none joins, leaving out the secrets the edit deletes. Such
   * an edit cannot wait as a timed store does (`#unblocked()`), and stored without that secret it would rename the
   * handle (STORE-OPUS-3). This leaves a small channel: a secret that joins reaches the disk at the moment of an edit to
   * another secret, which its readers may not read.
   */
  #join(held: Held, docs: Set<string>, first: StoreFirst, deleted: readonly string[]): void {
    const holds = new Map<string, ReadonlySet<string>>();
    const holdsOf = (doc: string): ReadonlySet<string> => {
      let h = holds.get(doc);
      if (h === undefined) {
        const ydoc = first.scratches.get(doc) ?? held.room.secrets.get(doc)?.ydoc;
        holds.set(doc, (h = ydoc === undefined ? new Set() : handlesOf(ydoc)));
      }
      return h;
    };
    for (let joined = true; joined; ) {
      joined = false;
      for (const other of held.unstored.keys()) {
        if (other === "body" || docs.has(other) || deleted.includes(other) || !held.room.secrets.has(other)) continue;
        const kept = held.stored.handles.get(other);
        if (kept === undefined || kept.size === 0) continue;
        if (![...docs].some((doc) => doc !== "body" && shares(kept, holdsOf(doc)))) continue;
        docs.add(other);
        joined = true;
      }
    }
  }

  /**
   * The body's refused reason when an edit stored first writes a secret placed beside a block the body's stored state
   * lacks and leaves the body alone, a secret that joined it included. Its store, which never writes the body
   * (D-261222-24), would place that secret nowhere at every try until a store writes the body, so the edit meets the
   * body's refusal without one and goes as any refusal goes: an action takes nothing, and another edit is taken
   * unstored, its secret then stored with the body by the room's retry (M5-ANCHOR-UNSTORED). Null where the edit writes
   * the body or no such secret.
   */
  #waitsForBody(room: Room, first: StoreFirst, docs: ReadonlySet<string>): UnstoredWhy | null {
    if (docs.has("body")) return null;
    for (const doc of docs) {
      const placed = first.places.get(doc);
      const why = placed === undefined ? null : this.anchorRefused(room, placed.anchor);
      if (why !== null) return why;
    }
    return null;
  }

  /** The page's subscriptions in edit mode: with none left, the room unloads after `leftMs`. */
  editors(campaign: string, page: string, count: number): void {
    const held = this.#rooms.get(key(campaign, page));
    if (!held) return;
    if (count > 0) {
      this.#writing(held);
      return;
    }
    if (held.left !== null) return;
    const left: ReturnType<typeof setTimeout> = setTimeout(() => this.#unloadLater(held, () => held.left === left, "left"), this.#d.leftMs ?? ROOM_LEFT_MS);
    left.unref();
    held.left = left;
  }

  /**
   * Unloads the page's room at once, as a write of one of its documents'
   * JSON outside it needs, for `why`. What no store holds goes with it,
   * and the subscriptions holding those documents hear of it
   * (M5D-ASTRA-33).
   */
  unload(campaign: string, page: string, why: UnloadWhy): void {
    const held = this.#rooms.get(key(campaign, page));
    if (held) this.#lose(held, why);
  }

  /**
   * Stores every document the page's room holds unstored at once, in the
   * task of the caller, which holds the campaign's executor: a save's hold,
   * before the save writes (section 6, rule 3). A save that changes a
   * document's JSON then unloads a room with nothing unstored, so it costs
   * no writer a word. A room with nothing unstored stores nothing, and the
   * save meets the revision it knew. A store that finds another revision,
   * or that built and lost its COMMIT's answer, loads the room again first,
   * as on a timer. A store refused or any other that threw keeps its changes
   * for the room's retry, and the save goes on, so
   * a save that changes a document's JSON then unloads the room, whose
   * holders of what it held unstored close `busy`. A room with something
   * to store asks `unless` first and stores nothing when it answers true,
   * as for a save already applied, sent again after its answer was lost,
   * whose revision and save ID the store would replace (STORE-OPUS-8,
   * STORE-FABLE-7).
   */
  async storeNow(campaign: string, page: string, unless: () => Promise<boolean> = async () => false): Promise<void> {
    const held = this.#rooms.get(key(campaign, page));
    if (held === undefined || held.unstored.size === 0 || (await unless())) return;
    if (this.#rooms.get(key(campaign, page)) === held && held.unstored.size > 0) await this.#store(held, new Set(held.unstored.keys()));
  }

  /**
   * Compacts each document `edit` changed that its count finds past its own bound (section 7, D-261222-149), in the
   * caller's task on the campaign's executor, as the edit's wiring asks in the task of an edit it took, accepted or
   * stored first, so the compaction runs on the turn of the account whose edit passed the bound. The documents go in
   * one store, those with changes no store took with them and the others as they are, with the edit's time, each built
   * again from its own JSON, and the room takes what the store committed (`#store()`). A document whose store waits for
   * the room's retry is left to the retry, which compacts it before it stores, so a refused store is not tried at every
   * edit (section 5.8). One still past its bound after a store that failed is tried at its own next edit. Answers
   * whether the room still stands, since its store can drop it: one that found another revision, and one that built
   * and lost its COMMIT's answer, load the page again in this task.
   */
  async compact(room: Room, edit: Accepted): Promise<boolean> {
    const held = this.#rooms.get(key(room.campaign, room.page));
    if (!held || held.room !== room) return false;
    if (this.#d.store === undefined) return true;
    const past = (doc: string): boolean => {
      const roomDoc = docOf(room, doc);
      const count = roomDoc === undefined ? null : countFor(roomDoc);
      return roomDoc !== undefined && count !== null && count.buildThrew !== true && pastBound(roomDoc.ydoc, count);
    };
    const due = new Set([...edit.docs.keys()].filter((doc) => held.unstored.get(doc)?.retries !== true && past(doc)));
    if (due.size > 0) await this.#store(held, due, false, edit.at);
    return this.#rooms.get(key(room.campaign, room.page)) === held;
  }

  /**
   * The page's revision as a writer read it after a write outside the room
   * that left each document's history as the room holds it, as a save that
   * changes no document's JSON does. A save raises `body_rev` all the same,
   * and the room's next store, guarding on the revision it loaded, would
   * find another and reset every reader (Appendix J, the room's guard).
   */
  revised(campaign: string, page: string, rev: number): void {
    const held = this.#rooms.get(key(campaign, page));
    if (held) held.rev = rev;
  }

  /** What the database held of the page when its room last loaded or stored, null with no room loaded. */
  stored(campaign: string, page: string): StoredPage | null {
    return this.#rooms.get(key(campaign, page))?.stored ?? null;
  }

  /** The room's secrets that edits added and no store has written, as while their store is refused for room. */
  unwritten(campaign: string, page: string): ReadonlySet<string> {
    const held = this.#rooms.get(key(campaign, page));
    return new Set(held === undefined ? [] : [...held.room.secrets.keys()].filter((id) => !held.stored.histories.has(id)));
  }

  /**
   * Shutdown: no load starts after, and every room goes on its campaign's
   * executor, one with nothing unstored too, so an edit whose task is
   * under way finishes first and what to store is decided after it. Each
   * room then holding unstored changes stores them first, what a store
   * could not take told to its subscriptions as lost. A clean room
   * dropped at once would leave an edit in the middle of its task applied
   * to a room nobody holds, answered `accepted` and stored nowhere
   * (LIVE-ASTRA-16).
   */
  async stop(): Promise<void> {
    this.#stopped = true;
    await Promise.all([...this.#rooms.values()].map((held) => this.#storeAndUnload(held, () => true, "shutdown")));
  }

  #writing(held: Held): void {
    if (held.left !== null) clearTimeout(held.left);
    held.left = null;
  }

  /** An accepted edit starts the room's idle timer again, except during a shutdown, which unloads it next. */
  #active(held: Held): void {
    if (this.#stopped) return;
    clearTimeout(held.idle);
    held.idle = this.#idleTimer(held);
  }

  /**
   * Stores each secret that waited for the body's store or another secret's, now that a store wrote one of them or
   * deleted a secret: what still waits waits again.
   */
  #storeWaiting(held: Held): void {
    const waiting = new Set([...held.waiting].filter((doc) => held.unstored.has(doc)));
    held.waiting.clear();
    if (waiting.size > 0) this.#storeLater(held, waiting);
  }

  /** A document a store wrote, or a secret one deleted, holds nothing unstored, and its timer ends. */
  #forget(held: Held, doc: string): void {
    const u = held.unstored.get(doc);
    if (u?.timer) clearTimeout(u.timer);
    held.unstored.delete(doc);
  }

  /**
   * What a store that stood leaves in the database, as the room keeps it: each document it wrote under the history the
   * room holds once it took the store's builds, since a store writes each document it did not build under the room's
   * history and gives a secret it adds the room's, and each build under the build's own, each secret it wrote
   * with the handles its JSON now holds, each stored secret's place as the store wrote or kept it, and no deleted
   * secret. A secret no store has written stays out, its place too. A store that wrote the body wrote each place it
   * names as the room has it, so each of those secrets holds no move no store took. Any other store wrote the moves of
   * the secrets it wrote alone, whose changes are gone from the room's unstored ones already, and the place it kept of
   * another secret leaves that one's move unstored.
   */
  #wrote(held: Held, written: Iterable<string>, deleted: readonly string[], places: SecretPlaces | undefined): void {
    const { room, stored } = held;
    const docs = [...written];
    if (docs.includes("body")) {
      for (const id of places?.keys() ?? []) {
        const u = held.unstored.get(id);
        if (u !== undefined) u.movedAt = null;
      }
    }
    for (const doc of docs) {
      const roomDoc = docOf(room, doc);
      if (roomDoc === undefined) continue;
      stored.histories.set(doc, roomDoc.history);
      // The room's document holds what the store wrote, its corrections and an edit's take included.
      if (doc !== "body") stored.handles.set(doc, handlesOf(roomDoc.ydoc));
    }
    for (const id of deleted) {
      stored.histories.delete(id);
      stored.secrets.delete(id);
      stored.handles.delete(id);
    }
    if (places === undefined) {
      // A store that names no places, as a test's, leaves every stored secret where it was, and places a new one as the room does.
      for (const id of stored.histories.keys()) if (id !== "body" && !stored.secrets.has(id)) stored.secrets.set(id, placeOf(room, id));
      return;
    }
    for (const [id, p] of places) if (stored.histories.has(id)) stored.secrets.set(id, p);
  }

  /**
   * Each of `docs` the room holds unstored was refused for `why`: counted and logged at each try, and told to its
   * subscriptions once for each new reason. It waits for the room's retry alone, with no timer of its own.
   */
  #refused(held: Held, docs: ReadonlySet<string>, why: UnstoredWhy): void {
    for (const doc of docs) {
      const u = held.unstored.get(doc);
      if (!u) continue;
      if (u.timer !== null) clearTimeout(u.timer);
      u.timer = null;
      u.retries = true;
      u.tries++;
      this.#d.log.warn({ campaignId: held.room.campaign, pageId: held.room.page, doc: doc === "body" ? "body" : "secret", why, tries: u.tries }, "live store unstored");
      if (u.refused === why) continue;
      u.refused = why;
      this.#d.told?.unstored(held.room, doc, why);
    }
  }

  /** Each of `docs` the room holds unstored meets a store that threw, and waits for the room's retry as a refused one does. */
  #failed(held: Held, docs: Iterable<string>): void {
    for (const doc of docs) {
      const u = held.unstored.get(doc);
      if (!u) continue;
      if (u.timer !== null) clearTimeout(u.timer);
      u.timer = null;
      u.retries = true;
    }
  }

  #idleTimer(held: Held): ReturnType<typeof setTimeout> {
    const idle: ReturnType<typeof setTimeout> = setTimeout(() => this.#unloadLater(held, () => held.idle === idle, "idle"), this.#d.idleMs ?? ROOM_IDLE_MS);
    idle.unref();
    return idle;
  }

  /**
   * A timer's unload, on the system's own turn, of the room it was set for alone, and only while `due()` still holds
   * in that turn: an editor's open that ran first, in the task ahead, cleared the left timer, which was already due,
   * and holds the room now (ROOMS-OPUS-8). A room holding unstored changes stores them first.
   */
  #unloadLater(held: Held, due: () => boolean, why: UnloadWhy): void {
    void this.#storeAndUnload(held, due, why);
  }

  async #storeAndUnload(held: Held, due: () => boolean, why: UnloadWhy): Promise<void> {
    const { campaign, page } = held.room;
    try {
      await this.#d.executors.run(campaign, SYSTEM, 0, async () => {
        if (this.#rooms.get(key(campaign, page)) !== held || !due()) return;
        if (held.unstored.size > 0 && this.#d.store !== undefined) await this.#store(held, new Set(held.unstored.keys()), false, null, true);
        if (this.#rooms.get(key(campaign, page)) === held) this.#lose(held, why);
      });
    } catch (err) {
      this.#d.log.error({ err, campaignId: campaign, pageId: page }, "room unload failed");
      if (this.#rooms.get(key(campaign, page)) === held && this.#stopped) this.#lose(held, why);
    }
  }

  /** Stores `docs` of the room on the system's own turn, those still unstored then, `retry` for the room's retry's own store. */
  #storeLater(held: Held, docs: ReadonlySet<string>, retry = false): void {
    const { campaign, page } = held.room;
    void this.#d.executors
      .run(campaign, SYSTEM, 0, async () => {
        if (this.#rooms.get(key(campaign, page)) !== held) return;
        const due = new Set([...docs].filter((doc) => held.unstored.has(doc)));
        if (due.size > 0) await this.#store(held, due, retry);
      })
      .then((ran) => {
        if ("refused" in ran) this.#retry(held, retry);
      })
      .catch((err: unknown) => {
        this.#d.log.error({ err, campaignId: campaign, pageId: page }, "room store failed");
        this.#failed(held, docs);
        this.#retry(held, retry);
      });
  }

  /**
   * One store, in a task on the campaign's executor, so no edit changes the
   * room while it runs, and every change of `docs` the room holds when it
   * starts is in what it writes. A store that throws tries again later.
   * `retry` marks the room's retry's own store, whose failure alone
   * doubles the wait. A store of several groups that fails for what it
   * holds tries them one at a time (`#storeApart()`). Each try builds
   * again each document it writes past its own bound (`#try()`).
   * `unloading` marks an unload's own store, whose room goes right after.
   */
  async #store(held: Held, due: ReadonlySet<string>, retry = false, at: string | null = null, unloading = false): Promise<void> {
    if (this.#d.store === undefined) return;
    for (const doc of due) {
      const u = held.unstored.get(doc);
      if (u?.timer) clearTimeout(u.timer);
      if (u) u.timer = null;
    }
    const docs = this.#unblocked(held, due);
    if (docs.size === 0) return;
    const tried = await this.#try(held, docs, at);
    if (this.#rooms.get(key(held.room.campaign, held.room.page)) !== held) {
      dropBuilds(tried.built);
      return;
    }
    if ("none" in tried) return;
    if (docs.size > 1 && ofContent(tried)) {
      const groups = this.#groupsOf(held, docs);
      if (groups.length > 1) {
        this.#d.log.error({ ...("threw" in tried ? { err: tried.threw } : { why: "secret_limit" }), campaignId: held.room.campaign, pageId: held.room.page }, "room store failed");
        await this.#storeApart(held, groups, retry, at, unloading);
        return;
      }
    }
    await this.#settle(held, docs, tried, retry, unloading);
  }

  /**
   * Each of `docs` past its own bound by its count, read exactly and built again from its own JSON under a new history
   * and a drawn client where that read finds it past too, in the store's own task, so no edit falls between the build
   * and the store. With the body, each secret's anchor is built into it at the index it had, one resolving nowhere at
   * its stored index. A count the exact read finds under the bound takes that read, as when its changes emitted more
   * bytes than the state grew by. Null when nothing is built.
   *
   * A build that throws, which only damaged data or a fault of the server's causes, is logged at error, its count marked
   * (`HistoryCount.buildThrew`), and the store writes that document as it stands, since a build that throws at every
   * try would otherwise keep it from ever storing (LHS-OPUS-5, HIST-FABLE-3). Any other throw here destroys what it
   * built first.
   */
  #compactions(held: Held, docs: ReadonlySet<string>): Compactions | null {
    const built = new Map<string, Compacted>();
    try {
      for (const doc of docs) {
        const roomDoc = docOf(held.room, doc);
        const count = roomDoc === undefined ? null : countFor(roomDoc);
        if (roomDoc === undefined || count === null || count.buildThrew === true || !pastBound(roomDoc.ydoc, count)) continue;
        const read = exactCount(roomDoc.ydoc, count.build);
        if (read === null) continue;
        exactly(count, read.count);
        if (!pastBound(roomDoc.ydoc, count)) continue;
        try {
          built.set(doc, buildAgain(read.json, this.#d.draw ?? drawClient));
        } catch (err) {
          this.#buildThrew(held, doc, count, err);
        }
      }
      const body = built.get("body");
      let anchors: Map<string, Uint8Array> | null = null;
      if (body !== undefined) {
        try {
          anchors = compactedAnchors(held.room.body.ydoc, body.ydoc, new Map([...held.room.secrets].map(([id, x]) => [id, x.anchor])), new Map([...held.stored.secrets].map(([id, p]) => [id, p.at])));
        } catch (err) {
          built.delete("body");
          body.ydoc.destroy();
          this.#buildThrew(held, "body", countFor(held.room.body)!, err);
        }
      }
      return built.size === 0 ? null : { docs: built, anchors };
    } catch (err) {
      for (const c of built.values()) c.ydoc.destroy();
      throw err;
    }
  }

  #buildThrew(held: Held, doc: string, count: HistoryCount, err: unknown): void {
    count.buildThrew = true;
    this.#d.log.error({ err, campaignId: held.room.campaign, pageId: held.room.page, doc: doc === "body" ? "body" : "secret" }, "document build failed");
  }

  /**
   * Of `due`, what a store set off by edits writes now, the rest waiting in `held.waiting` for the store that frees
   * them. A secret placed beside a block no store holds yet waits for the body's store, which a store set off by a
   * secret never writes (D-261222-24), since its anchor would resolve nowhere in what is stored (M5-ANCHOR-UNSTORED).
   * A secret holding a handle another secret's stored JSON still holds, as a mention cut from that one and pasted into
   * this one leaves it, waits while that other secret holds changes no store took and is not in the store: the page's
   * write keeps a kept secret's handles, so it would rename this one's (STORE-OPUS-3). It then stores right after that
   * secret, which leaves what that secret's readers see of the page as it was. A handle the body holds makes none
   * wait, since the body is never kept. A wait that no document's own timer ends, as two secrets each waiting for the
   * other or for one refused or waiting for the body, is ended by the room's retry, which stores every document with
   * no timer of its own in one store, where nothing waits for what is in it.
   */
  #unblocked(held: Held, due: ReadonlySet<string>): Set<string> {
    const docs = new Set(due);
    if (this.#holdBack(held, docs)) this.#retry(held);
    return docs;
  }

  /**
   * Takes out of `docs`, into `held.waiting`, each secret that must wait by `#unblocked()`'s rules: while `docs` leaves
   * the body out, each secret placed beside a block no store holds yet, and then each secret holding a handle the stored
   * JSON of a secret outside `docs` with changes no store took still holds, again until none is left to take out.
   * Answers whether such an outside secret has no timer of its own, a wait that only the room's retry ends.
   */
  #holdBack(held: Held, docs: Set<string>): boolean {
    const { room } = held;
    if (!docs.has("body")) {
      for (const doc of [...docs]) {
        const secret = room.secrets.get(doc);
        if (secret === undefined || anchorStored(room.body, secret.anchor)) continue;
        docs.delete(doc);
        held.waiting.add(doc);
      }
    }
    const now = new Map<string, ReadonlySet<string>>();
    let stuck = false;
    for (let moved = true; moved; ) {
      moved = false;
      const outside = [...held.unstored.keys()].filter((doc) => doc !== "body" && !docs.has(doc) && room.secrets.has(doc) && (held.stored.handles.get(doc)?.size ?? 0) > 0);
      if (outside.length === 0) break;
      for (const doc of docs) {
        const secret = room.secrets.get(doc);
        if (secret === undefined) continue;
        let holds = now.get(doc);
        if (holds === undefined) now.set(doc, (holds = handlesOf(secret.ydoc)));
        const by = outside.filter((other) => shares(held.stored.handles.get(other), holds));
        if (by.length === 0) continue;
        docs.delete(doc);
        held.waiting.add(doc);
        moved = true;
        if (by.some((other) => held.unstored.get(other)?.timer === null)) stuck = true;
      }
    }
    return stuck;
  }

  /**
   * One try of the room's store for `due`, with each one's last change time and their authors, newest first, and each
   * of them past its own bound built again (`#compactions()`), or its throw. A stored try carries its builds, which the
   * room takes, and any other drops them, so a store refused or failed changes nothing in the room and the next try
   * builds again. A document with no change no store took, which only an edit's compaction stores, takes that edit's
   * time `at`, and goes only with its build: one the exact read found under its bound, or whose build threw, is left
   * out, and a try with nothing left asks no store (HIST-FABLE-7), whose store would raise the revision and write its
   * corrections for nothing.
   */
  async #try(held: Held, due: ReadonlySet<string>, at: string | null = null): Promise<Tried> {
    let built: Compactions | null = null;
    try {
      built = this.#compactions(held, due);
      const docs = at === null ? due : new Set([...due].filter((doc) => held.unstored.has(doc) || built?.docs.has(doc) === true));
      if (docs.size === 0) return { none: true };
      const times = new Map<string, string>();
      const authors = new Map<string, number>();
      for (const doc of docs) {
        const u = held.unstored.get(doc);
        const time = u?.changedAt ?? at;
        if (time === null) throw new Error("a room's store has a document with no change time");
        times.set(doc, time);
        for (const [account, seq] of u?.authors ?? []) authors.set(account, Math.max(authors.get(account) ?? 0, seq));
      }
      const changes = new Map([...held.unstored].map(([doc, u]) => [doc, u.changedAt]));
      const outcome = await this.#d.store!({ room: held.room, rev: held.rev, docs, times, changes, moves: movesOf(held), authors: [...authors].sort((a, b) => b[1] - a[1]).map(([account]) => account), ...(built === null ? {} : { compacted: built }) });
      if ("stored" in outcome && built !== null) return { ...outcome, built };
      dropBuilds(built);
      return outcome;
    } catch (err) {
      dropBuilds(built);
      return { threw: err, compacted: new Set(built?.docs.keys() ?? []) };
    }
  }

  /**
   * The groups a store tries one at a time, the body's first: the body alone, and each secret with every other of the
   * store whose stored JSON holds a handle it holds, or that holds one its own stored JSON holds, since stored apart the
   * one would rename the other's handle (STORE-OPUS-3).
   */
  #groupsOf(held: Held, docs: ReadonlySet<string>): Array<Set<string>> {
    const secrets = [...docs].filter((doc) => doc !== "body");
    const holds = new Map(secrets.map((id) => [id, handlesOf(held.room.secrets.get(id)!.ydoc)]));
    const groupOf = new Map(secrets.map((id) => [id, new Set([id])]));
    for (const a of secrets) {
      for (const b of secrets) {
        if (a === b || groupOf.get(a) === groupOf.get(b)) continue;
        if (!shares(held.stored.handles.get(a), holds.get(b)!) && !shares(held.stored.handles.get(b), holds.get(a)!)) continue;
        const into = groupOf.get(a)!;
        for (const id of groupOf.get(b)!) {
          into.add(id);
          groupOf.set(id, into);
        }
      }
    }
    return [...(docs.has("body") ? [new Set(["body"])] : []), ...new Set(groupOf.values())];
  }

  /**
   * A store of several groups that failed for what it holds, tried again one group at a time in the same task, the
   * body's first (STORE-OPUS-5): one document that cannot store then holds back no other, and at an unload or a
   * shutdown only it is lost. While the body did not store, a secret placed beside a block no store holds yet is left
   * out, and with it each secret of its group holding a handle its stored JSON holds (`#holdBack()`). A refusal for
   * room is told after the last try, so no writer hears `unstored` before a `stored` of the same
   * store. The connection's, the pool's, a clock's or a lost COMMIT's throw, another revision or an end stops the tries
   * at once, since trying the rest would only meet it again. A group that fails alone for an unknown reason is logged
   * and tells its writers only at the unload.
   */
  async #storeApart(held: Held, groups: ReadonlyArray<ReadonlySet<string>>, retry: boolean, at: string | null, unloading: boolean): Promise<void> {
    const refusals: Array<[ReadonlySet<string>, UnstoredWhy]> = [];
    let left = false;
    let bodyLeft = false;
    for (let i = 0; i < groups.length; i++) {
      const group = new Set(groups[i]);
      // A secret that waits for the body takes along each of its group that holds a handle its stored JSON holds, and
      // the rest of the group stores, since the wait goes one way only (STORE-OPUS-18). The room's retry, which the
      // body's failure sets, frees them.
      if (bodyLeft) this.#holdBack(held, group);
      if (group.size === 0) continue;
      const tried = await this.#try(held, group, at);
      if (this.#rooms.get(key(held.room.campaign, held.room.page)) !== held) {
        dropBuilds(tried.built);
        return;
      }
      if ("none" in tried) continue;
      if ("stored" in tried) {
        await this.#settle(held, group, tried, retry, unloading);
        continue;
      }
      if (("refused" in tried && isUnstoredWhy(tried.refused)) || ofContent(tried)) {
        if (ofContent(tried)) {
          this.#d.log.error(
            { ...("threw" in tried ? { err: tried.threw } : { why: "secret_limit" }), campaignId: held.room.campaign, pageId: held.room.page, doc: group.has("body") ? "body" : "secret", count: group.size },
            "live store failed alone",
          );
          this.#failed(held, group);
        } else refusals.push([group, (tried as { refused: UnstoredWhy }).refused]);
        left = true;
        if (group.has("body")) bodyLeft = true;
        continue;
      }
      this.#failed(held, groups.slice(i + 1).flatMap((g) => [...g]));
      for (const [docs, why] of refusals) this.#refused(held, docs, why);
      await this.#settle(held, group, tried, retry, unloading);
      return;
    }
    for (const [docs, why] of refusals) this.#refused(held, docs, why);
    if (left) this.#retry(held, retry);
  }

  /**
   * What one try's outcome leaves in the room, for `docs`, the documents it asked to write. A store that stood with
   * builds leaves the room holding them under their new histories, the body's anchors with it, and tells their holders
   * before its `stored`, so each hears the new history first.
   *
   * A try that built and lost its COMMIT's answer may have stood, leaving the database under histories the room no
   * longer holds, so no edit may be taken on the room's: the room drops, and the page loads again in this task, as an
   * edit stored first does (LHS-OPUS-2, HIST-FABLE-2). The holders of every unstored document and of every built one,
   * one with nothing unstored too, are told, since theirs may be a history that is gone. A try without builds keeps
   * every history, so it fails as any throw does, and so does an unload's store, whose room goes right after and
   * closes each holder of what it held unstored, which is every document it built.
   */
  async #settle(held: Held, docs: ReadonlySet<string>, tried: Exclude<Tried, { none: true }>, retry: boolean, unloading = false): Promise<void> {
    if ("threw" in tried) {
      this.#d.log.error({ err: tried.threw, campaignId: held.room.campaign, pageId: held.room.page }, "room store failed");
      if (tried.threw instanceof CommitOutcomeUnknown && tried.compacted.size > 0 && !unloading) {
        const lost = new Set([...held.unstored.keys(), ...tried.compacted]);
        this.#drop(held);
        await this.#d.told?.changed(held.room, lost);
        return;
      }
      this.#failed(held, docs);
      this.#retry(held, retry);
      return;
    }
    if ("stored" in tried) {
      const built = tried.built;
      held.rev = tried.stored;
      this.#stood(held);
      const written = new Map<string, Uint8Array>();
      const was = new Map<string, { history: string; count: HistoryCount | null }>();
      const old: Y.Doc[] = [];
      for (const doc of docs) {
        const sv = tried.svs.get(doc);
        const roomDoc = docOf(held.room, doc);
        if (sv === undefined || roomDoc === undefined) continue;
        const c = built?.docs.get(doc);
        // The count was read exactly as the try built, with no change since, so it gives the bytes the build replaces.
        const from = c === undefined ? 0 : (countFor(roomDoc)?.bytes ?? 0);
        if (c !== undefined) {
          was.set(doc, { history: roomDoc.history, count: countFor(roomDoc) });
          old.push(roomDoc.ydoc);
          roomDoc.ydoc = c.ydoc;
          roomDoc.history = c.history;
          roomDoc.built = true;
          // The build's own count, kept with it from here on. A store that gives no count, as a test's, leaves it to be
          // read from the build when next looked at.
          delete roomDoc.count;
        }
        roomDoc.storedSv = sv;
        storedCount(roomDoc, tried.counts?.get(doc), c !== undefined);
        if (c !== undefined) this.#d.log.info?.({ campaignId: held.room.campaign, pageId: held.room.page, doc: doc === "body" ? "body" : "secret", from, to: countFor(roomDoc)?.bytes ?? 0 }, "document compacted");
        held.unstored.delete(doc);
        written.set(doc, sv);
      }
      if (was.has("body")) {
        for (const [id, anchor] of built?.anchors ?? []) {
          const secret = held.room.secrets.get(id);
          if (secret !== undefined) secret.anchor = anchor;
        }
      }
      this.#wrote(held, written.keys(), [], tried.places);
      if (was.size > 0) this.#d.told?.compacted(held.room, was);
      // The marks are read after the store, so they name only edits it took, because the store runs as a task on the
      // campaign's executor and no edit was accepted between its start and here. Marks read anywhere else would name
      // edits the store never took.
      this.#forgetTabs(held);
      this.#d.told?.stored(held.room, tried.stored, written, new Map(held.marks));
      for (const ydoc of old) ydoc.destroy();
      if (written.size > 0) this.#storeWaiting(held);
      return;
    }
    if ("refused" in tried) {
      // Only an edit's own store answers a writer's right, and every edit with an `add` is stored first, where the
      // campaign's cap refuses it with nothing taken. A timed store meets the cap only with a secret taken unstored after
      // a refusal for room whose retry finds the cap reached since, so trying again as after a throw is a safety net.
      if (!isUnstoredWhy(tried.refused)) {
        this.#d.log.error({ campaignId: held.room.campaign, pageId: held.room.page, why: tried.refused }, "room store failed");
        this.#failed(held, docs);
      } else this.#refused(held, docs, tried.refused);
      this.#retry(held, retry);
      return;
    }
    if ("changed" in tried) {
      const lost = new Set(held.unstored.keys());
      this.#drop(held);
      await this.#d.told?.changed(held.room, lost);
      return;
    }
    this.#lose(held, tried.ended === "no_writer" ? (tried.why ?? "no_writer") : tried.ended === "page_in_trash" ? "trashed" : "archived");
  }

  /**
   * Sets the room's retry, which tries again every unstored document with no timer of its own, whatever stopped its
   * store: a refusal, a throw or a full executor. The room keeps one retry timer, so a second document's failure before
   * it fires must not leave the first's out (LIVE-ASTRA-13), and one already set stays, so edits refused one after
   * another never push it back (STORE-FABLE-3, STORE-OPUS-7). The wait starts at `STORE_RETRY_MS` and doubles, up to
   * `STORE_RETRY_MAX_MS`, only when the retry's own store (`own`) left one of its documents unstored.
   */
  #retry(held: Held, own = false): void {
    if (this.#rooms.get(key(held.room.campaign, held.room.page)) !== held || this.#stopped) return;
    if (held.retry === 0) held.retry = this.#d.retryMs ?? STORE_RETRY_MS;
    else if (own) held.retry = Math.min(held.retry * 2, STORE_RETRY_MAX_MS);
    if (held.retryTimer !== null && !own) return;
    this.#retryIn(held, held.retry);
  }

  #retryIn(held: Held, ms: number): void {
    if (held.retryTimer !== null) clearTimeout(held.retryTimer);
    const timer: ReturnType<typeof setTimeout> = setTimeout(() => {
      if (held.retryTimer === timer) held.retryTimer = null;
      this.#storeLater(held, new Set([...held.unstored].filter(([, u]) => u.timer === null).map(([doc]) => doc)), true);
    }, ms);
    timer.unref();
    held.retryTimer = timer;
    held.retryAt = Date.now() + ms;
  }

  /**
   * A store stood, so what still waits for the retry is tried at the earlier of the retry's own time and
   * `STORE_RETRY_MS` from now, and the wait starts again from there (STORE-OPUS-7). Only the earlier: a body that stores
   * every second would otherwise push it back for good. While other stores keep standing, a document refused for room
   * is so tried every `STORE_RETRY_MS`, which is accepted.
   */
  #stood(held: Held): void {
    held.retry = 0;
    const soon = this.#d.retryMs ?? STORE_RETRY_MS;
    if (held.retryTimer !== null && held.retryAt > Date.now() + soon) this.#retryIn(held, soon);
  }

  /**
   * Takes the room out, telling its page's subscriptions which documents held changes no store took, and logs the loss
   * with `why` and how many subscriptions it closed. A room that held none goes without a line, as most unloads do.
   */
  #lose(held: Held, why: UnloadWhy): void {
    const lost = new Set(held.unstored.keys());
    this.#drop(held);
    if (lost.size === 0) return;
    const closed = this.#d.told?.lost(held.room, lost) ?? 0;
    this.#d.log.warn({ campaignId: held.room.campaign, pageId: held.room.page, why, closed }, "live store unloaded");
  }

  #drop(held: Held): void {
    if (held.left !== null) clearTimeout(held.left);
    clearTimeout(held.idle);
    if (held.retryTimer !== null) clearTimeout(held.retryTimer);
    for (const u of held.unstored.values()) if (u.timer !== null) clearTimeout(u.timer);
    this.#rooms.delete(key(held.room.campaign, held.room.page));
    held.room.body.ydoc.destroy();
    for (const doc of held.room.secrets.values()) doc.ydoc.destroy();
  }
}

function key(campaign: string, page: string): string {
  return `${campaign} ${page}`;
}

/** Sets a count to an exact read of its document, as of its changes now. */
function exactly(count: HistoryCount, read: Pick<HistoryRead, "json" | "bytes">): void {
  count.json = read.json;
  count.bytes = read.bytes;
  count.exactAt = count.changes;
}

/**
 * A written document's count as the store gives it, exact, its build count the store's where the state it wrote began a
 * history, and for a document built again, whose count begins there, the build's own where the store gives none.
 */
function storedCount(roomDoc: RoomDoc, count: StoredCount | undefined, built = false): void {
  if (count === undefined) return;
  if (built) {
    roomDoc.count = countHistory(roomDoc.ydoc, { build: count.build ?? heldStructs(roomDoc.ydoc), json: count.json, bytes: count.bytes });
    return;
  }
  const held = countFor(roomDoc);
  if (held === null) return;
  exactly(held, count);
  if (count.build !== undefined) held.build = count.build;
}

/** The room's document `doc`, the body or a secret, undefined for a secret the room does not hold. */
export function docOf(room: Room, doc: string): RoomDoc | undefined {
  return doc === "body" ? room.body : room.secrets.get(doc);
}

/**
 * Whether an anchor resolves in the body's stored state: it names the
 * body's start, or a block that state holds, by the stored state vector.
 * It holds for an anchor the room placed, which always decodes, and throws
 * on bytes that are no relative position, which only a test's fixture
 * gives, where `indexIn()` reads them as resolving nowhere.
 */
export function anchorStored(body: RoomDoc, anchor: Uint8Array): boolean {
  const item = Y.decodeRelativePosition(anchor).item;
  return item === null || (Y.decodeStateVector(body.storedSv).get(item.client) ?? 0) > item.clock;
}

/** Whether a store's refusal is one of room, which keeps the edits and tries again. */
function isUnstoredWhy(why: string): why is UnstoredWhy {
  return why === "page_space" || why === "storage_full";
}

/**
 * A try of the room's store: its outcome, or what it threw with the documents it had built, or `none` for an edit's
 * compaction left with nothing to store, and the builds of a stored try, which the room takes.
 */
type Tried = (StoreOutcome | { threw: unknown; compacted: ReadonlySet<string> } | { none: true }) & { built?: Compactions };

/** Destroys the builds of a try the room did not take. */
function dropBuilds(built: Compactions | null | undefined): void {
  for (const c of built?.docs.values() ?? []) c.ydoc.destroy();
}

/** Node's and pg's codes for a connection that broke or never came. */
const CONNECTION_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]);

/**
 * Whether a try failed for what it holds, so its documents tried apart may store: the campaign's cap, or a throw that
 * is none of the connection's, the pool's, a clock's, a lost COMMIT's or the server's want of a resource
 * (STORE-OPUS-5). Those say nothing of the documents, and each try apart would be one more transaction on the
 * campaign's executor that meets them again. A deadlock counts as the documents': it is over once one side ended, and
 * the tries apart save the text at an unload. A lock's timeout cannot come, since the server's connections set
 * `lock_timeout` to 0, which turns it off.
 */
function ofContent(tried: Tried): boolean {
  if ("refused" in tried) return tried.refused === "secret_limit";
  if (!("threw" in tried)) return false;
  const err = tried.threw;
  if (err instanceof CommitOutcomeUnknown || err instanceof PoolBusy || err instanceof CheckoutTimeout || err instanceof ApplyPastClock || err instanceof ConflictsPastBound) return false;
  // pg's connection exceptions (class 08), a server shutting down (57P01 to 57P03), a statement past its timeout
  // (57014), and the server out of disk, memory, connections or another resource (class 53).
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string" && (code.startsWith("08") || code.startsWith("57P") || code === "57014" || code.startsWith("53") || CONNECTION_CODES.has(code))) return false;
  const message = err instanceof Error ? err.message : "";
  return !message.startsWith("Connection terminated") && message !== "Query read timeout";
}

/** The last move no store wrote of each secret the room holds one of. */
function movesOf(held: Held): Map<string, string> {
  return new Map([...held.unstored].flatMap(([doc, u]) => (u.movedAt === null ? [] : [[doc, u.movedAt] as const])));
}

/** The handles a document's JSON holds, its mentions' and its page links'. */
function handlesOf(ydoc: Y.Doc): ReadonlySet<string> {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  return new Set(converted === null ? [] : handleKinds(converted.json).keys());
}

function shares(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  if (a === undefined) return false;
  for (const handle of a) if (b.has(handle)) return true;
  return false;
}

/**
 * Whether a writer's read of the page, which lists every document, finds the page as the room last loaded or stored
 * it: every document under the same history, and every secret with the same anchor, in the same order. A write outside
 * the room shows here, as a save that moves a secret or changes the order of two, which keeps every history, while a
 * secret an edit added or moved that no store has written is in neither (STORE-FABLE-6).
 */
export function sameAsStored(stored: StoredPage, now: StoredRead): boolean {
  return now.histories.secrets.size === stored.histories.size - (stored.histories.has("body") ? 1 : 0) && now.secrets.length === stored.secrets.size && listedAsStored(stored, now);
}

/** A viewer's read of the page: the histories and the secrets, each with its anchor, in page order, of what it lists. */
type StoredRead = { histories: { body: string | null; secrets: ReadonlyMap<string, string | null> }; secrets: readonly { id: string; anchor: string }[] };

/**
 * Whether a viewer's read finds the documents it lists as the room last loaded or stored them: each under the same
 * history, and each secret it lists with the same anchor, in the same order among themselves. A room serves every
 * viewer its own order and anchors (STORE-OPUS-2), so a write outside it that only moves a secret or changes the order
 * of two, which keeps every history, must show here too. A secret the read does not list decides nothing, so no viewer
 * learns from what follows that a secret it cannot read moved.
 */
export function listedAsStored(stored: StoredPage, now: StoredRead): boolean {
  if (!servesStored(stored, now.histories)) return false;
  const listed = new Set(now.secrets.map((x) => x.id));
  const held = [...stored.secrets].filter(([id]) => listed.has(id)).sort(([a, x], [b, y]) => x.at - y.at || x.place - y.place || (a < b ? -1 : a > b ? 1 : 0));
  if (held.length !== now.secrets.length) return false;
  return held.every(([id, s], i) => id === now.secrets[i]!.id && Buffer.from(s.anchor).toString("base64") === now.secrets[i]!.anchor);
}

/**
 * Whether each document a viewer's access lists is under the history the room last loaded or stored it with, so the
 * room may serve that viewer. A write outside the room that no recheck has followed yet leaves another history stored,
 * and the room would serve the text from before it (ROOMS-OPUS-2).
 */
export function servesStored(stored: StoredPage, now: { body: string | null; secrets: ReadonlyMap<string, string | null> }): boolean {
  if ((stored.histories.get("body") ?? null) !== now.body) return false;
  for (const [id, history] of now.secrets) if ((stored.histories.get(id) ?? null) !== history) return false;
  return true;
}

/** What the database holds of a room's page as the room holds it right after its load, for a load that gave none, as a test's. */
function storedOf(room: Room): StoredPage {
  const histories = new Map([["body", room.body.history], ...[...room.secrets].map(([id, s]) => [id, s.history] as [string, string])]);
  return { histories, secrets: new Map([...room.secrets.keys()].map((id) => [id, placeOf(room, id)])), handles: new Map([...room.secrets].map(([id, s]) => [id, handlesOf(s.ydoc)])) };
}

/** A secret's anchor, its index in the room's body and its place, as the room holds it. */
function placeOf(room: Room, id: string): { anchor: Uint8Array; at: number; place: number } {
  const s = room.secrets.get(id)!;
  return { anchor: s.anchor, at: indexIn(room.body.ydoc, s.anchor) ?? -1, place: s.place };
}

/** What a document of a room or of the store gives a subscription, for a tab whose `have` holds its history only what it lacks. */
export type Have = { history: string; sv: string };

/**
 * Whether base64 `sv` decodes as a state vector, as each of `have`'s must, since a diff against one that does not
 * throws: such an open is the peer's fault, closed `4003` as a frame that is no message is (ROOMS-OPUS-14).
 */
export function isStateVector(sv: string): boolean {
  try {
    Y.decodeStateVector(Buffer.from(sv, "base64"));
    return true;
  } catch {
    return false;
  }
}

export function roomState(doc: RoomDoc, have: Have | undefined, writer: boolean): LiveDocState {
  const same = have !== undefined && have.history === doc.history;
  const state = same ? Y.encodeStateAsUpdate(doc.ydoc, Buffer.from(have.sv, "base64")) : Y.encodeStateAsUpdate(doc.ydoc);
  const out: LiveDocState = { history: doc.history, sv: b64(Y.encodeStateVector(doc.ydoc)), state: b64(state) };
  if (writer) out.storedSv = b64(doc.storedSv);
  if (same) out.diff = true;
  return out;
}

/** The state vector of an empty document, which a document with no state gives. */
const EMPTY_SV = b64(Y.encodeStateVector(new Y.Doc()));

/**
 * A stored document as a reader takes it with no room loaded: its state, or with no history or no usable state yet
 * none, so the reader keeps the JSON it read until a writer's open loads the document (section 5.3, Appendix J). Its
 * history goes all the same, since it names the JSON a write last gave the document, so a recheck that reads another
 * tells the subscription its JSON changed, and the recheck and the open read one value (ROOMS-ASTRA-01, ROOMS-OPUS-12).
 */
export function storedState(doc: StoredDocument, have: Have | undefined): LiveDocState {
  if (doc.state === null || doc.history === null || doc.structs === null || doc.structs < 0) return { history: doc.history, sv: EMPTY_SV, state: null };
  const sv = Y.encodeStateVectorFromUpdate(doc.state);
  if (have !== undefined && have.history === doc.history) return { history: doc.history, sv: b64(sv), state: b64(Y.diffUpdate(doc.state, Buffer.from(have.sv, "base64"))), diff: true };
  return { history: doc.history, sv: b64(sv), state: b64(doc.state) };
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/**
 * A document a load took or built, whether its store must write it, and
 * whether it was built over a stored state that held other text, or that
 * walked past the bound on Yjs's conflict loop or the apply's clock.
 */
type Taken = { ydoc: Y.Doc; history: string; built: boolean; structs: number; differed: boolean; costly: "conflicts" | "clock" | null };

/** Why a document could not be built, for its log line. */
class Unbuildable extends Error {
  readonly doc: string;
  constructor(doc: string, cause: unknown) {
    super("document unbuildable", { cause });
    this.doc = doc;
  }
}

/** A store the policies refused, as for a loader who no longer writes the page, which rolls the load back. */
class StoreRefused extends Error {}

/**
 * Takes or builds one document by Appendix J's rule. A stored state that
 * applies but holds other text than its JSON, or that walks past the
 * bound on Yjs's conflict loop or the apply's clock of `ms`, is built
 * again from the JSON, by the same path as one the counting step marked
 * unreadable. The build itself runs without the clock (D-261225-38).
 * A stored state with no history is never taken: 4c's saves, Duplicate
 * and a restore leave such states, and the first two built theirs as the
 * fixed client 1, which only pages that hold or held a secret have, so a
 * reader would learn that from its number and its size (ROOMS-FABLE-11).
 * Throws Unbuildable for JSON the schema refuses.
 */
function take(doc: string, stored: StoredDocument, draw: () => number, ms: number): Taken {
  const count = stored.state === null || stored.history === null ? null : stored.structs ?? countOf(stored.state);
  let differed = false;
  let costly: Taken["costly"] = null;
  if (stored.state !== null && stored.history !== null && count !== null && count >= 0) {
    const ydoc = liveDoc({ gc: true });
    let applied = false;
    try {
      boundedApply(ydoc, stored.state, CONFLICT_STEPS, ms);
      applied = true;
    } catch (err) {
      // Bytes that counted and then failed to apply, or walked past the bound on Yjs's conflict loop or the clock, are
      // built again from the JSON, as unreadable ones are (D-261225-34, D-261225-38).
      costly = err instanceof ConflictsPastBound ? "conflicts" : err instanceof ApplyPastClock ? "clock" : null;
    }
    if (applied && (stored.json === null || documentHolds(ydoc, stored.json))) return { ydoc, history: stored.history, built: false, structs: count, differed, costly };
    differed = applied;
    ydoc.destroy();
  }
  if (stored.json === null) throw new Unbuildable(doc, new Error("no JSON read"));
  let build: Compacted;
  try {
    build = buildAgain(stored.json, draw);
  } catch (err) {
    throw new Unbuildable(doc, err);
  }
  return { ...build, built: true, structs: structCount(Y.encodeStateAsUpdate(build.ydoc)), differed, costly };
}

function countOf(state: Uint8Array): number | null {
  try {
    return structCount(state);
  } catch {
    return null;
  }
}

/**
 * The room's load from the database (Appendix J): under the writer's
 * scope, one transaction takes the campaign's lock in shared mode, reads
 * every document with its JSON while holding the page's row, takes or
 * builds each, and stores what it built before it commits, so a reader
 * never takes a history that is not stored. The campaign's lock comes
 * first, as a save's does (section 6, rule 1): the
 * reader cleanup takes it alone and then secrets' rows before their
 * page's, the order opposite a load's, so without it the two deadlock
 * (ROOMS-OPUS-4). Each build's client comes from `draw`, which a test
 * records to hold that every client a reader meets is one it gave out
 * (ROOMS-FABLE-14). `applyMs` is the clock on a stored state's apply, for
 * tests.
 */
export function loadRoom(pool: pg.Pool, log: RoomLog, now: () => number = Date.now, draw: () => number = drawClient, applyMs: number = APPLY_CPU_MS): RoomLoad {
  const unbuildable = new Map<string, number>();
  /** Whether an unbuildable page's line is due: once a while a page, since its tabs retry each open after `busy`. */
  const due = (campaign: string, page: string): boolean => {
    const at = now();
    const last = unbuildable.get(key(campaign, page));
    if (last !== undefined && at - last < UNBUILDABLE_LOG_MS) return false;
    if (unbuildable.size >= UNBUILDABLE_KEPT) for (const [k, t] of unbuildable) if (at - t >= UNBUILDABLE_LOG_MS) unbuildable.delete(k);
    if (unbuildable.size >= UNBUILDABLE_KEPT) unbuildable.clear();
    unbuildable.set(key(campaign, page), at);
    return true;
  };
  return async (campaign, account, page) => {
    try {
      // In a request's context of its own: the load commits, and a socket's task runs in whatever request's context
      // started the executor's turn, whose later wait for a connection would then answer 500 where 429 is right
      // (ROOMS-OPUS-16).
      return await asOneRequest(() => withScope(pool, { account, campaign }, async (tx) => {
        await lockCampaignShared(tx, campaign);
        const stored = await projectDocuments(tx, campaign, page, { json: true, secrets: null, lock: true });
        if (stored === null) return { refused: "gone" } as const;
        // Each document's `secret_rev`, the body's under a null ID: a read of the revision alone, no column of a
        // page's or a secret's content.
        const revs = await tx.query<{ id: string | null; rev: number }>(
          "select null::text as id, p.secret_rev as rev from pages p where p.campaign_id = $1 and p.id = $2 union all select s.id::text, s.secret_rev from page_secrets s where s.campaign_id = $1 and s.page_id = $2",
          [campaign, page],
        );
        const secretRevs = new Map(revs.rows.map((r) => [r.id ?? "body", r.rev]));
        const taken: Array<[string, Taken]> = [];
        try {
          taken.push(["body", take("body", stored.body, draw, applyMs)]);
          for (const [id, doc] of stored.secrets) taken.push([id, take(id, doc, draw, applyMs)]);
        } catch (err) {
          for (const [, t] of taken) t.ydoc.destroy();
          throw err;
        }
        for (const [doc, t] of taken) {
          if (t.differed) log.warn({ pageId: page, ...(doc === "body" ? {} : { secretId: doc }), code: "differs" }, "document state differs from its JSON");
          if (t.costly === "conflicts") log.warn({ pageId: page, ...(doc === "body" ? {} : { secretId: doc }), code: "conflicts" }, "document state past the conflict bound");
          if (t.costly === "clock") log.warn({ pageId: page, ...(doc === "body" ? {} : { secretId: doc }), code: "clock" }, "document state past the apply clock");
        }
        const body = taken[0]![1];
        const changed = new Set<string>();
        const counts = new Map<string, HistoryRead>();
        let wrote = false;
        for (const [doc, t] of taken) {
          const s = doc === "body" ? stored.body : stored.secrets.get(doc)!;
          // The load reads every document with its JSON, which no stored row leaves null. A taken history keeps the build
          // count stored beside it, so a reload never raises its bound (D-261222-40). Only a state the counting step has
          // not reached lacks one, and it takes its count, as that step gives it.
          const state = t.built ? Buffer.from(Y.encodeStateAsUpdate(t.ydoc)) : s.state!;
          counts.set(doc, { build: t.built ? t.structs : (s.build ?? t.structs), json: jsonBytesOf(s.json!), bytes: state.length });
          if (!t.built) continue;
          changed.add(doc);
          wrote = true;
          const done =
            doc === "body"
              ? await tx.query("update pages set body_ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where campaign_id = $1 and id = $2", [campaign, page, state, t.history, t.structs])
              : await tx.query("update page_secrets set ydoc = $4, ydoc_id = $5, ydoc_structs = $6, ydoc_build_structs = $6 where campaign_id = $1 and page_id = $2 and id = $3", [campaign, page, doc, state, t.history, t.structs]);
          if (done.rowCount !== 1) throw new StoreRefused();
        }
        const built = new Map<string, Uint8Array>();
        if (body.built && stored.secrets.size > 0) {
          for (const [id, anchor] of anchorsIn(body.ydoc, [...stored.secrets].map(([id, s]) => ({ id, at: s.at })))) built.set(id, anchor);
          const ids = [...built.keys()];
          await tx.query("update page_secrets s set anchor = v.a from unnest($3::uuid[], $4::bytea[]) as v (id, a) where s.campaign_id = $1 and s.page_id = $2 and s.id = v.id", [
            campaign,
            page,
            ids,
            ids.map((id) => Buffer.from(built.get(id)!)),
          ]);
        }
        if (wrote) await tx.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1 and id = $2", [campaign, page]);
        const gone = await tx.query<{ id: string }>("select d.id::text as id from page_deleted_secrets d where d.campaign_id = $1 and d.page_id = $2", [campaign, page]);
        const deleted = new Set(gone.rows.map((r) => r.id).filter((id) => !stored.secrets.has(id)));
        const takenDoc = (doc: string, t: Taken): RoomDoc => ({ ydoc: t.ydoc, history: t.history, storedSv: Y.encodeStateVector(t.ydoc), count: countHistory(t.ydoc, counts.get(doc)!), built: t.built, secretRev: secretRevs.get(doc) ?? 0 });
        const secretOf = (id: string, t: Taken): RoomSecret => {
          const s = stored.secrets.get(id)!;
          return { ...takenDoc(id, t), anchor: built.get(id) ?? new Uint8Array(s.anchor), place: s.place };
        };
        const room: Room = { campaign, page, loader: account, client: draw(), owner: stored.ownerId, body: takenDoc("body", body), secrets: new Map(taken.slice(1).map(([id, t]) => [id, secretOf(id, t)])), handles: new Map(), deleted };
        const onDisk: StoredPage = {
          histories: new Map(taken.map(([doc, t]) => [doc, t.history])),
          secrets: new Map([...stored.secrets].map(([id, s]) => [id, { anchor: built.get(id) ?? new Uint8Array(s.anchor), at: s.at, place: s.place }])),
          handles: new Map([...stored.secrets].map(([id, s]) => [id, new Set(handleKinds(s.json).keys())])),
        };
        return { room, changed, rev: stored.rev, stored: onDisk };
      }));
    } catch (err) {
      if (err instanceof StoreRefused) return { refused: "busy" };
      if (!(err instanceof Unbuildable)) throw err;
      if (due(campaign, page)) log.error({ pageId: page, ...(err.doc === "body" ? {} : { secretId: err.doc }), code: "unbuildable" }, "document unbuildable");
      return { refused: "busy" };
    }
  };
}
