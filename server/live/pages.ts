import { createHash } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import { BUSY_CLOSE_MS, BUSY_GAP_MS, BUSY_RETRY_S, CLOSE, PAGES_A_SOCKET } from "#shared/live/limits.ts";
import type { ClosedWhy, LiveDocState, LiveFacts, LiveMode, LiveSecret, LiveSecretDoc, ModeMessage, ModeWhy, OpenedMessage, StoredMessage, UnstoredWhy, UpdateMessage } from "#shared/live/messages.ts";
import { PREVIEW_PARTY } from "#shared/preview.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { PoolBusy } from "../db.ts";
import { projectDocuments, projectLive, projectLiveFacts, type LiveAccess, type StoredDocuments } from "../pages/project.ts";
import { indexIn } from "../pages/secrets.ts";
import type { HistoryCount } from "./compact.ts";
import { deliverPage, type OverloadLog, type SendBuffers, type Subscriber, type SubscriptionMessage } from "./deliver.ts";
import type { Executors } from "./executor.ts";
import type { Seat } from "./registry.ts";
import { countFor, docOf, listedAsStored, markOf, roomState, sameAsStored, storedState, type Have, type Loaded, type Room, type RoomDoc, type Rooms, type StoredPage } from "./rooms.ts";

/**
 * Pages opened over the socket (docs/design/m5-coediting.md, sections 1,
 * 5.2, 5.9 and 5.10): the access table and everything that keeps it exact.
 *
 * Each socket holds at most 4 pages open, one subscription each, with the
 * mode the projection gave it, read or edit, its reason, and the secrets
 * its viewer reads, and for a preview the previewed viewer. An `open` runs
 * on the campaign's executor as a task of the socket's account, its read
 * and its join in one task, so an open never reads before a change of
 * access and joins after its recheck. A `close` ends the subscription and
 * any open of the page at once, and only its empty task queues, for its
 * place in the account's bounds (D-261224-2). An open reads the page under
 * its viewer's scope, a preview's under `withReadOnlyScope()` with
 * `hoard.preview` set (D-261222-154), and a page its viewer may not read
 * answers `closed` with `gone` before anything is reserved, whatever the
 * reason (D-261222-119).
 *
 * A hold's recheck, and every 60 seconds the executor's own check
 * (server/live/rechecks.ts), read each viewer's pages once with
 * `projectLive()`, each account and each previewed viewer, a page hold's
 * page alone, and apply the difference: `closed` with `gone` for a page it
 * lost, `mode` for a mode or a reason that changed, with the page's facts
 * and a writer's revision, and `update` for secrets gained or lost with
 * the page's whole facts as the viewer now reads them (D-261223-138), and
 * for the new anchors of secrets it reads that a save moved.
 *
 * Each subscription keeps the history of each document it holds. `opened`
 * gives each document the viewer reads with its history and state, from
 * the page's room when one is loaded, which a writer's open loads, and
 * from the stored states otherwise (section 5.3). While a room is loaded,
 * the secrets' order and anchors are the room's, for every viewer, and a
 * writer also takes the secrets no store has written yet. A load that
 * gives a document a new history sends `reset` to each other subscription
 * holding it, and the new anchors of a body built again to each reader of
 * those secrets. A recheck that finds a document of another history than the
 * one a subscription holds, as a write of its JSON outside a store leaves,
 * ends that subscription with `busy`, so its tab opens the page again and
 * takes the document as it now is.
 *
 * A store that compacts a document (section 7, D-261222-149) sends each
 * subscription holding its old history `reset` with the document built
 * again, after the commit, and the new anchors of a body built again to each
 * reader of the secrets. Its `rebase` is true only for a subscription that
 * was sent every change the old document holds, so no tab writes its
 * unsent changes over a change it never applied.
 */

/** One open page of a socket. */
export type Subscription = {
  readonly page: string;
  /** The number of the open it came from, which the `closed` that ends it carries (D-261225-1). */
  readonly o: number;
  /** The previewed viewer, `party` or a Player's account ID, or null for the socket's own. */
  readonly preview: string | null;
  mode: LiveMode;
  /** Why a viewer reads a page, null in edit mode, which a `mode` carries when it changes, as the mode does. */
  why: ModeWhy | null;
  /** The secrets the viewer reads, in its order. */
  secrets: string[];
  /**
   * The anchor last sent for each secret the viewer reads, by ID, so a save that moves one sends its new anchor. Empty
   * while the body it holds has no state, since an anchor says nothing without it (STORED-DOCS-OPUS-11).
   */
  anchors: Map<string, string>;
  /**
   * Whether it holds the body's state, which every anchor points into, so it takes anchors. Its history says nothing of
   * that, since a write gives a document a history with no state (ROOMS-ASTRA-01).
   */
  bodyState: boolean;
  /** The history of each document it holds, `body` or a secret's ID, which names its JSON with a state or without, null for one with none yet. */
  docs: Map<string, string | null>;
  /**
   * For each document it holds a state of, the count it was last brought up to: the room document's count
   * (`countFor()`) and that count's changes, by its `opened`, the `update` that gave it the document, or a `reset`, and
   * from the edit's wiring on by each relay it was sent, which raises an entry only from the count right before it and
   * only where it names the room's count. `of` is null for a document taken from what is stored with no room loaded. A
   * document handed out with no state has no entry. A compaction's `reset` rebases only where this names the old
   * document's count and its changes. A count names one load of the room: the next load takes the same history under a
   * count of its own, starting at 0, and `LivePages.loaded()` moves each entry that was current to it, so a number
   * from a room that went never reads as one of the next (LHS-OPUS-1, HIST-FABLE-1).
   */
  sent: Map<string, Sent>;
  /** A digest of the facts last sent, so a document's change that changes them sends them, and one that does not sends nothing. */
  facts: string;
  /** What the edit's wiring keeps of it, from its open. */
  edits: SubscriptionEdits;
};

/**
 * What the edit's wiring keeps of a subscription (section 5.5, D-261225-36): the key the guard knows it by, the stream
 * its open named, an ID the tab's page object drew for itself, null where it named none, and its two mode numbers. `m`
 * is raised by each `mode` and each `busy`, and an edit is compared with it as it arrives. `turnM` is raised by each
 * `mode` and each `busy` given at an edit's turn, and a queued edit is compared with it at its turn, so a `busy` given
 * at arrival holds back only what arrives after it, while the edits queued ahead of it go on. Each keeps the seconds its
 * last `busy` asked the tab to wait. `modeM` is the number of the last change of mode, which tells an edit that crossed
 * a mode change from one that only crossed a `busy`. `no` is the number of the last relay it was sent, 0 after its
 * `opened`. `dropping` says which of its edits a refusal other than `busy` drops until its tab opens the page again:
 * `later` those that arrive after a refusal at arrival, `all` those queued too after a refusal at a turn.
 */
export type SubscriptionEdits = { readonly key: number; readonly stream: string | null; m: number; retry: number; turnM: number; turnRetry: number; modeM: number; no: number; dropping: "later" | "all" | null };

/** Each subscription's key, once across the server. */
let subscriptionKeys = 0;

/** A subscription's count of one document (`Subscription.sent`). */
export type Sent = { of: HistoryCount | null; changes: number };

/** What the access table needs of a socket. */
export type PageSocket = Omit<Subscriber, "pages"> & {
  readonly campaign: string;
  readonly seat: Seat;
  /** The tab `hello` named, whose highest accepted edit number a `stored` carries. */
  readonly tab: string | null;
  readonly pages: Map<string, Subscription>;
  /**
   * Each page an open is queued for or reading, with the open's number and
   * how to take it out of the queue. The 4 count these pages with those
   * held, each once.
   */
  readonly opening: Map<string, Opening>;
  /** Tasks queued and not yet started, which leave the queue with the socket. */
  readonly waiting: Set<() => boolean>;
  /** The last mode number given, raised by each `opened` and `mode`, so no number is reused on a socket. */
  modes: number;
  /**
   * When the socket first met its account's own waiting bounds, with no
   * admitted task and no gap of `BUSY_GAP_MS` between refusals since, else
   * null.
   */
  busySince: number | null;
  /** When the socket last met its account's own waiting bounds, else null. */
  busyLast: number | null;
  /** The most pages open at once. */
  mostPages: number;
};

/** An open waiting for its turn, or reading. */
export type Opening = { readonly o: number; readonly leave: () => boolean };

/** Who reads: an account, alone or previewing. */
export type Viewer = { account: string; preview: string | null };

/** One viewer's access to pages, the facts of those `factsFor` names from it, and the stored documents `docsFor` names, read in one transaction. */
export type AccessFound = { access: Map<string, LiveAccess>; facts: Map<string, LiveFacts>; docs: Map<string, StoredDocuments> };

/** A page whose stored documents a read takes, the body and the secrets named. */
export type DocsWanted = { page: string; secrets: readonly string[] };

/**
 * Reads one viewer's access to `pages`, and in the same read the facts of
 * the pages `factsFor` names from it and the stored documents `docsFor`
 * names, or null for a preview its DM may no longer take.
 */
export type AccessRead = (
  campaign: string,
  viewer: Viewer,
  pages: readonly string[],
  factsFor: (access: Map<string, LiveAccess>) => string[],
  docsFor?: (access: Map<string, LiveAccess>) => DocsWanted[],
) => Promise<AccessFound | null>;

export type LivePagesDeps = {
  read: AccessRead;
  /**
   * Whether a write on `page`, or on the whole campaign, whose outcome a settle left unknown is still followed
   * (server/live/holds.ts), so an open of the page answers `busy` until the follow reads it final (D-261225-2).
   */
  followed: (campaign: string, page: string) => boolean;
  executors: Executors;
  rooms: Rooms;
  /** The campaign's sockets open and not closing, those a load's `reset` reaches. */
  socketsOf: (campaign: string) => readonly PageSocket[];
  /** The campaign's current DMs, read under the scope of the first of `readers` still a member, as a room's last store finds them (D-261222-19). */
  dms: (campaign: string, readers: readonly string[]) => Promise<readonly string[]>;
  buffers: SendBuffers;
  log: OverloadLog & { error(fields: Record<string, unknown>, msg: string): void };
  close: (s: PageSocket, code: number, reason: string) => void;
  now: () => number;
  /** The edit door's guard, which knows each subscription in edit mode from its open or its turn to edit mode until it ends (`EditDoor.meet()`). */
  door: { meet(campaign: string, page: string, sub: number, last: number): void; leave(campaign: string, page: string, sub: number): void };
};

export class LivePages {
  readonly #d: LivePagesDeps;

  constructor(deps: LivePagesDeps) {
    this.#d = deps;
  }

  /** Whether the page's room is loaded, or a socket of the campaign holds the page or is opening it. */
  live(campaign: string, page: string): boolean {
    if (this.#d.rooms.get(campaign, page) !== null) return true;
    return this.#d.socketsOf(campaign).some((s) => s.pages.has(page) || s.opening.has(page));
  }

  /** A socket closed: its waiting tasks leave the queue and its subscriptions go. */
  detach(s: PageSocket): void {
    for (const leave of s.waiting) leave();
    s.waiting.clear();
    s.opening.clear();
    const editing = [...s.pages.values()].filter((sub) => sub.mode === "edit").map((sub) => sub.page);
    for (const sub of s.pages.values()) this.#left(s, sub);
    s.pages.clear();
    for (const page of editing) this.#editors(s.campaign, page, s);
  }

  /**
   * `open`: one page more than 4 answers `too_many_pages` before anything
   * is read, so the answer never depends on the page. Opening a page the
   * socket holds or is opening replaces it: only the latest open of a page
   * joins.
   */
  open(s: PageSocket, page: string, preview: string | null, o: number, bytes: number, have: Readonly<Record<string, Have>> = {}, stream: string | null = null): void {
    if (!s.pages.has(page) && !s.opening.has(page) && placesTaken(s) >= PAGES_A_SOCKET) {
      this.#closed(s, page, o, "too_many_pages");
      return;
    }
    s.opening.get(page)?.leave();
    // Set before the task can start, since a task never starts inside the executor's `queue()`.
    let opening: Opening | null = null;
    const leave = this.task(s, bytes, async () => {
      try {
        await this.#join(s, page, preview, o, have, () => s.opening.get(page) === opening, stream);
      } finally {
        if (s.opening.get(page) === opening) s.opening.delete(page);
      }
    });
    if (leave === null) {
      // The tab reads the page as closed, so a subscription it held goes too, and an earlier open still reading never joins.
      s.opening.delete(page);
      this.#lost(s, page, o, "busy", BUSY_RETRY_S);
      return;
    }
    opening = { o, leave };
    s.opening.set(page, opening);
  }

  /**
   * `close`: the subscription and any open of the page go at once, so
   * nothing about the page reaches the tab after its close, and losing a
   * page early only narrows what the socket receives (D-261224-2). The task
   * still queues, for its place in the account's bounds alone.
   */
  close(s: PageSocket, page: string, bytes: number): void {
    s.opening.get(page)?.leave();
    s.opening.delete(page);
    const editing = s.pages.get(page)?.mode === "edit";
    this.#gone(s, page);
    if (editing) this.#editors(s.campaign, page, s);
    this.task(s, bytes, async () => {});
  }

  /**
   * Reads again the subscriptions a recheck covers, on the campaign's
   * executor: those on one page, or with `page` null every subscription of
   * `sockets`, and applies the difference, after the rooms it covers are
   * read again. A failed read throws, and its caller ends the sockets.
   */
  async recheck(campaign: string, sockets: readonly PageSocket[], page: string | null): Promise<void> {
    const loads = await this.#refresh(campaign, page);
    const states = new Map<RoomDoc, string>();
    await this.#applyAll(campaign, sockets, page, loads, states);
    for (const load of loads.values()) this.#resetLine(load, "save", states);
    for (const room of this.#d.rooms.list(campaign, page)) this.#editors(campaign, room.page, null);
  }

  /**
   * A room unloaded holding changes no store took, in `docs`: each subscription holding one of them ends `busy`, so a
   * writer opens again and sends its changes anew and a reader takes what the server holds, while one holding only
   * stored documents notices nothing, so a body's reader learns nothing of a hidden secret's changes (M5D-ASTRA-33,
   * M5D-OPUS-56). One with an open of the page queued goes without a word, since that open answers for itself. Answers
   * how many it ended.
   */
  lost(room: Room, docs: ReadonlySet<string>): number {
    let closed = 0;
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (!sub || ![...docs].some((doc) => sub.docs.has(doc))) continue;
      closed++;
      if (s.opening.has(room.page)) this.#gone(s, room.page);
      else this.#lost(s, room.page, sub.o, "busy", BUSY_RETRY_S);
    }
    return closed;
  }

  /**
   * A room's store found another revision (section 5.8): the room is out of the registry, with its changes no store
   * took in `docs`, whose holders end as at an unload. The page then loads again from what is stored, under the scope
   * of a writer who still writes it, and each subscription takes the `reset` of each document the load built that its
   * viewer's access, read again, still lists, in the store's own task. A failed read or load leaves the room unloaded,
   * and the next recheck ends the subscriptions whose documents no longer match what is stored.
   */
  async changed(room: Room, docs: ReadonlySet<string>): Promise<void> {
    this.lost(room, docs);
    const { campaign, page } = room;
    try {
      const { account, now } = await this.#writerOf(campaign, room);
      if (!now?.edit || this.#d.rooms.get(campaign, page) !== null) return;
      const loaded = await this.#d.rooms.open(campaign, account, page);
      if ("refused" in loaded) return;
      const states = new Map<RoomDoc, string>();
      await this.#applyAll(campaign, this.#d.socketsOf(campaign), page, new Map([[page, loaded]]), states);
      this.#resetLine(loaded, "guard", states);
      this.#editors(campaign, page, null);
    } catch (err) {
      if (!(err instanceof PoolBusy)) this.#d.log.error({ err, campaignId: campaign, pageId: page }, "room load failed");
    }
  }

  /**
   * A load registered the page's room, inside `Rooms.open()`, so no caller of it skips this: each subscription holding
   * one of the room's documents under the history the load took, whatever the load built, moves to the document's new
   * count at its start where its entry was current, taken from what is stored or sent every change of the count it
   * names. Any other entry stays as it is, and no entry stays none. A room that went never moves its count again, so a
   * subscription it left behind stays behind through every later load, where an entry dropped at one load would read
   * as current at the next (LHS-OPUS-8).
   */
  loaded(room: Room): void {
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (sub === undefined) continue;
      // A load starts the room's guard with no records: each subscription in edit mode meets it with every relay it
      // was sent, which the new room's records never hold.
      if (sub.mode === "edit") this.#d.door.meet(room.campaign, room.page, sub.edits.key, sub.edits.no);
      for (const [doc, at] of sub.sent) {
        const held = docOf(room, doc);
        if (held === undefined || sub.docs.get(doc) !== held.history || (at.of !== null && at.of.changes !== at.changes)) continue;
        const count = countFor(held);
        if (count !== null) sub.sent.set(doc, { of: count, changes: count.changes });
      }
    }
  }

  /** `room reset`, for a load that followed a write outside the room or a store's guard, with the bytes of the states its resets sent. */
  #resetLine(load: Extract<Loaded, { room: Room }>, why: "save" | "guard", states: ReadonlyMap<RoomDoc, string>): void {
    let bytes = 0;
    for (const doc of load.changed) {
      const held = docOf(load.room, doc);
      const state = held === undefined ? undefined : states.get(held);
      if (state !== undefined) bytes += Buffer.byteLength(state, "base64");
    }
    this.#d.log.warn({ campaignId: load.room.campaign, pageId: load.room.page, why, bytes }, "room reset");
  }

  /** Applies each viewer's access, read again, to the subscriptions of `sockets` on the page, or on every page with `page` null, with the `reset`s of `loads`. */
  async #applyAll(campaign: string, sockets: readonly PageSocket[], page: string | null, loads: ReadonlyMap<string, Extract<Loaded, { room: Room }>>, states = new Map<RoomDoc, string>()): Promise<void> {
    const viewers = new Map<string, { viewer: Viewer; subs: Array<{ s: PageSocket; sub: Subscription }> }>();
    for (const s of sockets) {
      if (s.closing || s.seat.ended) continue;
      for (const sub of s.pages.values()) {
        if (page !== null && sub.page !== page) continue;
        const key = `${s.account} ${sub.preview ?? ""}`;
        let group = viewers.get(key);
        if (!group) viewers.set(key, (group = { viewer: { account: s.account, preview: sub.preview }, subs: [] }));
        group.subs.push({ s, sub });
      }
    }
    for (const { viewer, subs } of viewers.values()) await this.#apply(campaign, viewer, subs, loads, states);
  }

  /**
   * Unloads the rooms a recheck covers, the page's or with `page` null the campaign's, when the recheck's read failed or
   * its write's outcome stayed unknown: the write may have changed what they hold, and an open that takes a stale room
   * serves the text from before it (ROOMS-OPUS-2).
   */
  unload(campaign: string, page: string | null): void {
    for (const room of this.#d.rooms.list(campaign, page)) this.#d.rooms.unload(campaign, room.page, "unknown");
  }

  /**
   * Ends `page`'s subscription on every socket that holds it, with no read, as a hold whose outcome stayed unknown must
   * (D-261223-134), and answers how many it ended. One with no open of the page queued behind it answers `busy` with its
   * retry, not `gone`, so the tab opens the page again, and none deletes its device copy for a write that may never have
   * landed. One with an open queued goes without a word, since the tab waits for that open's answer, and the open stays
   * queued: it reads for itself, as a retry would, `gone` without access and `busy` while the write is followed, so
   * nothing here tells a hidden page from a missing one (D-261225-2).
   */
  drop(campaign: string, sockets: readonly PageSocket[], page: string): number {
    let dropped = 0;
    for (const s of sockets) {
      const held = s.pages.get(page);
      if (!held) continue;
      dropped++;
      if (s.opening.has(page)) this.#gone(s, page);
      else this.#lost(s, page, held.o, "busy", BUSY_RETRY_S);
    }
    // The write may have changed the page's JSON, so no later open takes the room as it was. After the ends above, which
    // the unload's own ends of the holders of its unstored documents would otherwise take from this count.
    this.#d.rooms.unload(campaign, page, "unknown");
    return dropped;
  }

  /**
   * Queues a task of the socket's account, answering how to take it out, or null past the account's bounds, which counts
   * toward `4011`, or past the server's cap, which does not.
   */
  task(s: PageSocket, bytes: number, fn: () => Promise<void>): (() => boolean) | null {
    let leave: (() => boolean) | null = null;
    const queued = this.#d.executors.queue(s.campaign, s.account, bytes, (release) => {
      if (leave) s.waiting.delete(leave);
      if (s.closing) {
        release();
        return;
      }
      fn()
        .catch((err: unknown) => {
          this.#d.log.error({ err, campaignId: s.campaign, accountId: s.account, socketId: s.id }, "live task failed");
          this.#d.close(s, CLOSE.internal, "internal error");
        })
        .finally(release);
    });
    if ("refused" in queued) {
      // The server's cap answers `busy` alone: only the account's own bounds count toward `4011` (D-261222-161).
      if (queued.refused === "server") {
        this.#d.log.warn({ cap: "waiting", bytes: this.#d.executors.input.total }, "server overload");
        return null;
      }
      const now = this.#d.now();
      if (s.busySince === null || s.busyLast === null || now - s.busyLast >= BUSY_GAP_MS) s.busySince = now;
      s.busyLast = now;
      if (now - s.busySince >= BUSY_CLOSE_MS && !s.closing) {
        this.#d.log.warn({ campaignId: s.campaign, accountId: s.account, socketId: s.id, rate: "waiting" }, "socket abuse");
        this.#d.close(s, CLOSE.waiting, "waiting");
      }
      return null;
    }
    s.busySince = null;
    s.busyLast = null;
    const taken = (leave = () => {
      s.waiting.delete(taken);
      return queued.leave();
    });
    s.waiting.add(taken);
    return taken;
  }

  /**
   * The room of an edit's page where its room went, as one that unloaded idle leaves its writers' subscriptions, loaded
   * again in the edit's own task as an open loads it, the sender's own subscription taking the resets of what the load
   * built anew (section 5.8). Answers the room; `busy` where none can load now, which the edit answers at its turn;
   * `read_only` where the viewer no longer writes the page; or null where the subscription ended, as with its page
   * gone, or is no longer the socket's.
   */
  async roomForEdit(s: PageSocket, sub: Subscription): Promise<Room | "busy" | "read_only" | null> {
    const latest = () => !s.closing && s.pages.get(sub.page) === sub;
    const got = await this.#roomFor(s, sub.page, sub.preview, latest, true);
    if (got === null || !latest()) return null;
    if ("lost" in got) {
      if (got.lost !== "busy") this.#lost(s, sub.page, sub.o, got.lost, got.retry);
      // Counted once the subscription ended, so a room whose only editor it was unloads after its time (OPUS-16, FABLE-15).
      this.#editors(s.campaign, sub.page, null);
      return got.lost === "busy" ? "busy" : null;
    }
    if (got.room === null) return "read_only";
    this.#editors(s.campaign, sub.page, null);
    return got.room;
  }

  /**
   * A viewer's access to the page and, for a writer, its room, loaded where none stands, in the caller's task, for an
   * open's join and for an edit whose room went alike (section 5.8): a page a write still follows answers `busy` after
   * the read, a room loaded before whose stored page a write moved is rechecked and answers `busy`, the load runs under
   * the viewer's scope, each other holder of a document the load built takes it, the caller's own subscription too
   * where `self`, since no `opened` carries it there, and a revision that moved between the read and the load is read
   * again once. Answers the read, the access and facts and the room, for a reader the one loaded and null where none
   * is, since a reader loads none; what the caller's subscription loses, with its wait; or null where the caller is no
   * longer the page's latest.
   */
  async #roomFor(s: PageSocket, page: string, preview: string | null, latest: () => boolean, self: boolean): Promise<{ read: AccessFound; access: LiveAccess; facts: LiveFacts; room: Room | null } | { lost: ClosedWhy; retry?: number } | null> {
    // Asked before the read: a follow that ends during it leaves `busy`, which a retry corrects, never a stale join.
    const followed = this.#d.followed(s.campaign, page);
    const viewer = { account: s.account, preview };
    let read: AccessFound | null;
    try {
      read = await this.#d.read(
        s.campaign,
        viewer,
        [page],
        (access) => (access.has(page) ? [page] : []),
        (access) => {
          const a = access.get(page);
          return a && !a.edit && this.#d.rooms.get(s.campaign, page) === null ? [{ page, secrets: a.secrets.map((x) => x.id) }] : [];
        },
      );
    } catch (err) {
      // No free connection is the server's to answer: the tab opens the page again, and its other pages stay.
      if (!(err instanceof PoolBusy)) throw err;
      if (s.closing || s.seat.ended || !latest()) return null;
      return { lost: "busy", retry: BUSY_RETRY_S };
    }
    let access = read?.access.get(page);
    let facts = read?.facts.get(page);
    if (s.closing || s.seat.ended || !latest()) return null;
    if (!read || !access || !facts) return { lost: "gone" };
    if (followed) return { lost: "busy", retry: BUSY_RETRY_S };
    let room: Room | null = this.#d.rooms.get(s.campaign, page);
    const onDisk = this.#d.rooms.stored(s.campaign, page);
    if (room !== null && onDisk !== null && !listedAsStored(onDisk, access)) {
      try {
        await this.recheck(s.campaign, this.#d.socketsOf(s.campaign), page);
      } catch (err) {
        if (!(err instanceof PoolBusy)) this.#d.log.error({ err, campaignId: s.campaign, pageId: page }, "page recheck failed");
        this.unload(s.campaign, page);
      }
      if (s.closing || s.seat.ended || !latest()) return null;
      return { lost: "busy", retry: BUSY_RETRY_S };
    }
    if (access.edit) {
      let loaded: Loaded;
      try {
        loaded = await this.#d.rooms.open(s.campaign, s.account, page);
      } catch (err) {
        if (!(err instanceof PoolBusy)) throw err;
        loaded = { refused: "busy" };
      }
      if ("refused" in loaded) {
        if (s.closing || s.seat.ended || !latest()) return null;
        return loaded.refused === "busy" ? { lost: "busy", retry: BUSY_RETRY_S } : { lost: loaded.refused };
      }
      // Others holding a document the load built take it whatever becomes of this open, as from a recheck's load: each
      // viewer's access and facts are read again first, so a reader never holds a new text with the old links and
      // images, and a document it no longer reads goes no further (ROOMS-ASTRA-02, ROOMS-OPUS-19). A read that fails
      // closes those subscriptions `busy`, since they hold a history no longer stored. Only they are read: a first load
      // changes no access, only the histories of what it built, so a subscription holding none of those, as a Player's
      // beside a secret only the DMs read, has nothing to take, and neither the read nor its failure reaches it
      // (ROOMS-OPUS-23, ROOMS-FABLE-16).
      const built = [...loaded.changed];
      const others = this.#d.socketsOf(s.campaign).filter((x) => {
        const sub = x === s && !self ? undefined : x.pages.get(page);
        return sub !== undefined && built.some((doc) => sub.docs.has(doc));
      });
      if (others.length > 0) {
        try {
          await this.#applyAll(s.campaign, others, page, new Map([[page, loaded]]));
        } catch (err) {
          if (!(err instanceof PoolBusy)) this.#d.log.error({ err, campaignId: s.campaign, pageId: page }, "page recheck failed");
          for (const x of others) {
            const sub = x.pages.get(page);
            if (sub && !x.closing) this.#lost(x, page, sub.o, "busy", BUSY_RETRY_S);
          }
        }
      }
      if (s.closing || s.seat.ended || !latest()) {
        // The room stays loaded, and its count of editors goes to the rooms as a close's would, so with none left it
        // unloads after its time (ROOMS-ASTRA-05, ROOMS-OPUS-10).
        this.#editors(s.campaign, page, s.closing || s.seat.ended ? s : null);
        return null;
      }
      if (loaded.rev !== null && loaded.rev !== access.rev) {
        // A save that committed between the open's read and its load gave the room text that read does not match, as a
        // secret the save added that the access lacks, so the access is read again, once. A page that moved again
        // meanwhile answers `busy`, and that save's own recheck follows it (ROOMS-OPUS-6, D-261225-11).
        let again: AccessFound | null;
        try {
          again = await this.#d.read(s.campaign, viewer, [page], (a) => (a.has(page) ? [page] : []));
        } catch (err) {
          if (!(err instanceof PoolBusy)) throw err;
          again = null;
        }
        const now = again?.access.get(page);
        const nowFacts = again?.facts.get(page);
        if (s.closing || s.seat.ended || !latest()) {
          this.#editors(s.campaign, page, s.closing || s.seat.ended ? s : null);
          return null;
        }
        // The caller counts the editors once it has ended what its subscription lost (OPUS-16, FABLE-15).
        if (!now?.edit || !nowFacts || now.rev !== loaded.rev) return again !== null && !now ? { lost: "gone" } : { lost: "busy", retry: BUSY_RETRY_S };
        access = now;
        facts = nowFacts;
      }
      room = loaded.room;
    }
    return { read: read!, access, facts, room };
  }

  /**
   * An open's read and join, in one task, so no recheck falls between them. An open no longer the page's latest joins
   * nothing. A page a write still followed covers answers `busy` after the read, and only with access, so it names no
   * page its viewer cannot read (D-261225-2). A writer's open loads the page's room, in the same task, and a reader's
   * takes the room's documents when one is loaded and the stored ones, read with its access, otherwise. A room loaded
   * before the open whose histories, or whose secrets' anchors and order, are not those the open's own read gives as
   * stored, for the documents its viewer reads, as a write no recheck has followed yet leaves it, has the page
   * rechecked in the same task, and the open answers `busy`, so its tab opens the page again from the room as the
   * recheck left it (ROOMS-OPUS-2, ROOMS-FABLE-1).
   */
  async #join(s: PageSocket, page: string, preview: string | null, o: number, have: Readonly<Record<string, Have>>, latest: () => boolean, stream: string | null = null): Promise<void> {
    if (s.closing || s.seat.ended || !latest()) return;
    const got = await this.#roomFor(s, page, preview, latest, false);
    if (got === null) return;
    if ("lost" in got) {
      this.#lost(s, page, o, got.lost, got.retry);
      // Counted once the subscription ended, as a socket that held the page in edit mode and opened it again lost it, so
      // a room whose only editor it was unloads after its time (OPUS-16, FABLE-15).
      this.#editors(s.campaign, page, null);
      return;
    }
    const { read, access, facts, room } = got;
    const stored = read?.docs.get(page) ?? null;
    const writer = access.rev !== null;
    const body = docState(room, stored, "body", have.body, writer);
    // A body with no state takes no anchors: after a hide's rewrite with no room held, or under a state marked −1, a save
    // makes every anchor again in a build, and a reader would meet other bytes for a secret no one changed.
    const anchored = body.state !== null;
    const given = secretsOf(room, this.#d.rooms.stored(s.campaign, page), this.#d.rooms.unwritten(s.campaign, page), access);
    const secrets: LiveSecretDoc[] = given.map((x) => ({ id: x.id, ...(anchored ? { anchor: x.anchor } : {}), ...docState(room, stored, x.id, have[x.id], writer) }));
    const m = ++s.modes;
    const sub: Subscription = { page, o, preview, mode: access.edit ? "edit" : "read", why: access.why, secrets: secrets.map((x) => x.id), anchors: new Map(), bodyState: anchored, docs: new Map(), sent: new Map(), facts: factsDigest(facts), edits: { key: ++subscriptionKeys, stream, m, retry: 0, turnM: m, turnRetry: 0, modeM: m, no: 0, dropping: null } };
    if (anchored) for (const x of given) sub.anchors.set(x.id, x.anchor);
    hold(sub, "body", body, room === null ? null : docOf(room, "body"));
    for (const x of secrets) hold(sub, x.id, x, room === null ? null : docOf(room, x.id));
    const before = s.pages.get(page);
    if (before !== undefined) this.#left(s, before);
    s.pages.set(page, sub);
    s.mostPages = Math.max(s.mostPages, s.pages.size);
    const opened: OpenedMessage = { t: "opened", page, o, mode: sub.mode, m, body, secrets, facts };
    if (access.rev !== null) opened.rev = access.rev;
    this.#send(s, opened);
    if (sub.mode === "edit" && room !== null) this.#d.door.meet(s.campaign, page, sub.edits.key, 0);
    if (sub.mode === "edit") {
      this.#d.rooms.editors(s.campaign, page, 1);
      this.#unstoredFor(s, sub);
    }
  }

  /**
   * A store committed (section 5.8): each edit-mode subscription holding a document it wrote, under the history the
   * room holds, hears `stored` with the page's revision and, for those documents alone, the state vector stored and
   * its tab's highest edit number the room accepted. A store takes every change the room holds when it starts, so that
   * number is the tab's watermark for each document it wrote. A tab with no edit accepted gets no number, and a tab is
   * its account's, so another account's tab of the same ID hears none of its numbers (STORE-FABLE-10).
   */
  stored(room: Room, rev: number, docs: ReadonlyMap<string, Uint8Array>, marks: ReadonlyMap<string, number>): void {
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (sub === undefined || !writing(sub)) continue;
      const n = s.tab === null ? undefined : marks.get(markOf(s.account, s.tab));
      const named: StoredMessage["docs"] = {};
      for (const [doc, sv] of docs) if (holdsAsRoom(sub, room, doc)) named[doc] = { sv: Buffer.from(sv).toString("base64"), ...(n === undefined ? {} : { n }) };
      if (Object.keys(named).length > 0) this.#send(s, { t: "stored", page: room.page, rev, docs: named });
    }
  }

  /** The tabs, by `markOf()`, with a socket that holds the room's page, in any mode. */
  tabs(room: Room): Set<string> {
    const out = new Set<string>();
    for (const s of this.#d.socketsOf(room.campaign)) if (s.tab !== null && s.pages.has(room.page)) out.add(markOf(s.account, s.tab));
    return out;
  }

  /** A document's store was refused: each edit-mode subscription holding it hears `unstored` with the reason (section 5.8, D-261222-140). */
  unstored(room: Room, doc: string, why: UnstoredWhy): void {
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (sub !== undefined && writing(sub) && holdsAsRoom(sub, room, doc)) this.#send(s, { t: "unstored", page: room.page, doc, why });
    }
  }

  /**
   * The `unstored` of each document the subscription holds whose store the room was refused, or of those in `only`, for
   * one that opened in edit mode, turned to it or gained a secret since the refusal, which the room tells nobody again
   * until the reason changes.
   */
  #unstoredFor(s: PageSocket, sub: Subscription, only: ReadonlySet<string> | null = null): void {
    const room = this.#d.rooms.get(s.campaign, sub.page);
    if (room === null || !writing(sub)) return;
    for (const [doc, why] of this.#d.rooms.refused(s.campaign, sub.page)) {
      if ((only === null || only.has(doc)) && holdsAsRoom(sub, room, doc)) this.#send(s, { t: "unstored", page: sub.page, doc, why });
    }
  }

  /**
   * Each room of the campaign, or of the page, read again under the scope of a writer with the page open in edit mode,
   * or with none its loader's: a room whose documents a write outside it gave another history, as a save or the hide's
   * rewrite does, unloads, and while that writer still writes the page loads again from what is stored, under its
   * scope (section 6, rule 3, D-261225-6), as does one a save moved a secret of. The read is compared with what the
   * database held when the room last loaded or stored, never with what the room holds since (STORE-FABLE-6). A room
   * whose page reads as it left it stays and takes the page's revision the writer read. Answers each load by page,
   * whose `reset`s `#apply()` sends each subscription only after its viewer's access is read again, and only for the
   * documents that access still lists, so a write that took a document from a viewer never sends that viewer its new
   * text first (ROOMS-OPUS-3, ROOMS-FABLE-2). A trash or an archive unloads the room, an event every writer sees
   * (D-261222-30). A room whose writers no longer write the page or no longer read it, as after a demotion, a hide or a
   * **Delete now**, stays, so its edits store on its timers under a writer who still writes it, or go at its last store
   * with none left (D-261222-13, D-261222-19). A load that fails leaves the room unloaded, and the subscriptions whose
   * documents no longer match what is stored close `busy` in the recheck that follows (D-261225-12).
   */
  async #refresh(campaign: string, page: string | null): Promise<Map<string, Extract<Loaded, { room: Room }>>> {
    const loads = new Map<string, Extract<Loaded, { room: Room }>>();
    for (const room of this.#d.rooms.list(campaign, page)) {
      const { account, now } = await this.#writerOf(campaign, room);
      if (this.#d.rooms.get(campaign, room.page) !== room || now === undefined) continue;
      if (now.why === "trashed" || now.why === "archived") {
        this.#d.rooms.unload(campaign, room.page, now.why);
        continue;
      }
      // A writer's read lists every document, so it shows any write outside the room. With no writer left, no store can
      // write the room's changes over such a write, and the documents the read lists, with their anchors and order, are
      // the ones to compare.
      const onDisk = this.#d.rooms.stored(campaign, room.page);
      if (onDisk === null) continue;
      if (now.edit && sameAsStored(onDisk, now)) {
        // A write that left every document's JSON and every secret's place as they were, as a save of the same text,
        // raised the revision all the same, which the room's next store guards on (Appendix J, the room's guard). A
        // save that moved a secret keeps every history, and the room loads again below, or its next store would put
        // the secret back.
        if (now.rev !== null) this.#d.rooms.revised(campaign, room.page, now.rev);
        continue;
      }
      if (!now.edit && listedAsStored(onDisk, now)) continue;
      this.#d.rooms.unload(campaign, room.page, "rewritten");
      if (!now.edit) continue;
      let loaded: Loaded;
      try {
        loaded = await this.#d.rooms.open(campaign, account, room.page);
      } catch (err) {
        if (!(err instanceof PoolBusy)) this.#d.log.error({ err, campaignId: campaign, pageId: room.page }, "room load failed");
        continue;
      }
      if ("refused" in loaded) continue;
      loads.set(room.page, loaded);
      this.#editors(campaign, room.page, null);
    }
    return loads;
  }

  /**
   * The room's page as a writer reads it: each account with it open in edit mode in turn, then its loader, then for a
   * page no one owns each current DM, until one still writes it. That is the order a room's store tries
   * (server/live/stores.ts), so this finds a writer whenever a store could run, one editor's demotion leaves the room to
   * the others (ROOMS-OPUS-11), and a writer's read lists every document the room holds. Answers that writer and its
   * access, or with none the last account that reads the page and its access, undefined when none of them reads it.
   */
  async #writerOf(campaign: string, room: Room): Promise<{ account: string; now: LiveAccess | undefined }> {
    const sockets = this.#d.socketsOf(campaign);
    const tried = new Set<string>();
    let found: { account: string; now: LiveAccess | undefined } = { account: room.loader, now: undefined };
    const tryEach = async (accounts: readonly string[]): Promise<boolean> => {
      for (const account of accounts) {
        if (tried.has(account)) continue;
        tried.add(account);
        const now = (await this.#d.read(campaign, { account, preview: null }, [room.page], () => []))?.access.get(room.page);
        if (now !== undefined) found = { account, now };
        if (now?.edit) return true;
      }
      return false;
    };
    const editors = sockets.flatMap((s) => (s.pages.get(room.page)?.mode === "edit" ? [s.account] : []));
    if (await tryEach([...editors, room.loader])) return found;
    if (room.owner === null) await tryEach(await this.#d.dms(campaign, [...tried, ...sockets.map((s) => s.account)]));
    return found;
  }

  /** Tells the rooms how many subscriptions in edit mode the page keeps, `gone` no longer among them. */
  #editors(campaign: string, page: string, gone: PageSocket | null): void {
    let count = 0;
    for (const s of this.#d.socketsOf(campaign)) if (s !== gone && s.pages.get(page)?.mode === "edit") count++;
    this.#d.rooms.editors(campaign, page, count);
  }

  /**
   * Applies one viewer's new access to each of its subscriptions: first the `reset` of each document a room the
   * recheck loaded again built, of those the access still lists, then the rest. One holding a document whose history
   * is no longer the one stored, as a write of its JSON outside a room leaves when no load followed, closes `busy`, so
   * its tab opens the page again and takes the document as it now is.
   */
  async #apply(campaign: string, viewer: Viewer, subs: ReadonlyArray<{ s: PageSocket; sub: Subscription }>, loads: ReadonlyMap<string, Extract<Loaded, { room: Room }>>, states: Map<RoomDoc, string>): Promise<void> {
    const pages = [...new Set(subs.map((x) => x.sub.page))];
    // Each page's once, from the access just read and the room as it is in this task.
    const given = new Map<string, readonly LiveSecret[]>();
    const givenOf = (page: string, access: LiveAccess): readonly LiveSecret[] => {
      let list = given.get(page);
      if (list === undefined) given.set(page, (list = secretsOf(this.#d.rooms.get(campaign, page), this.#d.rooms.stored(campaign, page), this.#d.rooms.unwritten(campaign, page), access)));
      return list;
    };
    // Facts are read in the same transaction for each page whose mode, reason or secrets changed for any of the viewer's
    // subscriptions, or a document it reads, as a reload that sends `reset` changes it, and the stored documents of each
    // secret one gains that no room holds. A document it cannot read never asks for them (ROOMS-ASTRA-02).
    const read = await this.#d.read(
      campaign,
      viewer,
      pages,
      (access) =>
        pages.filter((page) => {
          const now = access.get(page);
          return now !== undefined && subs.some(({ sub }) => sub.page === page && (changedMode(sub, now) || !same(sub.secrets, givenOf(page, now).map((x) => x.id)) || changedDocs(sub, now)));
        }),
      (access) =>
        pages.flatMap((page) => {
          const now = access.get(page);
          if (!now) return [];
          const room = this.#d.rooms.get(campaign, page);
          const gained = new Set<string>();
          for (const { sub } of subs) if (sub.page === page) for (const x of givenOf(page, now)) if (!sub.secrets.includes(x.id) && !room?.secrets.has(x.id)) gained.add(x.id);
          return gained.size > 0 ? [{ page, secrets: [...gained] }] : [];
        }),
    );
    // Who hears the room's refusals after the loop: a subscription that turned to edit mode of every document it holds,
    // one already in it of the secrets it gained.
    const toldUnstored: Array<{ s: PageSocket; sub: Subscription; only: ReadonlySet<string> | null }> = [];
    for (const { s, sub } of subs) {
      if (s.closing || s.pages.get(sub.page) !== sub) continue;
      const access = read?.access.get(sub.page);
      if (!access) {
        this.#lost(s, sub.page, sub.o, "gone");
        continue;
      }
      const load = loads.get(sub.page);
      if (load && this.#d.rooms.get(campaign, sub.page) === load.room) this.#resetDocs(s, sub, load, access, states);
      if (staleDocs(sub, access)) {
        this.#lost(s, sub.page, sub.o, "busy", BUSY_RETRY_S);
        continue;
      }
      const facts = read?.facts.get(sub.page);
      const turned = changedMode(sub, access);
      if (turned) {
        if (!facts) throw new Error("a page whose mode changed was read without its facts");
        sub.mode = access.edit ? "edit" : "read";
        sub.why = access.why;
        sub.facts = factsDigest(facts);
        const m = ++s.modes;
        sub.edits.m = sub.edits.turnM = sub.edits.modeM = m;
        const msg: ModeMessage = { t: "mode", page: sub.page, mode: sub.mode, m, facts };
        if (access.why !== null) msg.why = access.why;
        if (access.rev !== null) msg.rev = access.rev;
        this.#send(s, msg);
        // A subscription that turns to edit mode meets the guard with every relay it was sent.
        if (sub.mode === "edit") this.#d.door.meet(campaign, sub.page, sub.edits.key, sub.edits.no);
        else this.#d.door.leave(campaign, sub.page, sub.edits.key);
        if (sub.mode === "edit") toldUnstored.push({ s, sub, only: null });
      }
      const list = givenOf(sub.page, access);
      const ids = list.map((x) => x.id);
      // Each secret it read before and reads now whose anchor is no longer the one it holds, as a save that moves a
      // secret leaves it, or all of them once a reload's `reset` gave it the body's state. Access read at this moment,
      // so an anchor reaches only who reads its secret now, and a save keeps an anchor whose place stays, so a save of
      // secrets it cannot read moves none (DOCSTORE-SOL-04).
      const anchored = sub.bodyState;
      const moved = anchored ? movedAnchors(sub, list) : [];
      const anchors = moved.length > 0 ? { anchors: Object.fromEntries(moved.map((x) => [x.id, x.anchor])) } : {};
      if (same(sub.secrets, ids)) {
        // Facts a document's change moved go with the anchors, if any, as a link or an image a save put in, or a name a
        // hide rewrote (ROOMS-ASTRA-02).
        const newFacts = facts !== undefined && factsDigest(facts) !== sub.facts ? facts : undefined;
        if (newFacts) sub.facts = factsDigest(newFacts);
        if (moved.length > 0 || newFacts) this.#send(s, { t: "update", page: sub.page, secrets: { order: ids, ...anchors }, ...(newFacts ? { facts: newFacts } : {}) });
        continue;
      }
      const before = new Set(sub.secrets);
      const after = new Set(ids);
      const room = this.#d.rooms.get(campaign, sub.page);
      const stored = read?.docs.get(sub.page) ?? null;
      const writer = access.rev !== null;
      const add: LiveSecretDoc[] = list.filter((x) => !before.has(x.id)).map((x) => ({ id: x.id, ...(anchored ? { anchor: x.anchor } : {}), ...docState(room, stored, x.id, undefined, writer) }));
      const remove = sub.secrets.filter((id) => !after.has(id));
      if (!facts) throw new Error("a page whose secrets changed was read without its facts");
      // The list changes before the message goes, so the delivery's check reads the subscription as it now is.
      sub.secrets = ids;
      for (const id of remove) {
        sub.docs.delete(id);
        sub.sent.delete(id);
        sub.anchors.delete(id);
      }
      for (const x of add) {
        hold(sub, x.id, x, room === null ? null : docOf(room, x.id));
        if (x.anchor !== undefined) sub.anchors.set(x.id, x.anchor);
      }
      sub.facts = factsDigest(facts);
      this.#send(s, { t: "update", page: sub.page, secrets: { ...(add.length > 0 ? { add } : {}), ...(remove.length > 0 ? { remove } : {}), order: ids, ...anchors }, facts });
      if (!turned && sub.mode === "edit" && add.length > 0) toldUnstored.push({ s, sub, only: new Set(add.map((x) => x.id)) });
    }
    // After each subscription's `update`, so a refused secret it gains in the same recheck is one it holds by then.
    for (const { s, sub, only } of toldUnstored) if (!s.closing && s.pages.get(sub.page) === sub) this.#unstoredFor(s, sub, only);
  }

  /** The `reset` of each document a reload built that the subscription holds and its viewer's access, just read, still lists. */
  #resetDocs(s: PageSocket, sub: Subscription, load: Extract<Loaded, { room: Room }>, access: LiveAccess, states: Map<RoomDoc, string>): void {
    for (const doc of load.changed) {
      if (!sub.docs.has(doc) || (doc !== "body" && !access.histories.secrets.has(doc))) continue;
      const held = docOf(load.room, doc);
      if (held !== undefined) this.#reset(s, sub, doc, held, states, false);
    }
  }

  /** Sends the subscription `reset` of the room's document `held`, which it holds from here on as the room holds it. */
  #reset(s: PageSocket, sub: Subscription, doc: string, held: RoomDoc, states: Map<RoomDoc, string>, rebase: boolean): void {
    const state = wholeState(states, held);
    hold(sub, doc, { history: held.history, state }, held);
    if (doc === "body") sub.bodyState = true;
    this.#send(s, { t: "reset", page: sub.page, doc, history: held.history, state, rebase });
  }

  /**
   * A store committed documents built again (section 7, D-261222-149), in its own task, before its `stored`: each
   * subscription holding one under the history the room held before takes its `reset`, whose `rebase` is true only
   * where it was sent every change that document holds, its entry naming the old document's count and that count's
   * changes, so a tab rebases its unsent changes only over a state it applied all of (D-261222-162). A body built again
   * gives every secret a new anchor, which each subscription holding the body then takes for the secrets it reads, in
   * an `update` with no facts, since no access changed. A subscription
   * holding another history, as a write outside the room leaves until its recheck, takes nothing here.
   */
  compacted(room: Room, was: ReadonlyMap<string, { history: string; count: HistoryCount | null }>): void {
    const states = new Map<RoomDoc, string>();
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (s.closing || sub === undefined) continue;
      let anchors = false;
      for (const [doc, old] of was) {
        const held = docOf(room, doc);
        if (held === undefined || sub.docs.get(doc) !== old.history) continue;
        const at = sub.sent.get(doc);
        this.#reset(s, sub, doc, held, states, old.count !== null && at?.of === old.count && at.changes === old.count.changes);
        if (doc === "body") anchors = true;
      }
      if (!anchors) continue;
      const moved = movedAnchors(
        sub,
        sub.secrets.flatMap((id) => {
          const secret = room.secrets.get(id);
          return secret === undefined ? [] : [{ id, anchor: Buffer.from(secret.anchor).toString("base64") }];
        }),
      );
      if (moved.length > 0) this.#send(s, { t: "update", page: room.page, secrets: { order: sub.secrets, anchors: Object.fromEntries(moved.map((x) => [x.id, x.anchor])) } });
    }
  }

  /**
   * The numbers an edit's relay of `docs` takes on each subscription in edit mode: `relay` for each that holds one of
   * them as the room holds it, its next one, which the guard's record keeps, none for an edit that changes nothing and
   * so is relayed nowhere, and `writers` for every one, the relay's number where it gets one and else its last, which
   * each mark keeps, since a mark with no number for a writer takes that writer for one who saw it.
   */
  numbered(room: Room, docs: readonly string[], nothing: boolean): { relay: Array<readonly [number, number]>; writers: Array<readonly [number, number]> } {
    const reached = new Set(nothing ? [] : this.#holders(room, docs).map(({ sub }) => sub));
    const writers = this.#holders(room, null).filter(({ sub }) => sub.mode === "edit");
    return {
      relay: writers.filter(({ sub }) => reached.has(sub)).map(({ sub }) => [sub.edits.key, sub.edits.no + 1] as const),
      writers: writers.map(({ sub }) => [sub.edits.key, sub.edits.no + (reached.has(sub) ? 1 : 0)] as const),
    };
  }

  /** The changes of each document's count now, from which its relay moves each subscription's count. */
  countsOf(room: Room, docs: readonly string[]): Map<string, number | null> {
    return new Map(docs.map((doc) => [doc, countOf(room, doc)?.changes ?? null] as const));
  }

  /**
   * An edit's relay (section 5.5, D-261225-36), in one synchronous step, so nothing stands between the pick of its holders
   * and the send: each subscription holding one of `docs` as the room holds it takes its next number and what it reads of
   * what the take emitted and of the words `unseen` names, its sender also the edit it came from and what the corrections
   * removed, and its count of each document moves with the relay, only from the count right before it. Each update and
   * each reading is encoded once for every holder. A subscription that ended since its number was given gets nothing.
   */
  relay(room: Room, relay: { docs: readonly string[]; before: ReadonlyMap<string, number | null>; emitted: ReadonlyMap<string, readonly Uint8Array[]>; unseen: ReadonlyMap<string, Uint8Array>; sender: { s: PageSocket; n: number; removed: { handles: string[]; images: string[] } } }): void {
    const parts = new Map(relay.docs.map((doc) => [doc, (relay.emitted.get(doc) ?? []).map((u) => ({ doc, update: Buffer.from(u).toString("base64") }))] as const));
    const unseen = new Map([...relay.unseen].map(([doc, ds]) => [doc, Buffer.from(ds).toString("base64")] as const));
    const { removed } = relay.sender;
    for (const { s, sub } of this.#holders(room, relay.docs)) {
      const held = relay.docs.filter((doc) => holdsAsRoom(sub, room, doc));
      const update: UpdateMessage = { t: "update", page: room.page, no: ++sub.edits.no, parts: held.flatMap((doc) => parts.get(doc)!) };
      const words = Object.fromEntries(held.flatMap((doc) => (unseen.has(doc) ? [[doc, unseen.get(doc)!] as const] : [])));
      if (Object.keys(words).length > 0) update.unseen = words;
      if (s === relay.sender.s) {
        update.edits = [relay.sender.n];
        if (removed.handles.length > 0 || removed.images.length > 0) update.removed = removed;
      }
      this.#send(s, update);
      for (const doc of held) {
        const count = countOf(room, doc);
        const at = sub.sent.get(doc);
        if (count !== null && at?.of === count && at.changes === relay.before.get(doc)) sub.sent.set(doc, { of: count, changes: count.changes });
      }
    }
  }

  /** Each subscription of the room's page, open on a socket not closing, that holds one of `docs` as the room holds it, or each for null. */
  #holders(room: Room, docs: readonly string[] | null): Array<{ s: PageSocket; sub: Subscription }> {
    const out: Array<{ s: PageSocket; sub: Subscription }> = [];
    for (const s of this.#d.socketsOf(room.campaign)) {
      const sub = s.pages.get(room.page);
      if (s.closing || sub === undefined) continue;
      if (docs === null || docs.some((doc) => holdsAsRoom(sub, room, doc))) out.push({ s, sub });
    }
    return out;
  }

  #send(s: PageSocket, msg: SubscriptionMessage): void {
    deliverPage(s, msg, this.#d.buffers, this.#d.log);
  }

  /** Ends a page's subscription. An open of the page still queued keeps its place, and answers for itself. */
  #lost(s: PageSocket, page: string, o: number, why: ClosedWhy, retry?: number): void {
    this.#gone(s, page);
    this.#closed(s, page, o, why, retry);
  }

  /** A subscription ends, with no word. */
  #gone(s: PageSocket, page: string): void {
    const sub = s.pages.get(page);
    if (sub !== undefined) this.#left(s, sub);
    s.pages.delete(page);
  }

  /** The guard forgets a subscription that ends. */
  #left(s: PageSocket, sub: Subscription): void {
    this.#d.door.leave(s.campaign, sub.page, sub.edits.key);
  }

  #closed(s: PageSocket, page: string, o: number, why: ClosedWhy, retry?: number): void {
    this.#send(s, retry === undefined ? { t: "closed", page, o, why } : { t: "closed", page, o, why, retry });
  }
}

/** A subscription that writes the page as its socket's own viewer, the one a `stored` or `unstored` reaches. */
function writing(sub: Subscription): boolean {
  return sub.mode === "edit" && sub.preview === null;
}

/**
 * The subscription holds `doc` as `given` hands it out, taken from the room's document `held`, whose count it is brought
 * up to, or with `held` null from what is stored with no room loaded, which a room's load counts as current. A
 * document handed out with no state, or from a room with no document of it, takes no entry.
 */
function hold(sub: Subscription, doc: string, given: { history: string | null; state: string | null }, held: RoomDoc | null | undefined): void {
  sub.docs.set(doc, given.history);
  const count = held === null || held === undefined ? null : countFor(held);
  if (given.state !== null && held === null) sub.sent.set(doc, { of: null, changes: 0 });
  else if (given.state !== null && count !== null) sub.sent.set(doc, { of: count, changes: count.changes });
  else sub.sent.delete(doc);
}

/** Each secret of `list` the subscription reads whose anchor is not the one it holds, which it holds from here on. */
function movedAnchors(sub: Subscription, list: readonly { id: string; anchor: string }[]): Array<{ id: string; anchor: string }> {
  const moved = list.filter((x) => sub.secrets.includes(x.id) && sub.anchors.get(x.id) !== x.anchor);
  for (const x of moved) sub.anchors.set(x.id, x.anchor);
  return moved;
}

/** Whether the subscription holds the room's document `doc` under the history the room holds it as. */
export function holdsAsRoom(sub: Subscription, room: Room, doc: string): boolean {
  const history = docOf(room, doc)?.history;
  return history !== undefined && sub.docs.get(doc) === history;
}

/** A room document's count, null for a document the room does not hold or whose count it cannot read. */
function countOf(room: Room, doc: string): HistoryCount | null {
  const held = docOf(room, doc);
  return held === undefined ? null : countFor(held);
}

/**
 * A document's whole state, base64, encoded once in a task for every subscription its `reset` goes to: a full body
 * takes about 1.4 ms, so 400 readers of one would hold the executor for over half a second (ROOMS-OPUS-15).
 */
function wholeState(states: Map<RoomDoc, string>, doc: RoomDoc): string {
  let state = states.get(doc);
  if (state === undefined) states.set(doc, (state = Buffer.from(Y.encodeStateAsUpdate(doc.ydoc)).toString("base64")));
  return state;
}

/** Whether a document the viewer reads now has another history than the subscription holds, as a write leaves it. */
function changedDocs(sub: Subscription, now: LiveAccess): boolean {
  if (sub.docs.get("body") !== now.histories.body) return true;
  for (const [id, history] of now.histories.secrets) if (sub.docs.has(id) && sub.docs.get(id) !== history) return true;
  return false;
}

/** A digest of a page's facts, which a subscription keeps in place of the facts. */
function factsDigest(facts: LiveFacts): string {
  return createHash("sha256").update(JSON.stringify(facts)).digest("base64");
}

/**
 * The access table's read from the database: one viewer's access to
 * `pages` under its scope, and in the same transaction the facts of the
 * pages `factsFor` names from it and the stored documents `docsFor` names,
 * each only of those the viewer reads, since the read is the viewer's own,
 * or null for a preview its DM may no longer take: one who is no DM, or of
 * an account that is no Player there now (docs/design/m4-audiences.md,
 * section 5.4).
 */
export function readAccess(pool: pg.Pool): AccessRead {
  return async (campaign, viewer, pages, factsFor, docsFor) => {
    const actor = { account: viewer.account, campaign };
    const body = async (tx: pg.PoolClient) => {
      const access = await projectLive(tx, campaign, pages);
      const facts = new Map<string, LiveFacts>();
      for (const page of factsFor(access)) facts.set(page, await projectLiveFacts(tx, campaign, page, access.get(page)!.rev !== null));
      const docs = new Map<string, StoredDocuments>();
      for (const want of docsFor?.(access) ?? []) {
        const stored = await projectDocuments(tx, campaign, want.page, { json: false, secrets: want.secrets, lock: false });
        if (stored) docs.set(want.page, stored);
      }
      return { access, facts, docs };
    };
    // A socket's task runs in the async context of whatever request started the executor's turn, so its read must mark no work done there.
    if (viewer.preview === null) return withScope(pool, actor, body, { readsOnly: true });
    const preview = viewer.preview;
    return withReadOnlyScope(pool, actor, async (tx) => {
      const { rows } = await tx.query<{ dm: boolean; player: boolean }>(
        `select exists (select 1 from campaign_members m where m.campaign_id = $1 and m.account_id = $2 and m.role = 'dm') as dm,
                ($3::text = $4 or exists (select 1 from campaign_members m where m.campaign_id = $1 and m.account_id::text = $3 and m.role = 'player')) as player`,
        [campaign, viewer.account, preview, PREVIEW_PARTY],
      );
      if (rows[0]?.dm !== true || rows[0]?.player !== true) return null;
      await setPreview(tx, preview);
      return body(tx);
    });
  };
}

/** Whether a subscription's mode or the reason for it differs from what the viewer's access now gives. */
function changedMode(sub: Subscription, access: LiveAccess): boolean {
  return (access.edit ? "edit" : "read") !== sub.mode || access.why !== sub.why;
}

/** The pages a socket holds or is opening, each once: what the 4 count. */
function placesTaken(s: PageSocket): number {
  let taken = s.pages.size;
  for (const page of s.opening.keys()) if (!s.pages.has(page)) taken++;
  return taken;
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * A document as one subscription takes it: from the room when it holds the document, else from what the open read of
 * it. A document neither holds, as a secret a load has not met yet, goes with no state, which the reader's JSON stands
 * for until a load sends `reset` for it.
 */
function docState(room: Room | null, stored: StoredDocuments | null, doc: string, have: Have | undefined, writer: boolean): LiveDocState {
  const held = room === null ? undefined : docOf(room, doc);
  if (held) return roomState(held, have, writer);
  const read = stored === null ? undefined : doc === "body" ? stored.body : stored.secrets.get(doc);
  return storedState(read ?? { state: null, history: null, structs: null, json: null, build: null }, have);
}


/**
 * The secrets a viewer is given, each with its anchor, in page order (ROOMS-STORE-ASTRA-01, STORE-OPUS-2,
 * STORE-FABLE-9). Its stored access decides which. While the page's room is loaded, their order and anchors are the
 * room's, for every viewer, so a move the room took that no store has written yet stays with each reader of the
 * secret, and a recheck never sends the stored place back over the one relayed. A secret no store has written, which
 * no stored audience names yet, goes only to a viewer who writes the page. An anchor that resolves nowhere in the
 * room's body sorts by the index stored with it, as the page's stored order does. Only damaged data leaves one, since
 * every write takes a secret's anchor from the stored body.
 */
function secretsOf(room: Room | null, stored: StoredPage | null, unwritten: ReadonlySet<string>, access: LiveAccess): readonly LiveSecret[] {
  if (room === null) return access.secrets;
  const reads = new Set(access.secrets.map((x) => x.id));
  if (access.edit) for (const id of unwritten) reads.add(id);
  const held = [...room.secrets]
    .filter(([id]) => reads.has(id))
    .map(([id, x]) => ({ id, anchor: x.anchor, at: indexIn(room.body.ydoc, x.anchor) ?? stored?.secrets.get(id)?.at ?? Number.MAX_SAFE_INTEGER, place: x.place }))
    .sort((a, b) => a.at - b.at || a.place - b.place || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // One the read lists that the room lacks, which only a write outside the room leaves and its recheck follows, keeps
  // its stored place.
  return [...held.map((x) => ({ id: x.id, anchor: Buffer.from(x.anchor).toString("base64") })), ...access.secrets.filter((x) => !room.secrets.has(x.id))];
}

/** Whether a subscription holds a document, of those its viewer still reads, of another history than the one stored. */
function staleDocs(sub: Subscription, access: LiveAccess): boolean {
  if (sub.docs.get("body") !== access.histories.body) return true;
  for (const [id, history] of access.histories.secrets) if (sub.docs.has(id) && sub.docs.get(id) !== history) return true;
  return false;
}
