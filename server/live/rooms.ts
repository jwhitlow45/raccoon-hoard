import { randomInt, randomUUID } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import type { LiveDocState } from "#shared/live/messages.ts";
import { asOneRequest } from "../auth/tx.ts";
import { lockCampaignShared, withScope } from "../campaigns/scope.ts";
import { projectDocuments, type StoredDocument } from "../pages/project.ts";
import { anchorsIn, buildDocument, documentHolds } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { boundedApply, ConflictsPastBound } from "./conflicts.ts";
import { SYSTEM, type Executors } from "./executor.ts";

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
 * Nothing edits a room yet, so a room only serves: it unloads on the
 * system's own turn 60 seconds after its last subscription in edit mode
 * closes and 10 minutes after it loaded, with nothing to store, at
 * shutdown, when a write outside it gave one of its documents another
 * history, which server/live/pages.ts finds at each recheck and follows
 * with a load of its own (section 6, rule 3), and when a recheck covering
 * it failed to read or its write's outcome stayed unknown, since that
 * write may have changed what it holds (ROOMS-OPUS-2).
 */

/** A room's document: its decoded state, its history and the state vector of what is stored. */
export type RoomDoc = { ydoc: Y.Doc; history: string; storedSv: Uint8Array };

export type Room = {
  readonly campaign: string;
  readonly page: string;
  /** The account whose open loaded it, under whose scope a recheck reads its histories when no one edits it. */
  readonly loader: string;
  readonly body: RoomDoc;
  /** Every secret of the page, by ID, in page order. */
  readonly secrets: Map<string, RoomDoc>;
};

/**
 * What a load answers: the room, with the documents it built, each under a
 * new history, `body` or a secret's ID, and the anchors of a body it built,
 * by secret ID, base64, or `gone` for a page its loader may not read, or
 * `busy`. An open of a room already loaded changes nothing.
 */
/** A room an open took, with the page's revision its load read, or null for a room loaded before the open. */
export type Loaded = { room: Room; changed: Set<string>; anchors: Map<string, string>; rev: number | null } | { refused: "gone" | "busy" };

export type RoomLoad = (campaign: string, account: string, page: string) => Promise<Loaded>;

export type RoomLog = { warn(fields: Record<string, unknown>, msg: string): void; error(fields: Record<string, unknown>, msg: string): void };

export type RoomsDeps = {
  load: RoomLoad;
  executors: Executors;
  log: RoomLog;
  /** 60 seconds after the last subscription in edit mode closes. */
  leftMs?: number;
  /** 10 minutes after the load, with no edit. */
  idleMs?: number;
};

export const ROOM_LEFT_MS = 60_000;

/**
 * The least client a build draws. Every drawn client takes five bytes, so a state's size never varies with its draw,
 * and a test can tell a drawn client from a number that came from data, as one carrying a hidden byte count would
 * (ROOMS-FABLE-6).
 */
export const DRAWN_CLIENT_MIN = 2 ** 28;

/** A build's client, drawn at random from `DRAWN_CLIENT_MIN` up (D-261222-152). */
export function drawClient(): number {
  return randomInt(DRAWN_CLIENT_MIN, 2 ** 32);
}

/** How often a page whose JSON cannot be built writes its error line again, while its tabs retry the open. */
export const UNBUILDABLE_LOG_MS = 600_000;

/** The pages whose last line the load keeps the time of, past which it forgets the oldest, so the map stays small. */
const UNBUILDABLE_KEPT = 1_000;
export const ROOM_IDLE_MS = 600_000;

type Held = { room: Room; left: ReturnType<typeof setTimeout> | null; idle: ReturnType<typeof setTimeout> };

export class Rooms {
  readonly #d: RoomsDeps;
  readonly #rooms = new Map<string, Held>();
  #stopped = false;

  constructor(deps: RoomsDeps) {
    this.#d = deps;
  }

  get(campaign: string, page: string): Room | null {
    return this.#rooms.get(key(campaign, page))?.room ?? null;
  }

  /** The campaign's rooms, or the one of its page. */
  list(campaign: string, page: string | null): Room[] {
    return [...this.#rooms.values()].map((h) => h.room).filter((room) => room.campaign === campaign && (page === null || room.page === page));
  }

  /** The rooms loaded, for the tests. */
  get size(): number {
    return this.#rooms.size;
  }

  /** The page's room, loaded by `account` when none is, on the executor in the open's own task. */
  async open(campaign: string, account: string, page: string): Promise<Loaded> {
    const held = this.#rooms.get(key(campaign, page));
    if (held) {
      this.#writing(held);
      return { room: held.room, changed: new Set(), anchors: new Map(), rev: null };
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
    const idle = setTimeout(() => this.#unloadLater(campaign, page, loaded.room, () => true), this.#d.idleMs ?? ROOM_IDLE_MS);
    idle.unref();
    this.#rooms.set(key(campaign, page), { room: loaded.room, left: null, idle });
    return loaded;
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
    const left: ReturnType<typeof setTimeout> = setTimeout(() => this.#unloadLater(campaign, page, held.room, () => held.left === left), this.#d.leftMs ?? ROOM_LEFT_MS);
    left.unref();
    held.left = left;
  }

  /** Unloads the page's room at once, as a write of one of its documents' JSON outside it needs. */
  unload(campaign: string, page: string): void {
    const held = this.#rooms.get(key(campaign, page));
    if (held) this.#drop(held);
  }

  /** Shutdown: every room goes, with nothing to store, and no load starts after. */
  stop(): void {
    this.#stopped = true;
    for (const held of [...this.#rooms.values()]) this.#drop(held);
  }

  #writing(held: Held): void {
    if (held.left !== null) clearTimeout(held.left);
    held.left = null;
  }

  /**
   * A timer's unload, on the system's own turn, of the room it was set for alone, and only while `due()` still holds
   * in that turn: an editor's open that ran first, in the task ahead, cleared the left timer, which was already due,
   * and holds the room now (ROOMS-OPUS-8).
   */
  #unloadLater(campaign: string, page: string, room: Room, due: () => boolean): void {
    void this.#d.executors
      .run(campaign, SYSTEM, 0, async () => {
        const held = this.#rooms.get(key(campaign, page));
        if (held && held.room === room && due()) this.#drop(held);
      })
      .catch((err: unknown) => this.#d.log.error({ err, campaignId: campaign, pageId: page }, "room unload failed"));
  }

  #drop(held: Held): void {
    if (held.left !== null) clearTimeout(held.left);
    clearTimeout(held.idle);
    this.#rooms.delete(key(held.room.campaign, held.room.page));
    held.room.body.ydoc.destroy();
    for (const doc of held.room.secrets.values()) doc.ydoc.destroy();
  }
}

function key(campaign: string, page: string): string {
  return `${campaign} ${page}`;
}

/** Whether a room's documents have the histories a viewer who reads every one of them now reads. */
export function sameHistories(room: Room, now: { body: string | null; secrets: ReadonlyMap<string, string | null> }): boolean {
  if (now.body !== room.body.history || now.secrets.size !== room.secrets.size) return false;
  for (const [id, doc] of room.secrets) if (now.secrets.get(id) !== doc.history) return false;
  return true;
}

/**
 * Whether a room holds each document a viewer reads under the history the viewer's access reads as stored, so it may
 * serve that viewer. A write outside the room that no recheck has followed yet leaves another history stored, and the
 * room would serve the text from before it (ROOMS-OPUS-2).
 */
export function servesStored(room: Room, now: { body: string | null; secrets: ReadonlyMap<string, string | null> }): boolean {
  if (room.body.history !== now.body) return false;
  for (const [id, history] of now.secrets) if (room.secrets.get(id)?.history !== history) return false;
  return true;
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
 * walked past the bound on Yjs's conflict loop.
 */
type Taken = { ydoc: Y.Doc; history: string; built: boolean; structs: number; differed: boolean; costly: boolean };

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
 * bound on Yjs's conflict loop, is built again from the JSON, by the same
 * path as one the counting step marked unreadable.
 * A stored state with no history is never taken: 4c's saves, Duplicate
 * and a restore leave such states, and the first two built theirs as the
 * fixed client 1, which only pages that hold or held a secret have, so a
 * reader would learn that from its number and its size (ROOMS-FABLE-11).
 * Throws Unbuildable for JSON the schema refuses.
 */
function take(doc: string, stored: StoredDocument, draw: () => number): Taken {
  const count = stored.state === null || stored.history === null ? null : stored.structs ?? countOf(stored.state);
  let differed = false;
  let costly = false;
  if (stored.state !== null && stored.history !== null && count !== null && count >= 0) {
    const ydoc = new Y.Doc({ gc: true });
    let applied = false;
    try {
      boundedApply(ydoc, stored.state);
      applied = true;
    } catch (err) {
      // Bytes that counted and then failed to apply, or walked past the bound on Yjs's conflict loop, are built again
      // from the JSON, as unreadable ones are (D-261225-34).
      costly = err instanceof ConflictsPastBound;
    }
    if (applied && (stored.json === null || documentHolds(ydoc, stored.json))) return { ydoc, history: stored.history, built: false, structs: count, differed, costly };
    differed = applied;
    ydoc.destroy();
  }
  if (stored.json === null) throw new Unbuildable(doc, new Error("no JSON read"));
  let ydoc: Y.Doc;
  try {
    ydoc = buildDocument(stored.json, draw());
  } catch (err) {
    throw new Unbuildable(doc, err);
  }
  return { ydoc, history: randomUUID(), built: true, structs: structCount(Y.encodeStateAsUpdate(ydoc)), differed, costly };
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
 * (ROOMS-FABLE-14).
 */
export function loadRoom(pool: pg.Pool, log: RoomLog, now: () => number = Date.now, draw: () => number = drawClient): RoomLoad {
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
        const taken: Array<[string, Taken]> = [];
        try {
          taken.push(["body", take("body", stored.body, draw)]);
          for (const [id, doc] of stored.secrets) taken.push([id, take(id, doc, draw)]);
        } catch (err) {
          for (const [, t] of taken) t.ydoc.destroy();
          throw err;
        }
        for (const [doc, t] of taken) {
          if (t.differed) log.warn({ pageId: page, ...(doc === "body" ? {} : { secretId: doc }), code: "differs" }, "document state differs from its JSON");
          if (t.costly) log.warn({ pageId: page, ...(doc === "body" ? {} : { secretId: doc }), code: "conflicts" }, "document state past the conflict bound");
        }
        const body = taken[0]![1];
        const anchors = new Map<string, string>();
        const changed = new Set<string>();
        let wrote = false;
        for (const [doc, t] of taken) {
          if (!t.built) continue;
          changed.add(doc);
          wrote = true;
          const state = Buffer.from(Y.encodeStateAsUpdate(t.ydoc));
          const done =
            doc === "body"
              ? await tx.query("update pages set body_ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where campaign_id = $1 and id = $2", [campaign, page, state, t.history, t.structs])
              : await tx.query("update page_secrets set ydoc = $4, ydoc_id = $5, ydoc_structs = $6, ydoc_build_structs = $6 where campaign_id = $1 and page_id = $2 and id = $3", [campaign, page, doc, state, t.history, t.structs]);
          if (done.rowCount !== 1) throw new StoreRefused();
        }
        if (body.built && stored.secrets.size > 0) {
          const built = anchorsIn(body.ydoc, [...stored.secrets].map(([id, s]) => ({ id, at: s.at })));
          const ids = [...built.keys()];
          await tx.query("update page_secrets s set anchor = v.a from unnest($3::uuid[], $4::bytea[]) as v (id, a) where s.campaign_id = $1 and s.page_id = $2 and s.id = v.id", [
            campaign,
            page,
            ids,
            ids.map((id) => Buffer.from(built.get(id)!)),
          ]);
          for (const [id, anchor] of built) anchors.set(id, b64(anchor));
        }
        if (wrote) await tx.query("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1 and id = $2", [campaign, page]);
        const docOf = (t: Taken): RoomDoc => ({ ydoc: t.ydoc, history: t.history, storedSv: Y.encodeStateVector(t.ydoc) });
        const room: Room = { campaign, page, loader: account, body: docOf(body), secrets: new Map(taken.slice(1).map(([id, t]) => [id, docOf(t)])) };
        return { room, changed, anchors, rev: stored.rev };
      }));
    } catch (err) {
      if (err instanceof StoreRefused) return { refused: "busy" };
      if (!(err instanceof Unbuildable)) throw err;
      if (due(campaign, page)) log.error({ pageId: page, ...(err.doc === "body" ? {} : { secretId: err.doc }), code: "unbuildable" }, "document unbuildable");
      return { refused: "busy" };
    }
  };
}
