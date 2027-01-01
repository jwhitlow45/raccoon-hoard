import { randomUUID } from "node:crypto";
import type pg from "pg";
import * as Y from "yjs";
import { type BodyJson, type CheckedSecret, SECRETS_PER_CAMPAIGN_MAX } from "#shared/editor/check.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import type { UnstoredWhy } from "#shared/live/messages.ts";
import { HttpError } from "../auth/http.ts";
import { asOneRequest, type Queryable } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { storeRoomPage, type BodySave, type RoomWrite } from "../pages/body.ts";
import type { PageDeps } from "../pages/pages.ts";
import { bodyRowTargets, projectDocuments } from "../pages/project.ts";
import { BODY_FRAGMENT, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { convertPart } from "./bounds.ts";
import { jsonBytesOf } from "./compact.ts";
import { correctJson, handleKinds, planCorrections, writeCorrected, type UnstoredHandle } from "./corrections.ts";
import type { Room, RoomDoc, RoomHandle, RoomStore, SecretPlaces, StoreAsk, StoredCount, StoreOutcome } from "./rooms.ts";

/*
 * A room's store (docs/design/m5-coediting.md, sections 2, 5.7 and 5.8):
 * the documents a room's timer, its unload or its shutdown names, written
 * through `storeRoomPage()` in the save's order under the account the
 * store runs as.
 *
 * Who it runs as (section 2): the newest author of an accepted edit in it
 * who still writes the page, then each writer with a subscription in edit
 * mode, then the account whose open loaded the room, each checked again
 * under the campaign's lock in shared mode as a save is. With none left, a
 * DM page's last store runs as any current DM of the campaign, and an
 * owner page's as its owner, whom the list already holds, since only the
 * owner writes it (D-261222-19, M5D-OPUS-38).
 *
 * Under the page's lock, the store runs the corrections again on each
 * document it writes and writes each change into the room's document as
 * the room's own, under the room's client, before it encodes the states,
 * so a target trashed, an image swept or a label changed between an edit
 * and its store is corrected rather than refused (section 5.7). Each such
 * change goes to `corrected`, for the room's readers. A handle no store
 * wrote keeps the label the room holds for it, so who stores never
 * decides whether a mention stays. A new link whose target the store's
 * account no longer reads, as one gone, hidden from a Player or in the
 * trash for one, or whose target goes before its row goes in, meets the
 * save's `link_refused`. The store then gives each handle the refusal
 * names a null target with the room's label, as a dead link's row has,
 * and runs again as the same account, at most three times in its task, so
 * the save's own check decides and nothing repeats its rules
 * (STORE-OPUS-1, ROOMS-STORE-ASTRA-02). A handle another account brought
 * keeps its target where that account still reads it, read under its
 * scope between the runs, so who stores never decides whether a new link
 * stays either (STORE-OPUS-16). The room's handle keeps the null
 * target, so no later store asks again: a Player's own link to a page
 * hidden or trashed before its store stays dead once the page comes back.
 *
 * A store an edit waits for (Appendix L step 8) runs as that edit's
 * account alone, since no one else sent it, and writes the edit's
 * scratches in place of the room's documents, with the secrets the edit
 * adds, deletes and places, the handles it brings and the `secret_rev` of
 * each document it took blocks from. Its corrections go into the
 * scratches, which the room's take relays, so none reaches a reader
 * before the room holds it, and none at all when the store is refused.
 *
 * A store of documents built again from their JSON (`ask.compacted`,
 * section 7) writes each in place of the room's, under its new history and
 * build count, with the body's anchors built into it. Its corrections go
 * into the builds, which the room's reset brings to their readers once the
 * store commits, and a store refused leaves the room's documents as they
 * were.
 */

export type StoresDeps = {
  pool: pg.Pool;
  pages: PageDeps;
  /** The accounts with a subscription in edit mode on the page. */
  editors(campaign: string, page: string): readonly string[];
  /** The accounts with a socket on the campaign, each a member, whose scope can read who its DMs are when no writer of the page is left. */
  members(campaign: string): readonly string[];
  /** A correction the store wrote into one of the room's documents, for its readers. */
  corrected?(room: Room, doc: string, update: Uint8Array): void;
};

/** A try refused because its account may not write the page, after which the next account tries. */
const NOT_WRITER = Symbol("not a writer");

/** The room's store, through `storeRoomPage()`. */
export function roomStore(deps: StoresDeps): RoomStore {
  return async (ask) => {
    if (ask.first !== undefined) {
      const outcome = await tryAs(deps, ask, ask.first.edit.account);
      return outcome === NOT_WRITER ? { refused: "read_only" } : outcome;
    }
    const { campaign, page } = ask.room;
    const tried = new Set<string>();
    const tryEach = async (accounts: readonly string[]): Promise<StoreOutcome | null> => {
      for (const account of accounts) {
        if (tried.has(account)) continue;
        tried.add(account);
        const outcome = await tryAs(deps, ask, account);
        if (outcome !== NOT_WRITER) return outcome;
      }
      return null;
    };
    const first = await tryEach([...ask.authors, ...deps.editors(campaign, page), ask.room.loader]);
    if (first !== null) return first;
    if (ask.room.owner !== null) return { ended: "no_writer" };
    const last = await tryEach(await currentDms(deps.pool, campaign, [...tried, ...deps.members(campaign)]));
    if (last === null) return { ended: "no_writer" };
    // The last try as a DM: a refusal for room unloads the room with what it holds, the one loss D-261222-19 names.
    return "refused" in last && (last.refused === "page_space" || last.refused === "storage_full") ? { ended: "no_writer", why: last.refused } : last;
  };
}

/** How many times one try runs the store again after `link_refused`, each time with the handles it named dead or read (`vouch()`). */
const DEAD_LINK_TRIES = 3;

/**
 * One try as `account`: its outcome, or NOT_WRITER when the account may not write the page now. A refusal that names
 * handles the room holds unstored runs again with those handles dead, and each stays dead in the room whatever the
 * outcome, an edit's own among them through `dead` on its refusal. A handle another account brought is dead only
 * where that account does not read its target either (`vouch()`).
 */
async function tryAs(deps: StoresDeps, ask: StoreAsk, account: string): Promise<StoreOutcome | typeof NOT_WRITER> {
  const { campaign, page } = ask.room;
  const dead = new Set<string>();
  const vouched = new Map<string, string>();
  // A read under a bringer's scope that throws decided nothing, so the store throws and leaves every handle as it was.
  let unread = false;
  try {
    for (let again = 0; ; again++) {
      let svs = new Map<string, Uint8Array>();
      let counts = new Map<string, StoredCount>();
      let written = new Set<string>();
      let places: SecretPlaces = new Map();
      let kept = new Map<string, RoomHandle>();
      try {
        // In a request's context of its own, as a load is, since the store's task runs in whatever request's context
        // started the executor's turn (ROOMS-OPUS-16).
        const rev = await asOneRequest(() =>
          withScope(deps.pool, { account, campaign }, (tx) =>
            storeRoomPage(tx, deps.pages, { account, campaign }, page, async (held) => {
              const prepared = await prepare(tx, deps, ask, held.ownerId, dead, vouched);
              svs = prepared.svs;
              counts = prepared.counts;
              written = prepared.handles;
              places = prepared.room.places;
              kept = prepared.kept;
              return prepared;
            }),
          ),
        );
        for (const handle of written) ask.room.handles.delete(handle);
        for (const [handle, h] of kept) ask.room.handles.set(handle, h);
        return { stored: rev, svs, places, counts };
      } catch (err) {
        const named = refusedLinks(err, ask, dead);
        if (named !== null && again < DEAD_LINK_TRIES) {
          try {
            await vouch(deps, ask, account, named, dead, vouched);
          } catch (readErr) {
            unread = true;
            throw readErr;
          }
          continue;
        }
        const outcome = outcomeOf(err);
        if (outcome === null) throw err;
        return outcome !== NOT_WRITER && "refused" in outcome && (outcome.refused === "page_space" || outcome.refused === "storage_full") && dead.size > 0 ? { refused: outcome.refused, dead } : outcome;
      }
    }
  } finally {
    // A handle the store wrote is gone from the room by now, so this marks only those still unstored.
    for (const handle of unread ? [] : dead) {
      const h = ask.room.handles.get(handle);
      if (h !== undefined) ask.room.handles.set(handle, { ...h, target: null, renewed: true });
    }
  }
}

/**
 * Sorts the handles a `link_refused` named into `dead` and `vouched` (STORE-OPUS-16). Each that another account
 * brought, and that this try has not read yet, has its target read under that account's scope, once the refused
 * transaction has ended, so no store holds two connections. Read, it goes in `vouched` with its target, which the
 * try's later runs pass in `renewed`, for this try alone: the room's handle would outlast that account's read. Every
 * other one goes dead: one the store's own account brought, one its bringer does not read either, and one read before
 * and refused again, as by the foreign key of a target gone since. So who stores never decides whether a new link
 * stays, and no handle is read twice in a try, which keeps `DEAD_LINK_TRIES` a bound.
 */
async function vouch(deps: StoresDeps, ask: StoreAsk, account: string, named: readonly string[], dead: Set<string>, vouched: Map<string, string>): Promise<void> {
  const toRead = new Map<string, Array<[string, string]>>();
  for (const handle of named) {
    const h = ask.first?.handles.get(handle) ?? ask.room.handles.get(handle);
    if (h === undefined || vouched.has(handle) || h.renewed || h.target === null || h.account === null || h.account === account) {
      vouched.delete(handle);
      dead.add(handle);
      continue;
    }
    toRead.set(h.account, [...(toRead.get(h.account) ?? []), [handle, h.target]]);
  }
  for (const [by, handles] of toRead) {
    const read = await readable(deps.pool, ask.room.campaign, by, handles.map(([, target]) => target));
    for (const [handle, target] of handles) {
      if (read.has(target.toLowerCase())) vouched.set(handle, target);
      else dead.add(handle);
    }
  }
}

/** The pages of `targets` that `account` reads in the campaign, in the trash or not, as a save's `refusedTargets()` reads them. */
async function readable(pool: pg.Pool, campaign: string, account: string, targets: readonly string[]): Promise<Set<string>> {
  const rows = await asOneRequest(() =>
    withScope(
      pool,
      { account, campaign },
      async (tx) => (await tx.query<{ id: string }>("select p.id::text as id from pages p where p.campaign_id = $1 and p.id = any($2::uuid[])", [campaign, [...new Set(targets)]])).rows,
      { readsOnly: true },
    ),
  );
  return new Set(rows.map((r) => r.id));
}

/**
 * The handles a `link_refused` names when each is one the store holds unstored and not dead yet, so a try with them
 * dead or read can store, or null for any other error.
 */
function refusedLinks(err: unknown, ask: StoreAsk, dead: ReadonlySet<string>): string[] | null {
  if (!(err instanceof HttpError) || err.code !== "link_refused") return null;
  const links = (err.extra as { links?: unknown } | undefined)?.links;
  if (!Array.isArray(links) || links.length === 0) return null;
  const held = (handle: unknown) => typeof handle === "string" && !dead.has(handle) && (ask.room.handles.has(handle) || ask.first?.handles.has(handle) === true);
  return links.every(held) ? (links as string[]) : null;
}

/** What a refusal of `storeRoomPage()` means for the room, or null for an error the room retries. */
function outcomeOf(err: unknown): StoreOutcome | typeof NOT_WRITER | null {
  if (!(err instanceof HttpError)) return null;
  if (err.status === 403 || err.status === 404) return NOT_WRITER;
  switch (err.code) {
    case "campaign_archived":
    case "page_in_trash":
      return { ended: err.code };
    case "page_changed":
      return { changed: true };
    case "page_space":
    case "storage_full":
      return { refused: err.code satisfies UnstoredWhy };
    case "secret_limit":
      return { refused: "secret_limit", max: SECRETS_PER_CAMPAIGN_MAX };
    default:
      return null;
  }
}

/**
 * The campaign's DMs, read under the scope of the first of `readers` that
 * is still a member, since only a member reads a campaign's members, or
 * none when no reader is one.
 */
export async function currentDms(pool: pg.Pool, campaign: string, readers: readonly string[]): Promise<string[]> {
  for (const account of new Set(readers)) {
    const dms = await asOneRequest(() =>
      withScope(
        pool,
        { account, campaign },
        async (tx) => (await tx.query<{ id: string }>("select m.account_id::text as id from campaign_members m where m.campaign_id = $1 and m.role = 'dm' order by m.account_id", [campaign])).rows.map((r) => r.id),
        { readsOnly: true },
      ),
    );
    if (dms.length > 0) return dms;
  }
  return [];
}

/** A document the store writes, corrected, with its state and count. */
type Part = { doc: string; json: BodyJson; state: Uint8Array; structs: number };

/**
 * The save and the room's write for `storeRoomPage()`, under the page's
 * lock: each document `ask.docs` names corrected, in the edit's scratch
 * where an edit waits for the store and in the room otherwise, encoded and
 * converted, a body it does not write as stored, each stored or written
 * secret's place as the room holds it, or as the edit leaves it, with its
 * index into the body the store leaves, but as stored for one outside a
 * store that leaves the body as stored and for one such a store writes
 * with no move, among which each secret it places anew stands as
 * `restack()` puts it, the times each such secret's change takes, and the
 * unstored handles. A document built again (`ask.compacted`) goes in
 * place of the room's, under its new history and build count, with the
 * body's anchors built into it. Also each written document's state vector
 * and exact count, the handles the written documents hold,
 * which their rows now take, and the handles of deleted secrets that the
 * room keeps unstored (`rowsKept()`).
 */
async function prepare(
  tx: Queryable,
  deps: StoresDeps,
  ask: StoreAsk,
  ownerId: string | null,
  dead: ReadonlySet<string>,
  vouched: ReadonlyMap<string, string>,
): Promise<{ save: BodySave; room: RoomWrite; svs: Map<string, Uint8Array>; counts: Map<string, StoredCount>; handles: Set<string>; kept: Map<string, RoomHandle> }> {
  const { room, first } = ask;
  const scratches = first?.scratches ?? new Map<string, Y.Doc>();
  const built = ask.compacted?.docs ?? new Map();
  const ydocOf = (doc: string): Y.Doc => scratches.get(doc) ?? built.get(doc)?.ydoc ?? docOf(room, doc).ydoc;
  const docs = [...ask.docs].filter((doc) => scratches.has(doc) || doc === "body" || room.secrets.has(doc));
  const unstored = new Map<string, RoomHandle>([...room.handles, ...(first?.handles ?? [])]);
  // A handle whose bringer reads its target goes in `renewed` with that target, which no check reads again.
  for (const [handle, target] of vouched) {
    const h = unstored.get(handle);
    if (h !== undefined) unstored.set(handle, { ...h, target, renewed: true });
  }
  // A dead handle goes in `renewed` with a null target, which no check reads, and keeps the room's label.
  for (const handle of dead) {
    const h = unstored.get(handle);
    if (h !== undefined) unstored.set(handle, { ...h, target: null, renewed: true });
  }
  // A document in place of the room's takes its corrections to its readers with the edit's take or the compaction's reset.
  const parts = await correct(tx, deps, room, ownerId, docs, { ydocOf, apart: new Set([...scratches.keys(), ...built.keys()]), handles: unstored });
  const body = parts.get("body");
  // The stored body's state, read once where the store needs it.
  let storedBody: { json: BodyJson; ydoc: Y.Doc } | undefined;
  const readStored = async (): Promise<{ json: BodyJson; ydoc: Y.Doc }> => {
    if (storedBody !== undefined) return storedBody;
    const stored = await projectDocuments(tx, room.campaign, room.page, { json: true, secrets: [], lock: false });
    // Another revision answers here, before the body it left is read: a save outside the room leaves the body no state.
    // At the room's own revision the body has one, since a rewrite, which keeps the revision, unloads the room first.
    if (stored !== null && stored.rev !== ask.rev) throw new HttpError(409, "page_changed");
    if (stored === null || stored.body.json === null || stored.body.state === null) throw new Error("a room's store read no stored body");
    const ydoc = liveDoc();
    Y.applyUpdate(ydoc, stored.body.state);
    return (storedBody = { json: stored.body.json, ydoc });
  };
  const { rows: storedRows } = await tx.query<{ id: string; anchor: Buffer; at: number; place: number }>(
    "select s.id::text as id, s.anchor, s.at, s.place from page_secrets s where s.campaign_id = $1 and s.page_id = $2",
    [room.campaign, room.page],
  );
  const asStored = new Map(storedRows.map((r) => [r.id, { anchor: new Uint8Array(r.anchor), at: r.at, place: r.place }]));
  const times = new Map([...ask.times].filter(([doc]) => parts.has(doc)));
  const placed = first?.places ?? new Map([...room.secrets].map(([id, s]) => [id, { anchor: ask.compacted?.anchors?.get(id) ?? s.anchor, place: s.place }]));
  const places = new Map<string, { anchor: Uint8Array; at: number; place: number }>();
  const secretTimes = new Map<string, { own: string | null; body: string | null; moved: string | null }>();
  let bodyJson: BodyJson;
  try {
    // A store set off by a secret writes no body change the body's own timer has not reached: the body stays as
    // stored, and each secret's index is read in the stored body's state.
    const leaves = body === undefined ? await readStored() : null;
    bodyJson = body?.json ?? leaves!.json;
    const into = body === undefined ? leaves!.ydoc : ydocOf("body");
    // What a store that leaves the body as stored places anew: each secret it writes that is new or holds a move no
    // store took, an edit stored first's own moves among them (STORE-FABLE-15, STORE-OPUS-17).
    const placing = new Set(body === undefined ? [...parts.keys()].filter((id) => id !== "body" && (!asStored.has(id) || ask.moves.has(id))) : []);
    for (const [id, s] of placed) {
      const was = asStored.get(id);
      // A secret no store has written stays out until a store writes it, so `places` holds what the store writes.
      if (was === undefined && !parts.has(id)) continue;
      // A store that leaves the body as stored leaves every secret it does not place anew as stored, its anchor, index
      // and place, but for a place `restack()` numbers anew, the order kept. Another secret's move waits for that
      // secret's store or the body's, and typing is no move, so a written secret with no move never takes the room's
      // place number, which a secret added beside it may have changed (STORE-OPUS-12, STORE-FABLE-13, STORE-FABLE-15).
      // So a secret placed beside a block no store holds yet waits for the body's store too (M5-ANCHOR-UNSTORED).
      if (body === undefined && !placing.has(id)) {
        places.set(id, was!);
        continue;
      }
      const at = indexIn(into, s.anchor);
      // Only a body left as stored can lack the block, so in a body the store writes such an anchor is a fault, and the
      // room never asks to write a secret placed beside a block the stored body lacks before the body's store.
      if (at === null) throw new Error(body !== undefined ? "a secret's anchor resolves nowhere in the body the store writes" : "a secret the store writes is placed beside a block the body it leaves lacks");
      places.set(id, { anchor: s.anchor, at, place: s.place });
    }
    if (body === undefined) restack(places, placed, placing, parts, ask.moves, ydocOf("body"));
    // The times a stored secret's change of body or index takes the later of: its own last change no store wrote,
    // also where its content is not in the store, and the body's last change where the body's change moved it, which
    // is where its anchor stands at another index in the stored body than in the body the store writes. Never the
    // store's own time, nor that of a document its readers may not know of (STORE-OPUS-6, STORE-FABLE-5,
    // STORE-FABLE-13). Only a move swaps a pair at one index, so its order stamps take its last move the store writes
    // alone, never a typing's time (STORE-OPUS-17).
    const bodyAt = body === undefined ? null : (times.get("body") ?? null);
    for (const [id, p] of places) {
      const was = asStored.get(id);
      if (was === undefined) continue;
      // A secret outside a store that leaves the body as stored changes nothing of its own there, so it takes no time,
      // and a pair it shares with a written secret takes that secret's.
      const own = body === undefined && !parts.has(id) ? null : (times.get(id) ?? ask.changes.get(id) ?? null);
      let shifted = false;
      if (bodyAt !== null && p.at !== was.at) {
        // A body built again names its blocks under a new history the stored body lacks, so the anchor the room held
        // before the build says where the secret stands there.
        const anchor = ask.compacted?.anchors?.has(id) === true ? (room.secrets.get(id)?.anchor ?? p.anchor) : p.anchor;
        const storedAt = Buffer.from(anchor).equals(Buffer.from(was.anchor)) ? was.at : indexIn((await readStored()).ydoc, anchor);
        shifted = storedAt !== p.at;
      }
      // A secret the store does not place anew keeps its order, so its move, if any, waits for a store that does.
      const moved = body !== undefined || placing.has(id) ? (ask.moves.get(id) ?? null) : null;
      secretTimes.set(id, { own, body: shifted ? bodyAt : null, moved });
    }
  } finally {
    storedBody?.ydoc.destroy();
  }
  const secrets: CheckedSecret[] = [...parts.values()]
    .filter((p) => p.doc !== "body")
    .map((p) => {
      const place = places.get(p.doc);
      if (place === undefined) throw new Error("a secret the store writes has no place in the page it leaves");
      return { id: p.doc, at: place.at, place: place.place, body: p.json, bytes: Buffer.byteLength(JSON.stringify(p.json)) };
    });
  const newLinks: Record<string, string> = {};
  const renewed = new Map<string, { target: string | null; label: string | null }>();
  const labels = new Map<string, string>();
  for (const [handle, h] of unstored) {
    if (h.renewed) {
      renewed.set(handle, { target: h.target, label: h.label });
      continue;
    }
    if (h.target !== null) newLinks[handle] = h.target;
    if (h.label !== null) labels.set(handle, h.label);
  }
  const deleted = first === undefined ? [] : [...room.secrets.keys()].filter((id) => !first.places.has(id));
  const kept = await rowsKept(tx, room, deleted, parts, ydocOf);
  // The newest by the database, since each time is `clock_timestamp()` as text with microseconds a JavaScript date drops.
  // An edit's own time stands too, for a **Delete secret** that writes no document.
  const newest = await tx.query<{ at: string | null }>("select max(t)::text as at from unnest($1::timestamptz[]) as t", [[...times.values(), ...(first === undefined ? [] : [first.edit.at])]]);
  const at = newest.rows[0]?.at;
  if (at === null || at === undefined) throw new Error("a room's store has no change time");
  const write: RoomWrite = {
    states: new Map(
      [...parts].map(([doc, p]) => {
        const c = built.get(doc);
        return [doc, { state: p.state, structs: p.structs, ...(c === undefined ? {} : { build: { history: c.history, structs: c.build } }) }];
      }),
    ),
    times,
    // A secret no store holds yet takes the history the room gave it, and a stored one keeps its own, which the
    // secrets' write never reads. An edit stored first names the histories of the secrets it adds, which win, and a
    // secret an earlier edit added that no store has written takes the room's (STORE-FABLE-1).
    histories: new Map([...secrets.filter((s) => room.secrets.has(s.id)).map((s) => [s.id, built.get(s.id)?.history ?? docOf(room, s.id).history] as const), ...(first?.histories ?? [])]),
    at,
    places,
    took: first?.took ?? new Set(),
    renewed,
    labels,
    moved: kept.moved,
    secretTimes,
  };
  const handles = new Set<string>();
  for (const p of parts.values()) for (const handle of handleKinds(p.json).keys()) if (unstored.has(handle)) handles.add(handle);
  return {
    save: { baseRev: ask.rev, saveId: randomUUID(), body: bodyJson, secrets, newLinks, deleted },
    room: write,
    svs: new Map([...parts].map(([doc]) => [doc, Y.encodeStateVector(ydocOf(doc))])),
    // A secret stored for the first time begins its history with the state stored, which the secrets' write counts.
    counts: new Map(
      [...parts].map(([doc, p]) => [doc, { json: jsonBytesOf(p.json), bytes: p.state.length, ...(doc !== "body" && !asStored.has(doc) && built.get(doc) === undefined ? { build: p.structs } : {}) }]),
    ),
    handles,
    kept: kept.handles,
  };
}

/**
 * Where each secret a store places anew (`placing`) stands among the secrets at its index, for a store that leaves the
 * body as stored and so every other secret too (STORE-OPUS-12, STORE-FABLE-13, STORE-FABLE-15). Each, taken in the
 * room's order, stands right after the nearest secret before it in the room's order that stands at that index in what
 * the store leaves and that the store writes or that holds no move no store took, else first, and that index's places
 * are numbered anew. A secret whose move no store took still stands where its last store left it, so it decides
 * nothing. The secrets with no such move then stand in the room's order among themselves, and once each move had its
 * store the whole index does, whatever order the stores ran in. The room's own place would tie with a stored one's,
 * and a load, which breaks a tie by ID or not at all, could turn round the order a person made. Two secrets the store
 * does not place keep their order, their index and their anchor, so the store gives neither a time nor their pair a
 * stamp.
 */
function restack(
  places: Map<string, { anchor: Uint8Array; at: number; place: number }>,
  placed: ReadonlyMap<string, { anchor: Uint8Array; place: number }>,
  placing: ReadonlySet<string>,
  written: ReadonlyMap<string, unknown>,
  moves: ReadonlyMap<string, string>,
  body: Y.Doc,
): void {
  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const order = [...placed]
    .map(([id, s]) => ({ id, at: indexIn(body, s.anchor) ?? Number.MAX_SAFE_INTEGER, place: s.place }))
    .sort((a, b) => a.at - b.at || a.place - b.place || byId(a.id, b.id))
    .map((s) => s.id);
  const indexes = new Set([...places].filter(([id]) => placing.has(id)).map(([, p]) => p.at));
  for (const at of indexes) {
    const stack = [...places]
      .filter(([id, p]) => p.at === at && !placing.has(id))
      .sort(([a, x], [b, y]) => x.place - y.place || byId(a, b))
      .map(([id]) => id);
    for (const [i, id] of order.entries()) {
      if (!placing.has(id) || places.get(id)?.at !== at) continue;
      const after = order.slice(0, i).findLast((other) => stack.includes(other) && (written.has(other) || !moves.has(other)));
      stack.splice(after === undefined ? 0 : stack.indexOf(after) + 1, 0, id);
    }
    for (const [place, id] of stack.entries()) places.set(id, { ...places.get(id)!, place });
  }
}

/**
 * Where each link row of the secrets an edit stored first deletes goes when another document of the room holds its
 * handle and no document the store writes does (STORE-OPUS-4): a mention or page link moved out of that secret into a
 * document whose change no store has written yet. The deletion would take the row, and the room's handles end with the
 * room, so that document's next store would find no row and drop it. So the row moves, in the deletion's transaction,
 * to the public body when it holds the handle, else to the first stored secret of the room that does (`moved`),
 * detached, with its label and its target, null included. Every read leaves detached rows out, and the handle was
 * relayed to that document's readers when it moved there. A handle that only secrets no store has written hold can
 * have no row there yet, so it goes into the room's handles renewed (`handles`), with the row's target and label,
 * which the store that writes the first of them takes. A handle no document holds goes with its secret, as with a
 * save: a mention cut, its secret deleted, and only then pasted is lost.
 */
async function rowsKept(
  tx: Queryable,
  room: Room,
  deleted: readonly string[],
  parts: ReadonlyMap<string, Part>,
  ydocOf: (doc: string) => Y.Doc,
): Promise<{ moved: Map<string, string | null>; handles: Map<string, RoomHandle> }> {
  const kept = { moved: new Map<string, string | null>(), handles: new Map<string, RoomHandle>() };
  if (deleted.length === 0) return kept;
  const { rows } = await tx.query<{ id: string; label: string | null }>(
    "select l.id::text as id, l.label from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = 'body' and l.source_secret = any($3::uuid[])",
    [room.campaign, room.page, deleted],
  );
  // A document the store writes holds its handles in the save's sources, which keep their rows.
  const written = new Set([...parts.values()].flatMap((p) => [...handleKinds(p.json).keys()]));
  const left = rows.filter((r) => !written.has(r.id));
  if (left.length === 0) return kept;
  const gone = new Set(deleted);
  const docs = ["body", ...room.secrets.keys()].filter((doc) => !gone.has(doc) && !parts.has(doc));
  const stored = await tx.query<{ id: string }>("select s.id::text as id from page_secrets s where s.campaign_id = $1 and s.page_id = $2 and s.id = any($3::uuid[])", [room.campaign, room.page, docs.filter((doc) => doc !== "body")]);
  const isStored = new Set(["body", ...stored.rows.map((r) => r.id)]);
  const holders = docs.map((doc) => {
    const ydoc = ydocOf(doc);
    const c = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
    return { doc, holds: new Set(c === null ? [] : handleKinds(c.json).keys()) };
  });
  const unwritten = new Map<string, { label: string | null; secret: string }>();
  for (const r of left) {
    const to = holders.find((h) => h.holds.has(r.id) && isStored.has(h.doc));
    if (to !== undefined) {
      kept.moved.set(r.id, to.doc === "body" ? null : to.doc);
      continue;
    }
    const by = holders.find((h) => h.holds.has(r.id));
    if (by !== undefined) unwritten.set(r.id, { label: r.label, secret: by.doc });
  }
  const targets = await bodyRowTargets(tx, room.campaign, room.page, [...unwritten.keys()]);
  for (const [handle, u] of unwritten) kept.handles.set(handle, { ...u, target: targets.get(handle) ?? null, renewed: true, account: null });
  return kept;
}

function docOf(room: Room, doc: string): RoomDoc {
  return doc === "body" ? room.body : room.secrets.get(doc)!;
}

/**
 * Each document the store writes, after the corrections run again under
 * the page's lock and as the store's account (section 5.7): a label set
 * from its row, or from the room's own for a handle no store wrote, a
 * mention no row labels removed, a page link whose target the page may no
 * longer name unlinked, and an image the page's budget no longer holds
 * removed. Each change is written into the document as the room's own,
 * under its client, and a change to the room's own document is handed to
 * `corrected`. No clock stops it, since the room's document must never
 * stand half written: the page's bounds hold its cost (Appendix M's timed
 * store).
 */
async function correct(
  tx: Queryable,
  deps: StoresDeps,
  room: Room,
  ownerId: string | null,
  docs: readonly string[],
  from: { ydocOf: (doc: string) => Y.Doc; apart: ReadonlySet<string>; handles: ReadonlyMap<string, RoomHandle> },
): Promise<Map<string, Part>> {
  const converted = docs.map((doc) => {
    const ydoc = from.ydocOf(doc);
    const c = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
    if (c === null) throw new Error("a room's document did not convert");
    return { doc, ydoc, ...c };
  });
  const unstored = new Map<string, UnstoredHandle>([...from.handles].map(([handle, h]) => [handle, { label: h.label, secret: h.secret }]));
  const plans = await planCorrections(tx, room.campaign, room.page, ownerId, converted.map((c) => ({ doc: c.doc, json: c.json })), {}, { order: docs, unchanged: new Map(), unstored }, null);
  if (plans === "invalid") throw new Error("a room's document holds an image ID that is not a UUID");
  const parts = new Map<string, Part>();
  for (const c of converted) {
    const plan = plans.get(c.doc);
    const fixed = plan === undefined ? null : correctJson(c.json, plan, null);
    if (fixed?.changed === true) {
      const updates: Uint8Array[] = [];
      const take = (update: Uint8Array) => updates.push(update);
      // Yjs gives a document a new client when a change from elsewhere writes as its own, so the room's is set at each write.
      c.ydoc.clientID = room.client;
      c.ydoc.on("update", take);
      try {
        writeCorrected({ ydoc: c.ydoc, fragment: c.ydoc.getXmlFragment(BODY_FRAGMENT) }, c.json, fixed, null);
      } finally {
        c.ydoc.off("update", take);
      }
      if (updates.length > 0 && !from.apart.has(c.doc)) deps.corrected?.(room, c.doc, updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates));
    }
    const state = Y.encodeStateAsUpdate(c.ydoc);
    parts.set(c.doc, { doc: c.doc, json: fixed?.json ?? c.json, state, structs: structCount(state) });
  }
  return parts;
}
