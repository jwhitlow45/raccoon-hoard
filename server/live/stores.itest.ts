import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { CommitOutcomeUnknown } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { PoolBusy } from "../db.ts";
import { FreeDisk } from "../disk.ts";
import { until } from "../fixtures/live.ts";
import { insertAccount, insertImage, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import type { PageDeps } from "../pages/pages.ts";
import { anchorsIn, BODY_FRAGMENT, buildDocument, documentHolds, indexIn } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { convertPart } from "./bounds.ts";
import { compactedAnchors, compaction, structsOf } from "./compact.ts";
import { Executors, SYSTEM } from "./executor.ts";
import { drawClient, loadRoom, Rooms, type Compactions, type Room, type RoomLog, type RoomStore, type StoreAsk, type StoreFirst, type StoreOutcome } from "./rooms.ts";
import { roomStore, type StoresDeps } from "./stores.ts";

/**
 * A room's store (docs/design/m5-coediting.md, sections 2, 5.7 and 5.8):
 * who it runs as, what each refusal means for the room, the corrections it
 * writes into the room's documents before it encodes them, a secret's
 * store leaving the body as stored, the room's unstored handles, and the
 * store an edit waits for (Appendix L step 8).
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  pool = testPool({ connectionString: db.url, max: 4 });
});

after(async () => {
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const freeDisk = new FreeDisk(undefined, async () => ({ bavail: 1n << 40n, bsize: 1n }));
const fullDisk = new FreeDisk(undefined, async () => ({ bavail: 0n, bsize: 1n }));
const pageDeps = (disk: FreeDisk): PageDeps => ({
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk,
});

const text = (t: string) => ({ type: "text", text: t });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const doc = (...content: unknown[]): BodyJson => ({ type: "doc", content }) as BodyJson;

const fragmentOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(BODY_FRAGMENT);
const firstText = (ydoc: Y.Doc) => (fragmentOf(ydoc).get(0) as Y.XmlElement).get(0) as Y.XmlText;

function jsonOf(ydoc: Y.Doc): BodyJson {
  const converted = convertPart({ ydoc, fragment: fragmentOf(ydoc) }, null);
  assert.ok(converted !== null);
  // y-prosemirror gives attributes a null prototype, which the stored JSON does not keep.
  return JSON.parse(JSON.stringify(converted.json)) as BodyJson;
}

async function load(campaign: string, account: string, page: string): Promise<Room> {
  const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(campaign, account, page);
  assert.ok("room" in loaded);
  return loaded.room;
}

async function storedBody(page: string) {
  const { rows } = await owner.query<{ body: BodyJson; body_ydoc: Buffer | null; body_rev: number }>("select body, body_ydoc, body_rev from pages where id = $1", [page]);
  return rows[0]!;
}

async function now(): Promise<string> {
  const { rows } = await owner.query<{ at: string }>("select clock_timestamp()::text as at");
  return rows[0]!.at;
}

type Corrected = Array<{ doc: string; update: Uint8Array }>;

/**
 * The store's answer to `docs` of the room, run as `authors` first, with what its corrections wrote. Each document's
 * last change is now unless `times` gives it, `changes` gives the last change of each document the room holds
 * unstored outside the store, `moves` each secret's last move no store wrote, and `compacted` the documents it writes
 * built again.
 */
async function store(
  room: Room,
  docs: readonly string[],
  authors: readonly string[],
  more: Partial<Pick<StoresDeps, "editors" | "members" | "pool">> & { disk?: FreeDisk; times?: ReadonlyMap<string, string>; changes?: ReadonlyMap<string, string>; moves?: ReadonlyMap<string, string>; compacted?: Compactions } = {},
): Promise<{ outcome: StoreOutcome; corrected: Corrected }> {
  const corrected: Corrected = [];
  const run = roomStore({
    pool: more.pool ?? pool,
    pages: pageDeps(more.disk ?? freeDisk),
    editors: more.editors ?? (() => []),
    members: more.members ?? (() => []),
    corrected: (_room, d, update) => corrected.push({ doc: d, update }),
  });
  const at = await now();
  const times = new Map(docs.map((d) => [d, more.times?.get(d) ?? at]));
  const ask: StoreAsk = { room, rev: (await storedBody(room.page)).body_rev, docs: new Set(docs), times, changes: new Map([...(more.changes ?? []), ...times]), moves: more.moves ?? new Map(), authors, ...(more.compacted ? { compacted: more.compacted } : {}) };
  return { outcome: await run(ask), corrected };
}

describe("a room's store runs as", () => {
  test("an author who still writes the page, past one who left the campaign and one made a Player, and as the loader once no author writes", async () => {
    const [dmA, dmB, dmC] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
    const campaign = await seedCampaign(owner, [
      [dmA, "dm"],
      [dmB, "dm"],
      [dmC, "dm"],
    ]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const room = await load(campaign, dmA, page);
    firstText(room.body.ydoc).insert(0, "Old ");
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, dmB]);
    await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaign, dmC]);
    const { outcome } = await store(room, ["body"], [dmB, dmC]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual((await storedBody(page)).body, jsonOf(room.body.ydoc));
  });

  test("any current DM for its last store once no writer it knew of writes the page, and ends the room with that store's refusal (D-261222-19)", async () => {
    for (const disk of [freeDisk, fullDisk]) {
      const [dmA, dmB] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = await seedCampaign(owner, [
        [dmA, "dm"],
        [dmB, "dm"],
      ]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const room = await load(campaign, dmA, page);
      firstText(room.body.ydoc).insert(0, "Old ".repeat(200));
      // The loader and only author is a Player now: still a member, so its scope reads who the campaign's DMs are.
      await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaign, dmA]);
      const { outcome } = await store(room, ["body"], [dmA], { disk });
      if (disk === freeDisk) {
        assert.ok("stored" in outcome, JSON.stringify(outcome));
        assert.deepEqual((await storedBody(page)).body, jsonOf(room.body.ydoc), "stored as the other DM");
      } else {
        assert.deepEqual(outcome, { ended: "no_writer", why: "storage_full" });
      }
    }
  });

  test("a DM found through a member's socket when no writer it knew of is a member any more, and never a DM on an owner page, which ends with no writer once its owner left (M5D-OPUS-38)", async () => {
    const [dmA, dmB, player] = [await insertAccount(owner), await insertAccount(owner), await insertAccount(owner)];
    const campaign = await seedCampaign(owner, [
      [dmA, "dm"],
      [dmB, "dm"],
      [player, "player"],
    ]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const room = await load(campaign, dmA, page);
    firstText(room.body.ydoc).insert(0, "Old ");
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, dmA]);
    assert.deepEqual((await store(room, ["body"], [dmA])).outcome, { ended: "no_writer" }, "no member's scope to read the DMs by");
    const { outcome } = await store(room, ["body"], [dmA], { members: () => [player] });
    assert.ok("stored" in outcome, JSON.stringify(outcome));

    const own = await insertPage(owner, { campaign, owner: player, body: doc(paragraph(text("My notes"))) });
    const mine = await load(campaign, player, own);
    assert.equal(mine.owner, player);
    firstText(mine.body.ydoc).insert(0, "Old ");
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, player]);
    assert.deepEqual((await store(mine, ["body"], [player], { members: () => [dmB] })).outcome, { ended: "no_writer" });
    assert.deepEqual((await storedBody(own)).body, doc(paragraph(text("My notes"))), "nothing stored");
  });
});

describe("a room's store answers", () => {
  test("an archive and a trash as ended, another revision as changed, and a full disk as refused, storing nothing", async () => {
    const dm = await insertAccount(owner);
    const fresh = async () => {
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const room = await load(campaign, dm, page);
      firstText(room.body.ydoc).insert(0, "Old ".repeat(200));
      return { campaign, page, room };
    };
    const archived = await fresh();
    await owner.query("update campaigns set archived_at = now() where id = $1", [archived.campaign]);
    assert.deepEqual((await store(archived.room, ["body"], [dm])).outcome, { ended: "campaign_archived" });
    const trashed = await fresh();
    await owner.query("update pages set trashed_at = now() where id = $1", [trashed.page]);
    assert.deepEqual((await store(trashed.room, ["body"], [dm])).outcome, { ended: "page_in_trash" });
    const moved = await fresh();
    const runStore = roomStore({ pool, pages: pageDeps(freeDisk), editors: () => [], members: () => [] });
    const rev = (await storedBody(moved.page)).body_rev;
    await owner.query("update pages set body_rev = body_rev + 1 where id = $1", [moved.page]);
    const at = await now();
    assert.deepEqual(await runStore({ room: moved.room, rev, docs: new Set(["body"]), times: new Map([["body", at]]), changes: new Map([["body", at]]), moves: new Map(), authors: [dm] }), { changed: true });
    const full = await fresh();
    assert.deepEqual((await store(full.room, ["body"], [dm], { disk: fullDisk })).outcome, { refused: "storage_full" });
    for (const w of [archived, trashed, full]) assert.deepEqual((await storedBody(w.page)).body, doc(paragraph(text("Harbor lights"))));
  });

  test("another revision as changed for a store set off by a secret, though the write outside the room left the body no state", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 0, body: doc(paragraph(text("Secret"))) });
    const room = await load(campaign, dm, page);
    firstText(room.secrets.get(secret)!.ydoc).insert(0, "Old ");
    const rev = (await storedBody(page)).body_rev;
    // A save's write: a new revision and history for the body, and no state.
    await owner.query("update pages set body = $2::jsonb, body_rev = body_rev + 1, body_ydoc = null, ydoc_id = gen_random_uuid(), ydoc_structs = null, ydoc_build_structs = null where id = $1", [
      page,
      JSON.stringify(doc(paragraph(text("Tide changed")))),
    ]);
    const runStore = roomStore({ pool, pages: pageDeps(freeDisk), editors: () => [], members: () => [] });
    const at = await now();
    assert.deepEqual(await runStore({ room, rev, docs: new Set([secret]), times: new Map([[secret, at]]), changes: new Map([[secret, at]]), moves: new Map(), authors: [dm] }), { changed: true });
    const row = await owner.query<{ body: BodyJson }>("select body from page_secrets where id = $1", [secret]);
    assert.deepEqual(row.rows[0]!.body, doc(paragraph(text("Secret"))), "nothing stored");
  });
});

describe("a room's store", () => {
  test("writes a label its row took since the edit into the room's document as the room's own, under the room's client, before it encodes the state it stores (section 5.7)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    const handle = randomUUID();
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Ask "), mention(handle, "Mira"))) });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, 'Mira')`,
      [page, handle, campaign, mira],
    );
    const room = await load(campaign, dm, page);
    firstText(room.body.ydoc).insert(0, "Now ");
    await owner.query("update page_links set label = 'Mira Vell' where id = $1", [handle]);
    const { outcome, corrected } = await store(room, ["body"], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual(jsonOf(room.body.ydoc), doc(paragraph(text("Now Ask "), mention(handle, "Mira Vell"))), "the room holds the label");
    assert.equal(corrected.length, 1);
    assert.equal(corrected[0]!.doc, "body");
    assert.deepEqual([...new Set(Y.decodeUpdate(corrected[0]!.update).structs.map((s) => s.id.client))], [room.client], "written as the room's own");
    const stored = await storedBody(page);
    assert.deepEqual(stored.body, jsonOf(room.body.ydoc));
    const again = new Y.Doc();
    Y.applyUpdate(again, stored.body_ydoc!);
    assert.ok(documentHolds(again, stored.body), "the stored state holds the stored JSON");
  });

  test("set off by a secret's timer leaves the body as stored, unstored changes and all, and reads the secret's index in the stored body", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Secret"))) });
    const room = await load(campaign, dm, page);
    const before = await storedBody(page);
    // A block the body's own timer has not stored yet, before the secret's anchor.
    const block = new Y.XmlElement("paragraph");
    block.insert(0, [new Y.XmlText("New")]);
    fragmentOf(room.body.ydoc).insert(0, [block]);
    firstText(room.secrets.get(secret)!.ydoc).insert(0, "Old ");
    const { outcome } = await store(room, [secret], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual([...outcome.svs.keys()], [secret]);
    const after = await storedBody(page);
    assert.deepEqual(after.body, before.body, "the body as stored");
    assert.deepEqual(after.body_ydoc, before.body_ydoc, "and its state");
    const row = await owner.query<{ at: number; body: BodyJson }>("select at, body from page_secrets where id = $1", [secret]);
    assert.deepEqual(row.rows[0], { at: 1, body: doc(paragraph(text("Old Secret"))) });
  });

  test("set off by a secret keeps another secret placed beside a block no store holds yet at its stored anchor and place (M5-ANCHOR-UNSTORED)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
    const moved = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Moved"))) });
    const typed = await insertSecret(owner, { campaign, page, at: 2, place: 0, body: doc(paragraph(text("Typed"))) });
    const room = await load(campaign, dm, page);
    const before = await owner.query<{ anchor: Buffer }>("select anchor from page_secrets where id = $1", [moved]);
    // A block the body's own timer has not stored yet, and a move of one secret beside it.
    const block = new Y.XmlElement("paragraph");
    block.insert(0, [new Y.XmlText("New")]);
    fragmentOf(room.body.ydoc).insert(2, [block]);
    room.secrets.get(moved)!.anchor = anchorsIn(room.body.ydoc, [{ id: moved, at: 3 }]).get(moved)!;
    firstText(room.secrets.get(typed)!.ydoc).insert(0, "Now ");
    const { outcome } = await store(room, [typed], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    const rows = await owner.query<{ id: string; at: number; place: number; anchor: Buffer; body: BodyJson }>("select id::text as id, at, place, anchor, body from page_secrets where page_id = $1 order by at", [page]);
    assert.deepEqual(
      rows.rows.map((r) => [r.id, r.at, r.place, r.body]),
      [
        [moved, 1, 0, doc(paragraph(text("Moved")))],
        [typed, 2, 0, doc(paragraph(text("Now Typed")))],
      ],
    );
    assert.deepEqual(rows.rows[0]!.anchor, before.rows[0]!.anchor, "the stored anchor, which resolves in the stored body");
  });

  test("that writes the body throws for a kept secret whose anchor resolves nowhere in it, as no honest room holds one, and writes nothing", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const kept = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Kept"))) });
    const room = await load(campaign, dm, page);
    const before = await storedBody(page);
    // An anchor into another document's block, which the room's body never held.
    const elsewhere = buildDocument(doc(paragraph(text("Elsewhere"))), drawClient());
    room.secrets.get(kept)!.anchor = anchorsIn(elsewhere, [{ id: kept, at: 1 }]).get(kept)!;
    firstText(room.body.ydoc).insert(0, "Old ");
    await assert.rejects(store(room, ["body"], [dm]), /resolves nowhere in the body the store writes/);
    assert.deepEqual(await storedBody(page), before);
  });

  test("writes a row for each unstored handle a written document holds with the label the room keeps, and forgets only those", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const room = await load(campaign, dm, page);
    const [held, elsewhere] = [randomUUID(), randomUUID()];
    // An accepted edit's mention, which the room labeled under its editor's scope, and a handle no document holds now.
    const node = new Y.XmlElement("pageMention");
    node.setAttribute("link", held);
    node.setAttribute("text", "Lantern");
    (fragmentOf(room.body.ydoc).get(0) as Y.XmlElement).insert(1, [node]);
    room.handles.set(held, { label: "Lantern", secret: null, target: lantern, renewed: false, account: dm });
    room.handles.set(elsewhere, { label: "Lantern", secret: null, target: lantern, renewed: false, account: dm });
    const { outcome } = await store(room, ["body"], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    const rows = await owner.query<{ id: string; label: string; target: string }>("select id::text as id, label, target_page_id::text as target from page_links where source_page_id = $1", [page]);
    assert.deepEqual(rows.rows, [{ id: held, label: "Lantern", target: lantern }], "the room's label, not one made from the title by the store's account");
    assert.deepEqual([...room.handles.keys()], [elsewhere]);
    assert.deepEqual((await storedBody(page)).body, jsonOf(room.body.ydoc));
  });
});

describe("a store an edit waits for (Appendix L step 8)", () => {
  const block = (t: string) => {
    const p = new Y.XmlElement("paragraph");
    p.insert(0, [new Y.XmlText(t)]);
    return p;
  };

  function scratchOf(ydoc: Y.Doc): Y.Doc {
    const scratch = new Y.Doc();
    Y.applyUpdate(scratch, Y.encodeStateAsUpdate(ydoc));
    return scratch;
  }

  /** **Make secret** of the body's block at `at` into a new secret, as the edit's check leaves its scratches. */
  async function makeSecret(room: Room, account: string, at: number, words: string): Promise<{ first: StoreFirst; id: string; history: string }> {
    const body = scratchOf(room.body.ydoc);
    fragmentOf(body).delete(at, 1);
    const [id, history] = [randomUUID(), randomUUID()];
    const first: StoreFirst = {
      edit: { account, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: false }], [id, { urgent: false }]]) },
      scratches: new Map([
        ["body", body],
        [id, buildDocument(doc(paragraph(text(words))), drawClient())],
      ]),
      places: new Map([...room.secrets].map(([sid, sec]) => [sid, { anchor: sec.anchor, place: sec.place }])).set(id, { anchor: anchorsIn(body, [{ id, at }]).get(id)!, place: 0 }),
      histories: new Map([[id, history]]),
      took: new Set(["body"]),
      handles: new Map(),
      action: true,
    };
    return { first, id, history };
  }

  async function storeFirst(first: StoreFirst, room: Room, more: Partial<Pick<StoresDeps, "editors">> & { disk?: FreeDisk } = {}): Promise<{ outcome: StoreOutcome; corrected: Corrected }> {
    const corrected: Corrected = [];
    const run = roomStore({ pool, pages: pageDeps(more.disk ?? freeDisk), editors: more.editors ?? (() => []), members: () => [], corrected: (_room, d, update) => corrected.push({ doc: d, update }) });
    const docs = new Set(first.scratches.keys());
    const ask: StoreAsk = {
      room,
      rev: (await storedBody(room.page)).body_rev,
      docs,
      times: new Map([...docs].map((d) => [d, first.edit.at])),
      changes: new Map([...first.edit.docs.keys(), ...docs].map((d) => [d, first.edit.at])),
      moves: new Map([...first.edit.docs].filter(([, d]) => d.moved === true).map(([d]) => [d, first.edit.at])),
      authors: [first.edit.account],
      first,
    };
    return { outcome: await run(ask), corrected };
  }

  const quiet = { warn: () => undefined, error: () => undefined };

  /**
   * Rooms over the store `wrap` makes of the real one, whose `changed` loads the page again in the store's task as the
   * page subscriptions do, with what each tell named.
   */
  function roomsOver(wrap: (ask: StoreAsk, real: RoomStore) => Promise<StoreOutcome>, opts: { retryMs?: number; log?: RoomLog } = {}) {
    const executors = new Executors();
    const real = roomStore({ pool, pages: pageDeps(freeDisk), editors: () => [], members: () => [] });
    const told: unknown[] = [];
    const rooms: Rooms = new Rooms({
      load: loadRoom(pool, quiet),
      executors,
      log: opts.log ?? quiet,
      store: (ask) => wrap(ask, real),
      told: {
        stored: (_room, _rev, docs) => told.push(["stored", [...docs.keys()]]),
        unstored: (_room, d, why) => told.push(["unstored", d, why]),
        lost: (_room, docs) => told.push(["lost", [...docs]]) && 0,
        changed: async (room, docs) => {
          told.push(["changed", [...docs]]);
          await rooms.open(room.campaign, room.loader, room.page);
        },
        compacted: (_room, was) => told.push(["compacted", [...was.keys()]]),
      },
      retryMs: opts.retryMs ?? 50,
    });
    return { rooms, executors, told };
  }

  async function opened(rooms: Rooms, campaign: string, account: string, page: string): Promise<Room> {
    const loaded = await rooms.open(campaign, account, page);
    assert.ok("room" in loaded);
    return loaded.room;
  }

  /** An edit that is no secret action and adds a secret after the body's block at `at`, the body itself unchanged. */
  async function addSecret(room: Room, account: string, at: number, words: string): Promise<{ first: StoreFirst; id: string; history: string }> {
    const [id, history] = [randomUUID(), randomUUID()];
    const first: StoreFirst = {
      edit: { account, tab: "t1", n: 1, at: await now(), docs: new Map([[id, { urgent: false }]]) },
      scratches: new Map([[id, buildDocument(doc(paragraph(text(words))), drawClient())]]),
      places: new Map([[id, { anchor: anchorsIn(room.body.ydoc, [{ id, at }]).get(id)!, place: 0 }]]),
      histories: new Map([[id, history]]),
      took: new Set(),
      handles: new Map(),
      action: false,
    };
    return { first, id, history };
  }

  /** The take as the edit door plays it for an added secret: the secret joins the room. */
  const takingAdd = (room: Room, made: { first: StoreFirst; id: string; history: string }, order: unknown[]) => (taken: unknown) => {
    order.push(["taken", taken]);
    room.secrets.set(made.id, { ydoc: made.first.scratches.get(made.id)!, history: made.history, storedSv: new Uint8Array([0]), ...made.first.places.get(made.id)! });
  };

  /** The take as the edit door plays it: each secret the edit adds joins the room, each it deletes goes, and each it keeps stands where the edit put it. */
  const taking = (room: Room, first: StoreFirst) => () => {
    for (const id of [...room.secrets.keys()]) if (!first.places.has(id)) room.secrets.delete(id);
    for (const [id, p] of first.places) {
      const s = room.secrets.get(id);
      if (s !== undefined) Object.assign(s, p);
      else room.secrets.set(id, { ydoc: first.scratches.get(id)!, history: first.histories.get(id)!, storedSv: new Uint8Array([0]), ...p });
    }
  };

  async function pageRow(page: string) {
    const { rows } = await owner.query<{ body: BodyJson; body_rev: number; secret_rev: number | null }>("select body, body_rev, secret_rev from pages where id = $1", [page]);
    return rows[0]!;
  }

  async function secretRows(page: string) {
    const { rows } = await owner.query<{ id: string; body: BodyJson; at: number; place: number; history: string; structs: number; built: number }>(
      "select id::text as id, body, at, place, ydoc_id::text as history, ydoc_structs as structs, ydoc_build_structs as built from page_secrets where page_id = $1 order by at, place",
      [page],
    );
    return rows;
  }

  test("writes a Make secret's scratches in place of the room's documents, the new secret with its history as its first state, and the body's secret_rev at the store's revision, the room as it was (D-261222-159)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Hidden words"))) });
    const room = await load(campaign, dm, page);
    const { first, id, history } = await makeSecret(room, dm, 1, "Hidden words");
    const { outcome, corrected } = await storeFirst(first, room);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual([...outcome.svs.keys()], ["body", id]);
    assert.deepEqual(outcome.svs.get(id), Y.encodeStateVector(first.scratches.get(id)!));
    const row = await pageRow(page);
    assert.deepEqual([row.body, row.body_rev, row.secret_rev], [doc(paragraph(text("Harbor lights"))), outcome.stored, outcome.stored]);
    const [secret, ...others] = await secretRows(page);
    assert.deepEqual(others, []);
    assert.deepEqual({ ...secret, structs: undefined, built: undefined }, { id, body: doc(paragraph(text("Hidden words"))), at: 1, place: 0, history, structs: undefined, built: undefined });
    assert.equal(secret!.structs, secret!.built, "its first state's count is its build count");
    const stored = await storedBody(page);
    assert.deepEqual(stored.body_ydoc, Buffer.from(Y.encodeStateAsUpdate(first.scratches.get("body")!)), "the scratch's state");
    assert.deepEqual(jsonOf(room.body.ydoc), doc(paragraph(text("Harbor lights")), paragraph(text("Hidden words"))), "the room takes it only after");
    assert.equal(room.secrets.size, 0);
    assert.deepEqual(corrected, []);
  });

  test("deletes a secret by Delete secret, writing no document, and keeps its ID at the store's revision (D-261222-18)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const gone = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Gone"))) });
    const kept = await insertSecret(owner, { campaign, page, at: 1, place: 1, body: doc(paragraph(text("Kept"))) });
    const room = await load(campaign, dm, page);
    const before = await storedBody(page);
    const k = room.secrets.get(kept)!;
    const first: StoreFirst = {
      edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map() },
      scratches: new Map(),
      places: new Map([[kept, { anchor: k.anchor, place: 0 }]]),
      histories: new Map(),
      took: new Set(),
      handles: new Map(),
      action: true,
    };
    const { outcome } = await storeFirst(first, room);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual([...outcome.svs.keys()], []);
    // The place the edit gives the other secret waits for a store that writes the body or that secret (STORE-OPUS-12).
    assert.deepEqual((await secretRows(page)).map((r) => [r.id, r.place]), [[kept, 1]], "the other secret as stored");
    assert.deepEqual(outcome.places?.get(kept)?.place, 1);
    const deleted = await owner.query<{ id: string; rev: number }>("select id::text as id, deleted_rev as rev from page_deleted_secrets where page_id = $1", [page]);
    assert.deepEqual(deleted.rows, [{ id: gone, rev: outcome.stored }]);
    const after = await storedBody(page);
    assert.deepEqual([after.body, after.body_ydoc], [before.body, before.body_ydoc], "the body as stored");
  });

  test("writes its corrections and the handles it brings into its scratch alone, which the room's take relays, never into the room's document", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
    const handle = randomUUID();
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Ask "), mention(handle, "Mira"))) });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, 'Mira')`,
      [page, handle, campaign, mira],
    );
    const room = await load(campaign, dm, page);
    await owner.query("update page_links set label = 'Mira Vell' where id = $1", [handle]);
    // Another body change: a new block with a new mention, stored before it is relayed (D-261222-24).
    const body = scratchOf(room.body.ydoc);
    const added = randomUUID();
    const p = block("See ");
    const node = new Y.XmlElement("pageMention");
    node.setAttribute("link", added);
    node.setAttribute("text", "Lantern");
    p.insert(1, [node]);
    fragmentOf(body).insert(1, [p]);
    const first: StoreFirst = {
      edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: true }]]) },
      scratches: new Map([["body", body]]),
      places: new Map(),
      histories: new Map(),
      took: new Set(),
      handles: new Map([[added, { label: "Lantern", secret: null, target: lantern, renewed: false, account: dm }]]),
      action: false,
    };
    const { outcome, corrected } = await storeFirst(first, room);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual(corrected, [], "nothing told before the room holds it");
    assert.deepEqual(jsonOf(body), doc(paragraph(text("Ask "), mention(handle, "Mira Vell")), paragraph(text("See "), mention(added, "Lantern"))));
    assert.deepEqual(jsonOf(room.body.ydoc), doc(paragraph(text("Ask "), mention(handle, "Mira"))));
    const written = Y.decodeUpdate(Y.encodeStateAsUpdate(body, Y.encodeStateVector(room.body.ydoc))).structs.map((st) => st.id.client);
    assert.ok(written.includes(room.client), "the correction is the room's own");
    assert.deepEqual((await storedBody(page)).body, jsonOf(body));
    const rows = await owner.query<{ id: string; label: string; target: string }>("select id::text as id, label, target_page_id::text as target from page_links where source_page_id = $1 order by label", [page]);
    assert.deepEqual(rows.rows, [
      { id: added, label: "Lantern", target: lantern },
      { id: handle, label: "Mira Vell", target: mira },
    ]);
    assert.equal(room.handles.size, 0);
  });

  test("writes a secret the room took unstored on a timed store, with the history the room gave it", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const room = await load(campaign, dm, page);
    const [id, history] = [randomUUID(), randomUUID()];
    const ydoc = buildDocument(doc(paragraph(text("Empty at first"))), drawClient());
    room.secrets.set(id, { ydoc, history, storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 });
    const { outcome } = await store(room, [id], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    const [row] = await secretRows(page);
    assert.deepEqual([row!.id, row!.history, row!.body], [id, history, doc(paragraph(text("Empty at first")))]);
  });

  test("is refused for the budget, the campaign's cap on secrets, or its account no longer writing the page, as no one else, writing nothing", async () => {
    const fresh = async () => {
      const [dm, other] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = await seedCampaign(owner, [
        [dm, "dm"],
        [other, "dm"],
      ]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Hidden words"))) });
      const room = await load(campaign, dm, page);
      const made = await makeSecret(room, dm, 1, "Hidden words ".repeat(400));
      return { dm, other, campaign, page, room, ...made };
    };
    const unchanged = async (w: Awaited<ReturnType<typeof fresh>>, before: Awaited<ReturnType<typeof pageRow>>) => {
      assert.deepEqual(await pageRow(w.page), before);
      assert.deepEqual(await secretRows(w.page), []);
      assert.equal(w.room.secrets.size, 0);
    };

    const full = await fresh();
    let before = await pageRow(full.page);
    // The DMs' other pages fill their budget, as far as the store's check reads it.
    await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [full.campaign, 256 * 1024 * 1024]);
    assert.deepEqual((await storeFirst(full.first, full.room)).outcome, { refused: "page_space" });
    await unchanged(full, before);

    const capped = await fresh();
    before = await pageRow(capped.page);
    // The campaign holds 50,000 secrets on its other pages, in batches of 10,000 rows, as every large seed does.
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body, text_bytes)
       select gen_random_uuid(), $1, 'person', 'Seeded', '{seeded}', 'dms', $2, '{"type":"doc","content":[{"type":"paragraph"}]}', 0 from generate_series(1, 500)`,
      [capped.campaign, capped.dm],
    );
    for (let start = 0; start < 50_000; start += 10_000) {
      await owner.query(
        `insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place)
         select $1, p.id, gen_random_uuid(), 'dms', '{"type":"doc","content":[{"type":"paragraph"}]}', '\\x01', 0, n.place
           from (select id, row_number() over (order by id) - 1 as k from pages where campaign_id = $1 and title = 'Seeded') p
           cross join generate_series(0, 99) as n (place)
          where p.k * 100 + n.place >= $2 and p.k * 100 + n.place < $3`,
        [capped.campaign, start, start + 10_000],
      );
    }
    assert.deepEqual((await storeFirst(capped.first, capped.room)).outcome, { refused: "secret_limit", max: 50_000 });
    await unchanged(capped, before);

    const demoted = await fresh();
    before = await pageRow(demoted.page);
    await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [demoted.campaign, demoted.dm]);
    assert.deepEqual((await storeFirst(demoted.first, demoted.room, { editors: () => [demoted.other] })).outcome, { refused: "read_only" }, "no other writer stores what it sent");
    await unchanged(demoted, before);
  });
  test("stores an add outside a secret action before the room takes it, and on a full page takes it unstored, told, and stores it with its history on the room's retry", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const order: unknown[] = [];
    const w = roomsOver(async (ask, real) => {
      const outcome = await real(ask);
      order.push(["store", Object.keys(outcome)[0]]);
      return outcome;
    });

    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    let room = await opened(w.rooms, campaign, dm, page);
    let made = await addSecret(room, dm, 1, "Hidden words");
    let ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, made.first, takingAdd(room, made, order)));
    assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
    assert.deepEqual(order, [["store", "stored"], ["taken", ran.value]], "on disk before the room takes it");
    assert.deepEqual(
      (await secretRows(page)).map((r) => [r.id, r.history, r.body]),
      [[made.id, made.history, doc(paragraph(text("Hidden words")))]],
    );

    const full = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    room = await opened(w.rooms, campaign, dm, full);
    made = await addSecret(room, dm, 1, "Kept on the device");
    order.length = 0;
    w.told.length = 0;
    // The DMs' other pages fill their budget, as far as the store's check reads it.
    const fill = 256 * 1024 * 1024;
    await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
    ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, made.first, takingAdd(room, made, order)));
    assert.deepEqual(ran, { value: { unstored: "page_space" } });
    assert.deepEqual(order, [["store", "refused"], ["taken", { unstored: "page_space" }]]);
    assert.deepEqual(w.told, [["unstored", made.id, "page_space"]]);
    assert.deepEqual(await secretRows(full), []);
    await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
    await until("the retry's store", async () => (await secretRows(full)).length > 0);
    assert.deepEqual(
      (await secretRows(full)).map((r) => [r.id, r.history, r.body]),
      [[made.id, made.history, doc(paragraph(text("Kept on the device")))]],
    );
    await w.rooms.stop();
  });

  test("writes a secret the room took unstored that a later edit stored first changes, under the history the room gave it, and with the budget still full takes that edit unstored (STORE-FABLE-1)", async () => {
    const fill = 256 * 1024 * 1024;
    for (const full of [false, true]) {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const w = roomsOver((ask, real) => real(ask), { retryMs: 60_000 });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const room = await opened(w.rooms, campaign, dm, page);
      const made = await addSecret(room, dm, 1, "Never stored yet");
      await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
      const added = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, made.first, takingAdd(room, made, [])));
      assert.deepEqual(added, { value: { unstored: "page_space" } });
      if (!full) await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
      // One edit that adds a block to the body and types in the secret, stored first for its new block. Its histories
      // name only the secrets it adds, none.
      const body = scratchOf(room.body.ydoc);
      fragmentOf(body).insert(1, [block("Tide words")]);
      const secret = scratchOf(room.secrets.get(made.id)!.ydoc);
      firstText(secret).insert(0, "More ");
      const first: StoreFirst = {
        edit: { account: dm, tab: "t1", n: 2, at: await now(), docs: new Map([["body", { urgent: false }], [made.id, { urgent: false }]]) },
        scratches: new Map([["body", body], [made.id, secret]]),
        places: new Map([...room.secrets].map(([id, sec]) => [id, { anchor: sec.anchor, place: sec.place }])),
        histories: new Map(),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
      const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, () => undefined));
      if (full) {
        assert.deepEqual(ran, { value: { unstored: "page_space" } }, "taken unstored, as any edit at a full budget");
        assert.deepEqual(await secretRows(page), []);
      } else {
        assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
        assert.deepEqual((await secretRows(page)).map((r) => [r.id, r.history, r.body]), [[made.id, made.history, doc(paragraph(text("More Never stored yet")))]]);
      }
      await w.rooms.stop();
    }
  });

  test("keeps the ID of a secret an action deletes though no store wrote it, so the room's next load knows it (D-261222-18)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    // No retry within the test, so no store writes the added secret before its deletion.
    const w = roomsOver((ask, real) => real(ask), { retryMs: 60_000 });
    const room = await opened(w.rooms, campaign, dm, page);
    const made = await addSecret(room, dm, 1, "Never stored");
    const fill = 256 * 1024 * 1024;
    await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
    const added = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, made.first, takingAdd(room, made, [])));
    assert.deepEqual(added, { value: { unstored: "page_space" } });
    await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
    const deleting: StoreFirst = { edit: { account: dm, tab: "t1", n: 2, at: await now(), docs: new Map() }, scratches: new Map(), places: new Map(), histories: new Map(), took: new Set(), handles: new Map(), action: true };
    const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, deleting, () => room.secrets.delete(made.id)));
    assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
    assert.deepEqual(await secretRows(page), [], "no store wrote it");
    const rows = await owner.query<{ id: string; rev: number }>("select id::text as id, deleted_rev as rev from page_deleted_secrets where page_id = $1", [page]);
    assert.deepEqual(rows.rows, [{ id: made.id, rev: ran.value.stored }]);
    await w.rooms.stop();
    assert.deepEqual([...(await load(campaign, dm, page)).deleted], [made.id], "the next load knows it, so the tab's add sent again is answered as deleted");
  });

  test("an edit whose store stood but lost its COMMIT's answer ends on the page once: the room loads again from what is stored, the tab's copy changes nothing, and no store of the old room writes over it", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const w = roomsOver(async (ask, real) => {
      const outcome = await real(ask);
      if (ask.first !== undefined) throw new CommitOutcomeUnknown(new Error("the connection closed after its COMMIT"));
      return outcome;
    });
    const room = await opened(w.rooms, campaign, dm, page);
    const body = scratchOf(room.body.ydoc);
    fragmentOf(body).insert(1, [block("Tide words")]);
    const sent = Y.encodeStateAsUpdate(body, Y.encodeStateVector(room.body.ydoc));
    const first: StoreFirst = {
      edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: false }]]) },
      scratches: new Map([["body", body]]),
      places: new Map(),
      histories: new Map(),
      took: new Set(),
      handles: new Map(),
      action: false,
    };
    let taken = 0;
    const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, () => taken++));
    assert.deepEqual(ran, { value: { changed: true } }, "answered stale with waiting");
    assert.equal(taken, 0);
    assert.deepEqual(w.told, [["changed", ["body"]]], "each holder of the body opens again, since the load keeps its history and resets no one");
    const both = doc(paragraph(text("Harbor lights")), paragraph(text("Tide words")));
    assert.deepEqual((await storedBody(page)).body, both, "the store stood");
    const again = w.rooms.get(campaign, page);
    assert.ok(again !== null && again !== room, "the page loaded again");
    assert.deepEqual(jsonOf(again.body.ydoc), both);
    const sv = Y.encodeStateVector(again.body.ydoc);
    Y.applyUpdate(again.body.ydoc, sent);
    assert.deepEqual(Y.encodeStateVector(again.body.ydoc), sv, "the tab's copy, sent again, changes nothing");
    const at = await now();
    const accepted = await w.executors.run(campaign, dm, 0, async () => {
      firstText(again.body.ydoc).insert(0, "Old ");
      return w.rooms.accepted(again, { account: dm, tab: "t1", n: 2, at, docs: new Map([["body", { urgent: false }]]) });
    });
    assert.deepEqual(accepted, { value: true });
    assert.equal(w.rooms.accepted(room, { account: dm, tab: "t1", n: 3, at, docs: new Map([["body", { urgent: false }]]) }), false, "the old room takes nothing");
    await w.rooms.stop();
    assert.deepEqual((await storedBody(page)).body, doc(paragraph(text("Old Harbor lights")), paragraph(text("Tide words"))), "the edit once");
  });

  describe("a mention cut from one secret and pasted into another (STORE-OPUS-3)", () => {
    const mentionNode = (link: string, label: string) => {
      const node = new Y.XmlElement("pageMention");
      node.setAttribute("link", link);
      node.setAttribute("text", label);
      return node;
    };

    async function linksOf(page: string) {
      const { rows } = await owner.query<{ id: string; label: string; target: string | null; secret: string | null; detached: boolean }>(
        "select id::text as id, label, target_page_id::text as target, source_secret::text as secret, detached_at is not null as detached from page_links where source_page_id = $1",
        [page],
      );
      return rows;
    }

    /** A page whose stored secret mentions a page, with the link row its write left, a second secret when `two`, and a room whose cut of the mention no store took. */
    async function cut(two: boolean, w: ReturnType<typeof roomsOver>) {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const handle = randomUUID();
      const from = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("From "), mention(handle, "Lantern"))) });
      const to = two ? await insertSecret(owner, { campaign, page, at: 1, place: 1, body: doc(paragraph(text("To "))) }) : null;
      await owner.query(
        `insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, label)
         values ($1, $2, $3, 'body', $4, $5, 'From Lantern', 5, 7, 'Lantern')`,
        [page, handle, campaign, from, lantern],
      );
      const room = await opened(w.rooms, campaign, dm, page);
      const at = await now();
      await w.executors.run(campaign, dm, 0, async () => {
        (fragmentOf(room.secrets.get(from)!.ydoc).get(0) as Y.XmlElement).delete(1, 1);
        return w.rooms.accepted(room, { account: dm, tab: "t1", n: 1, at, docs: new Map([[from, { urgent: false }]]) });
      });
      return { dm, campaign, lantern, page, handle, from, to, room };
    }

    test("the secret it is pasted into waits for the store of the one it was cut from, then stores right after it with the link row", async () => {
      const asks: string[][] = [];
      const errors: string[] = [];
      const w = roomsOver(
        async (ask, real) => {
          asks.push([...ask.docs]);
          return real(ask);
        },
        { retryMs: 60_000, log: { warn: () => undefined, error: (_fields, msg) => errors.push(msg) } },
      );
      const { dm, campaign, lantern, page, handle, from, to, room } = await cut(true, w);
      const at = await now();
      await w.executors.run(campaign, dm, 0, async () => {
        (fragmentOf(room.secrets.get(to!)!.ydoc).get(0) as Y.XmlElement).insert(1, [mentionNode(handle, "Lantern")]);
        return w.rooms.accepted(room, { account: dm, tab: "t1", n: 2, at, docs: new Map([[to!, { urgent: true }]]) });
      });
      await until("both stores", () => w.rooms.unstoredOf(room).size === 0);
      assert.deepEqual(asks, [[from], [to]]);
      assert.deepEqual(errors, []);
      assert.deepEqual(w.told, [
        ["stored", [from]],
        ["stored", [to]],
      ]);
      assert.deepEqual((await secretRows(page)).map((r) => r.body), [doc(paragraph(text("From "))), doc(paragraph(text("To "), mention(handle, "Lantern")))]);
      assert.deepEqual(await linksOf(page), [{ id: handle, label: "Lantern", target: lantern, secret: to, detached: false }]);
      await w.rooms.stop();
    });

    test("an edit stored first that adds a secret holding it writes the secret it was cut from in the same store", async () => {
      const asks: string[][] = [];
      const w = roomsOver(
        async (ask, real) => {
          asks.push([...ask.docs]);
          return real(ask);
        },
        { retryMs: 60_000 },
      );
      const { dm, campaign, lantern, page, handle, from, room } = await cut(false, w);
      const [id, history] = [randomUUID(), randomUUID()];
      const first: StoreFirst = {
        edit: { account: dm, tab: "t1", n: 2, at: await now(), docs: new Map([[id, { urgent: false }]]) },
        scratches: new Map([[id, buildDocument(doc(paragraph(text("New "), mention(handle, "Lantern"))), drawClient())]]),
        places: new Map([
          [from, { anchor: room.secrets.get(from)!.anchor, place: 0 }],
          [id, { anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 1 }],
        ]),
        histories: new Map([[id, history]]),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
      const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, takingAdd(room, { first, id, history }, [])));
      assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
      assert.deepEqual(asks.map((a) => new Set(a)), [new Set([id, from])]);
      assert.equal(w.rooms.unstoredOf(room).size, 0);
      assert.deepEqual((await secretRows(page)).map((r) => [r.id, r.body]), [
        [from, doc(paragraph(text("From ")))],
        [id, doc(paragraph(text("New "), mention(handle, "Lantern")))],
      ]);
      assert.deepEqual(await linksOf(page), [{ id: handle, label: "Lantern", target: lantern, secret: id, detached: false }]);
      await w.rooms.stop();
    });

    test("an edit stored first that moves the secret it was pasted into writes the secret it was cut from in the same store (STORE-OPUS-14)", async () => {
      const asks: string[][] = [];
      const w = roomsOver(
        async (ask, real) => {
          asks.push([...ask.docs]);
          return real(ask);
        },
        { retryMs: 60_000 },
      );
      const { dm, campaign, lantern, page, handle, from, to, room } = await cut(true, w);
      const pastedAt = await now();
      const id = randomUUID();
      const first: StoreFirst = {
        edit: { account: dm, tab: "t1", n: 3, at: await now(), docs: new Map([[id, { urgent: false }], [to!, { urgent: false, moved: true }]]) },
        scratches: new Map([[id, buildDocument(doc(paragraph(text("New"))), drawClient())]]),
        // The secret holding the mention moves before the one it was cut from.
        places: new Map([
          [to!, { anchor: room.secrets.get(to!)!.anchor, place: 0 }],
          [from, { anchor: room.secrets.get(from)!.anchor, place: 1 }],
          [id, { anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 2 }],
        ]),
        histories: new Map([[id, randomUUID()]]),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
      const ran = await w.executors.run(campaign, dm, 0, async () => {
        (fragmentOf(room.secrets.get(to!)!.ydoc).get(0) as Y.XmlElement).insert(1, [mentionNode(handle, "Lantern")]);
        assert.ok(w.rooms.accepted(room, { account: dm, tab: "t1", n: 2, at: pastedAt, docs: new Map([[to!, { urgent: false }]]) }));
        return w.rooms.storeFirst(room, first, taking(room, first));
      });
      assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
      assert.deepEqual(asks.map((a) => new Set(a)), [new Set([id, to, from])]);
      assert.equal(w.rooms.unstoredOf(room).size, 0);
      assert.deepEqual((await secretRows(page)).map((r) => [r.id, r.body]), [
        [to, doc(paragraph(text("To "), mention(handle, "Lantern")))],
        [from, doc(paragraph(text("From ")))],
        [id, doc(paragraph(text("New")))],
      ]);
      assert.deepEqual(await linksOf(page), [{ id: handle, label: "Lantern", target: lantern, secret: to, detached: false }]);
      await w.rooms.stop();
    });
  });

  describe("a new link whose target goes before its store (STORE-OPUS-1, ROOMS-STORE-ASTRA-02)", () => {
    async function linkRows(page: string) {
      const { rows } = await owner.query<{ id: string; label: string | null; target: string | null; detached: boolean }>(
        "select id::text as id, label, target_page_id::text as target, detached_at is not null as detached from page_links where source_page_id = $1",
        [page],
      );
      return new Map(rows.map((r) => [r.id, { label: r.label, target: r.target, detached: r.detached }]));
    }

    /** Adds to the room's body a mention of `mentioned` and a page link to `linked`, each a handle the room holds unstored, as an edit of `account` leaves them. */
    function addLinks(room: Room, mentioned: string, linked: string, renewed = false, account: string | null = room.loader): { mention: string; link: string } {
      const [m, l] = [randomUUID(), randomUUID()];
      const para = fragmentOf(room.body.ydoc).get(0) as Y.XmlElement;
      const node = new Y.XmlElement("pageMention");
      node.setAttribute("link", m);
      node.setAttribute("text", "Lantern");
      const words = new Y.XmlText();
      words.insert(0, "the inn", { pageLink: { link: l } });
      para.insert(para.length, [node, words]);
      room.handles.set(m, { label: "Lantern", secret: null, target: mentioned, renewed, account });
      room.handles.set(l, { label: null, secret: null, target: linked, renewed, account });
      return { mention: m, link: l };
    }

    const dead = (label: string | null) => ({ label, target: null, detached: false });

    test("a DM's new mention and page link of a page deleted for good, and renewed ones whose target goes before their rows go in, are stored as dead links, attached with no target and the room's label", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const gone = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const room = await load(campaign, dm, page);
      const fresh = addLinks(room, gone, gone);
      const renewed = addLinks(room, gone, gone, true);
      await owner.query("delete from pages where id = $1", [gone]);
      const { outcome } = await store(room, ["body"], [dm]);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      const rows = await linkRows(page);
      for (const made of [fresh, renewed]) {
        assert.deepEqual(rows.get(made.mention), dead("Lantern"));
        assert.deepEqual(rows.get(made.link), dead(null));
      }
      assert.equal(room.handles.size, 0, "the store wrote every handle");
      assert.deepEqual(jsonOf(room.body.ydoc), (await storedBody(page)).body, "the mentions and links stay in the text");
    });

    test("a Player's new mention and page link of a page hidden from the Player or put in the trash before the store are stored dead, and a DM's of a page in the trash keep their target", async () => {
      const [dm, player] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = await seedCampaign(owner, [
        [dm, "dm"],
        [player, "player"],
      ]);
      const hidden = await insertPage(owner, { campaign, title: "Hidden", audience: "party" });
      const trashed = await insertPage(owner, { campaign, title: "Trashed", audience: "party" });
      const mine = await insertPage(owner, { campaign, owner: player, body: doc(paragraph(text("My notes"))) });
      const room = await load(campaign, player, mine);
      const one = addLinks(room, hidden, trashed);
      const two = addLinks(room, trashed, hidden);
      const theirs = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const dmRoom = await load(campaign, dm, theirs);
      const kept = addLinks(dmRoom, trashed, trashed);
      await owner.query("update pages set audience = 'dms' where id = $1", [hidden]);
      await owner.query("update pages set trashed_at = now(), trashed_by = $2 where id = $1", [trashed, dm]);
      const { outcome } = await store(room, ["body"], [player]);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      const rows = await linkRows(mine);
      for (const made of [one, two]) {
        assert.deepEqual(rows.get(made.mention), dead("Lantern"));
        assert.deepEqual(rows.get(made.link), dead(null));
      }
      const stored = await store(dmRoom, ["body"], [dm]);
      assert.ok("stored" in stored.outcome, JSON.stringify(stored.outcome));
      const dmRows = await linkRows(theirs);
      assert.deepEqual(dmRows.get(kept.mention), { label: "Lantern", target: trashed, detached: false });
      assert.deepEqual(dmRows.get(kept.link), { label: null, target: trashed, detached: false });
    });

    test("a store refused for room after it found a link dead leaves the room's handle dead, an edit stored first's among them, and the retry stores it so", async () => {
      const fill = 256 * 1024 * 1024;
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const gone = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const asks: string[][] = [];
      const w = roomsOver(
        async (ask, real) => {
          asks.push([...ask.docs]);
          return real(ask);
        },
        { retryMs: 60_000 },
      );
      const room = await opened(w.rooms, campaign, dm, page);
      // One edit that adds a block with a new mention, stored first for its new block.
      const handle = randomUUID();
      const body = scratchOf(room.body.ydoc);
      const block = new Y.XmlElement("paragraph");
      const node = new Y.XmlElement("pageMention");
      node.setAttribute("link", handle);
      node.setAttribute("text", "Lantern");
      block.insert(0, [new Y.XmlText("Ask "), node]);
      fragmentOf(body).insert(1, [block]);
      const first: StoreFirst = {
        edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: false }]]) },
        scratches: new Map([["body", body]]),
        places: new Map(),
        histories: new Map(),
        took: new Set(),
        handles: new Map([[handle, { label: "Lantern", secret: null, target: gone, renewed: false, account: dm }]]),
        action: false,
      };
      await owner.query("delete from pages where id = $1", [gone]);
      await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
      const take = () => Y.applyUpdate(room.body.ydoc, Y.encodeStateAsUpdate(body, Y.encodeStateVector(room.body.ydoc)));
      const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, take));
      assert.deepEqual(ran, { value: { unstored: "page_space" } });
      assert.deepEqual(room.handles.get(handle), { label: "Lantern", secret: null, target: null, renewed: true, account: dm }, "taken dead, so no later store asks again");
      // A timed store's own new links, refused for room the same way.
      const timed = addLinks(room, gone, gone);
      const refused = await w.executors.run(campaign, SYSTEM, 0, () => w.rooms.storeNow(campaign, page));
      assert.ok("value" in refused, JSON.stringify(refused));
      assert.deepEqual(w.rooms.unstoredOf(room), new Set(["body"]));
      for (const h of [timed.mention, timed.link]) assert.equal(room.handles.get(h)?.target, null, "left dead by the timed store");
      assert.equal(room.handles.get(timed.mention)?.renewed, true);
      await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
      const stored = await w.executors.run(campaign, SYSTEM, 0, () => w.rooms.storeNow(campaign, page));
      assert.ok("value" in stored, JSON.stringify(stored));
      assert.equal(w.rooms.unstoredOf(room).size, 0);
      const rows = await linkRows(page);
      assert.deepEqual([handle, timed.mention, timed.link].map((h) => rows.get(h)), [dead("Lantern"), dead("Lantern"), dead(null)]);
      assert.equal(room.handles.size, 0);
      await w.rooms.stop();
    });

    describe("brought by another account than the store's (STORE-OPUS-16)", () => {
      /** The pool, but that `before` runs ahead of its `n`th checkout, and the checkouts counted. */
      const checkingOut = (n: number, before: () => Promise<void>): { pool: pg.Pool; count: () => number } => {
        let count = 0;
        const counted = new Proxy(pool, {
          get(target, prop) {
            if (prop === "connect")
              return async () => {
                if (++count === n) await before();
                return target.connect();
              };
            const value = Reflect.get(target, prop) as unknown;
            return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
          },
        });
        return { pool: counted, count: () => count };
      };

      async function twoDms() {
        const [dm1, dm2] = [await insertAccount(owner), await insertAccount(owner)];
        const campaign = await seedCampaign(owner, [
          [dm1, "dm"],
          [dm2, "dm"],
        ]);
        // An only-me page of the first DM's, which no other DM reads.
        const mine = await insertPage(owner, { campaign, owner: dm1, title: "Only me" });
        const gone = await insertPage(owner, { campaign, title: "The Old Lantern" });
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const room = await load(campaign, dm1, page);
        return { dm1, dm2, campaign, mine, gone, page, room };
      }

      test("keeps its target where that account reads it, and is dead where it does not, as one the store's own account brought is", async () => {
        const { dm1, dm2, mine, gone, page, room } = await twoDms();
        const read = addLinks(room, mine, mine, false, dm1);
        const unread = addLinks(room, gone, gone, false, dm1);
        const own = addLinks(room, mine, mine, false, dm2);
        await owner.query("delete from pages where id = $1", [gone]);
        // The newest author stores first.
        const { outcome } = await store(room, ["body"], [dm2, dm1]);
        assert.ok("stored" in outcome, JSON.stringify(outcome));
        const rows = await linkRows(page);
        assert.deepEqual(rows.get(read.mention), { label: "Lantern", target: mine, detached: false });
        assert.deepEqual(rows.get(read.link), { label: null, target: mine, detached: false });
        for (const made of [unread, own]) {
          assert.deepEqual(rows.get(made.mention), dead("Lantern"));
          assert.deepEqual(rows.get(made.link), dead(null));
        }
        assert.equal(room.handles.size, 0, "the store wrote every handle");
      });

      test("read for one store alone: refused for room after, the room's handle keeps its target unrenewed, and the next store reads it again", async () => {
        const fill = 256 * 1024 * 1024;
        const { dm1, dm2, campaign, mine, page, room } = await twoDms();
        const read = addLinks(room, mine, mine, false, dm1);
        const own = addLinks(room, mine, mine, false, dm2);
        await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
        const refused = await store(room, ["body"], [dm2]);
        assert.deepEqual(refused.outcome, { refused: "page_space", dead: new Set([own.mention, own.link]) });
        assert.deepEqual(room.handles.get(read.mention), { label: "Lantern", secret: null, target: mine, renewed: false, account: dm1 });
        assert.deepEqual(room.handles.get(read.link), { label: null, secret: null, target: mine, renewed: false, account: dm1 });
        assert.equal(room.handles.get(own.mention)?.target, null, "the store's own account's refusal stays");
        await owner.query("update page_bytes set bytes = bytes - $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
        const { outcome } = await store(room, ["body"], [dm2]);
        assert.ok("stored" in outcome, JSON.stringify(outcome));
        const rows = await linkRows(page);
        assert.deepEqual([rows.get(read.mention)?.target, rows.get(read.link)?.target, rows.get(own.mention)?.target], [mine, mine, null]);
      });

      test("whose target goes after the read meets the foreign key and is dead on the next run, never read again", async () => {
        const { dm1, dm2, mine, page, room } = await twoDms();
        // A mention alone, so one refusal names it and one read reads it.
        const handle = randomUUID();
        const node = new Y.XmlElement("pageMention");
        node.setAttribute("link", handle);
        node.setAttribute("text", "Lantern");
        (fragmentOf(room.body.ydoc).get(0) as Y.XmlElement).insert(1, [node]);
        room.handles.set(handle, { label: "Lantern", secret: null, target: mine, renewed: false, account: dm1 });
        // The refused run, the read, and then the target goes before the second run.
        const gonePool = checkingOut(3, async () => void (await owner.query("delete from pages where id = $1", [mine])));
        const { outcome } = await store(room, ["body"], [dm2], { pool: gonePool.pool });
        assert.ok("stored" in outcome, JSON.stringify(outcome));
        assert.equal(gonePool.count(), 4, "three runs and one read");
        assert.deepEqual((await linkRows(page)).get(handle), dead("Lantern"));
      });

      test("whose read throws makes the store throw, every handle left as the room held it", async () => {
        const { dm1, dm2, gone, mine, page, room } = await twoDms();
        const read = addLinks(room, mine, mine, false, dm1);
        const own = addLinks(room, gone, gone, false, dm2);
        await owner.query("delete from pages where id = $1", [gone]);
        const before = new Map(room.handles);
        const busy = checkingOut(2, async () => {
          throw new PoolBusy("in_use", false, new Error("timeout exceeded when trying to connect"));
        });
        await assert.rejects(store(room, ["body"], [dm2], { pool: busy.pool }), PoolBusy);
        assert.deepEqual(room.handles, before, "nothing dead, the store's own account's refusal among them");
        assert.deepEqual([...(await linkRows(page)).keys()], []);
        assert.equal(room.handles.get(own.mention)?.target, gone, "the store's own account's refusal is not marked dead either");
      });
    });

    test("an image swept before the store goes from the document the store writes, which stores", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const asset = await insertImage(owner, { campaign });
      const room = await load(campaign, dm, page);
      const image = new Y.XmlElement("image");
      image.setAttribute("asset", asset);
      image.setAttribute("alt", "");
      fragmentOf(room.body.ydoc).insert(1, [image]);
      await owner.query("delete from assets where id = $1", [asset]);
      const { outcome } = await store(room, ["body"], [dm]);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      assert.deepEqual((await storedBody(page)).body, doc(paragraph(text("Harbor lights"))));
      assert.deepEqual(jsonOf(room.body.ydoc), doc(paragraph(text("Harbor lights"))), "the room's document lost it too");
    });
  });

  describe("a mention moved out of a secret that is then deleted (STORE-OPUS-4)", () => {
    async function linkRows(page: string) {
      const { rows } = await owner.query<{ id: string; secret: string | null; label: string | null; target: string | null; detached: boolean; fresh: boolean | null }>(
        `select id::text as id, source_secret::text as secret, label, target_page_id::text as target, detached_at is not null as detached,
                detached_at > now() - interval '1 minute' as fresh
           from page_links where source_page_id = $1`,
        [page],
      );
      return new Map(rows.map((r) => [r.id, r]));
    }

    const row = (secret: string | null, target: string | null, detached: boolean) => ({ secret, label: "Lantern", target, detached });
    const rowOf = async (page: string, handle: string) => {
      const r = (await linkRows(page)).get(handle);
      return r === undefined ? undefined : { secret: r.secret, label: r.label, target: r.target, detached: r.detached };
    };

    /** A secret's stored row for the mention `handle`, attached, labeled as the mention is. */
    async function mentionRow(campaign: string, page: string, secret: string, handle: string, target: string | null): Promise<void> {
      await owner.query(
        `insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, label)
         values ($1, $2, $3, 'body', $4, $5, '', 0, 0, 'Lantern')`,
        [page, handle, campaign, secret, target],
      );
    }

    /** Moves the mention of `handle` from the first block of `from` to the end of the first block of `to`, as a cut and a paste in the room leave them. */
    function moveMention(from: Y.Doc, to: Y.Doc, handle: string): void {
      const source = fragmentOf(from).get(0) as Y.XmlElement;
      const at = source.toArray().findIndex((n) => n instanceof Y.XmlElement && n.getAttribute("link") === handle);
      assert.ok(at >= 0);
      source.delete(at, 1);
      const node = new Y.XmlElement("pageMention");
      node.setAttribute("link", handle);
      node.setAttribute("text", "Lantern");
      const block = fragmentOf(to).get(0) as Y.XmlElement;
      block.insert(block.length, [node]);
    }

    /** **Delete secret** of `gone`, as the edit's check leaves it, with no scratch and the places `places` gives every other secret. */
    async function deleting(account: string, places: ReadonlyMap<string, { anchor: Uint8Array; place: number }>): Promise<StoreFirst> {
      return { edit: { account, tab: "t1", n: 1, at: await now(), docs: new Map() }, scratches: new Map(), places, histories: new Map(), took: new Set(), handles: new Map(), action: true };
    }

    /** The take of a **Delete secret** as the edit door plays it: the secret leaves the room, and the others take their places. */
    function take(room: Room, gone: string, first: StoreFirst): void {
      room.secrets.delete(gone);
      for (const [id, p] of first.places) Object.assign(room.secrets.get(id)!, p);
    }

    /** A secret no store has written, after the body's first block at `place`. */
    function unwritten(room: Room, words: string, place: number): string {
      const id = randomUUID();
      room.secrets.set(id, { ydoc: buildDocument(doc(paragraph(text(words))), drawClient()), history: randomUUID(), storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place });
      return id;
    }

    const holds = (json: BodyJson, handle: string) => JSON.stringify(json).includes(`"link":"${handle}"`);

    test("moves each row of the deleted secret whose handle another document holds to that document, detached: the body's with no secret, a stored secret's naming it, and one only a secret no store wrote holds into the room's handles, and each document's store attaches its own again", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const [toBody, toKept, toUnwritten, stays] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
      const gone = await insertSecret(owner, {
        campaign,
        page,
        at: 1,
        place: 0,
        body: doc(paragraph(text("Ask "), mention(toBody, "Lantern"), mention(toKept, "Lantern"), mention(toUnwritten, "Lantern"), mention(stays, "Lantern"))),
      });
      const kept = await insertSecret(owner, { campaign, page, at: 1, place: 1, body: doc(paragraph(text("Kept"))) });
      for (const handle of [toBody, toKept, toUnwritten, stays]) await mentionRow(campaign, page, gone, handle, lantern);
      const room = await load(campaign, dm, page);
      const fresh = unwritten(room, "Unwritten", 2);
      moveMention(room.secrets.get(gone)!.ydoc, room.body.ydoc, toBody);
      moveMention(room.secrets.get(gone)!.ydoc, room.secrets.get(kept)!.ydoc, toKept);
      moveMention(room.secrets.get(gone)!.ydoc, room.secrets.get(fresh)!.ydoc, toUnwritten);
      const first = await deleting(
        dm,
        new Map([
          [kept, { anchor: room.secrets.get(kept)!.anchor, place: 0 }],
          [fresh, { anchor: room.secrets.get(fresh)!.anchor, place: 1 }],
        ]),
      );
      const { outcome } = await storeFirst(first, room);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      assert.deepEqual(await rowOf(page, toBody), row(null, lantern, true));
      assert.deepEqual(await rowOf(page, toKept), row(kept, lantern, true));
      assert.equal(await rowOf(page, toUnwritten), undefined, "no stored secret holds it");
      assert.deepEqual(room.handles.get(toUnwritten), { label: "Lantern", secret: fresh, target: lantern, renewed: true, account: null });
      assert.equal(await rowOf(page, stays), undefined, "a handle no other document holds goes with its secret");
      take(room, gone, first);
      const stored = await store(room, ["body", kept, fresh], [dm]);
      assert.ok("stored" in stored.outcome, JSON.stringify(stored.outcome));
      assert.deepEqual(stored.corrected, [], "no mention went");
      assert.deepEqual(await rowOf(page, toBody), row(null, lantern, false));
      assert.deepEqual(await rowOf(page, toKept), row(kept, lantern, false));
      assert.deepEqual(await rowOf(page, toUnwritten), row(fresh, lantern, false));
      assert.ok(holds((await storedBody(page)).body, toBody));
      const secrets = await secretRows(page);
      assert.ok(holds(secrets.find((s) => s.id === kept)!.body, toKept));
      assert.ok(holds(secrets.find((s) => s.id === fresh)!.body, toUnwritten));
      assert.equal(room.handles.size, 0);
    });

    test("moves a row the deleted secret's own store detached before, newest among the page's detached rows, so neither the cap of 500 nor the 30 days' purge takes it before the body's store attaches it", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const handle = randomUUID();
      const gone = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Ask "), mention(handle, "Lantern"))) });
      await mentionRow(campaign, page, gone, handle, lantern);
      const room = await load(campaign, dm, page);
      moveMention(room.secrets.get(gone)!.ydoc, room.body.ydoc, handle);
      const own = await store(room, [gone], [dm]);
      assert.ok("stored" in own.outcome, JSON.stringify(own.outcome));
      assert.deepEqual(await rowOf(page, handle), row(gone, lantern, true), "the secret's own store detached it, and it stays the secret's");
      // 500 other detached rows of the body, each newer than this one, which was detached 29 days ago.
      await owner.query(
        `insert into page_links (source_page_id, id, campaign_id, source_part, sentence, sentence_at, sentence_len, detached_at)
         select $1, gen_random_uuid(), $2, 'body', '', 0, 0, now() - interval '1 day' - n * interval '1 second' from generate_series(1, 500) as n`,
        [page, campaign],
      );
      await owner.query("update page_links set detached_at = now() - interval '29 days' where source_page_id = $1 and id = $2", [page, handle]);
      const first = await deleting(dm, new Map());
      const { outcome } = await storeFirst(first, room);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      const rows = await linkRows(page);
      assert.deepEqual({ ...rows.get(handle), id: undefined }, { id: undefined, ...row(null, lantern, true), fresh: true });
      assert.equal([...rows.values()].filter((r) => r.detached).length, 500, "the oldest other row went");
      take(room, gone, first);
      const stored = await store(room, ["body"], [dm]);
      assert.ok("stored" in stored.outcome, JSON.stringify(stored.outcome));
      assert.deepEqual(await rowOf(page, handle), row(null, lantern, false));
      assert.ok(holds((await storedBody(page)).body, handle));
    });

    test("moves a dead link's row with its null target, and gives a dead one only a secret no store wrote holds its null target in the room's handles, so each stays a dead link with its label", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const [toBody, toUnwritten] = [randomUUID(), randomUUID()];
      const gone = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Ask "), mention(toBody, "Lantern"), mention(toUnwritten, "Lantern"))) });
      for (const handle of [toBody, toUnwritten]) await mentionRow(campaign, page, gone, handle, null);
      const room = await load(campaign, dm, page);
      const fresh = unwritten(room, "Unwritten", 1);
      moveMention(room.secrets.get(gone)!.ydoc, room.body.ydoc, toBody);
      moveMention(room.secrets.get(gone)!.ydoc, room.secrets.get(fresh)!.ydoc, toUnwritten);
      const first = await deleting(dm, new Map([[fresh, { anchor: room.secrets.get(fresh)!.anchor, place: 0 }]]));
      const { outcome } = await storeFirst(first, room);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      assert.deepEqual(await rowOf(page, toBody), row(null, null, true));
      assert.deepEqual(room.handles.get(toUnwritten), { label: "Lantern", secret: fresh, target: null, renewed: true, account: null });
      take(room, gone, first);
      const stored = await store(room, ["body", fresh], [dm]);
      assert.ok("stored" in stored.outcome, JSON.stringify(stored.outcome));
      assert.deepEqual(stored.corrected, []);
      assert.deepEqual(await rowOf(page, toBody), row(null, null, false));
      assert.deepEqual(await rowOf(page, toUnwritten), row(fresh, null, false));
      assert.ok(holds(jsonOf(room.body.ydoc), toBody) && holds(jsonOf(room.secrets.get(fresh)!.ydoc), toUnwritten));
    });

    test("keeps the moved row across an unload and a load before the body's store, so the body's change sent again to the new room keeps its mention, labeled from that row", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const lantern = await insertPage(owner, { campaign, title: "The Old Lantern" });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const handle = randomUUID();
      const gone = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Ask "), mention(handle, "Lantern"))) });
      await mentionRow(campaign, page, gone, handle, lantern);
      const room = await load(campaign, dm, page);
      moveMention(room.secrets.get(gone)!.ydoc, room.body.ydoc, handle);
      const { outcome } = await storeFirst(await deleting(dm, new Map()), room);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      // The room unloads without storing the body, and its tab sends the body's change again to the room the next open loads.
      const again = await load(campaign, dm, page);
      assert.equal(again.handles.size, 0);
      Y.applyUpdate(again.body.ydoc, Y.encodeStateAsUpdate(room.body.ydoc, Y.encodeStateVector(again.body.ydoc)));
      const stored = await store(again, ["body"], [dm]);
      assert.ok("stored" in stored.outcome, JSON.stringify(stored.outcome));
      assert.deepEqual(stored.corrected, [], "the mention stays");
      assert.deepEqual(await rowOf(page, handle), row(null, lantern, false));
      assert.deepEqual((await storedBody(page)).body, doc(paragraph(text("Harbor lights"), mention(handle, "Lantern"))));
    });
  });

  describe("times and places (STORE-OPUS-6, STORE-FABLE-5, STORE-OPUS-12, STORE-OPUS-13, STORE-FABLE-13)", () => {
    // Each change time is the database's clock after the rows were made and before the store runs, so a store that
    // gave its own time would show, and `later()` gives a write between that a change before it must not pass.

    /** The database's clock `seconds` on, as text with microseconds. */
    async function later(seconds: number): Promise<string> {
      const { rows } = await owner.query<{ at: string }>("select (clock_timestamp() + make_interval(secs => $1))::text as at", [seconds]);
      return rows[0]!.at;
    }

    async function placeOf(id: string) {
      const { rows } = await owner.query<{ anchor: Buffer; at: number; place: number; updated: string }>("select anchor, at, place, updated_at::text as updated from page_secrets where id = $1", [id]);
      return rows[0]!;
    }

    async function pageTime(page: string): Promise<string> {
      return (await owner.query<{ at: string }>("select updated_at::text as at from pages where id = $1", [page])).rows[0]!.at;
    }

    const moveTo = (room: Room, id: string, at: number) => {
      room.secrets.get(id)!.anchor = anchorsIn(room.body.ydoc, [{ id, at }]).get(id)!;
    };

    test("a secret's store leaves another secret's unstored move as stored, anchor, index, place and time, and that secret's own store writes the move with its own change's time", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
      const moved = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Moved"))) });
      const typed = await insertSecret(owner, { campaign, page, at: 2, place: 0, body: doc(paragraph(text("Typed"))) });
      const room = await load(campaign, dm, page);
      const fresh = randomUUID();
      room.secrets.set(fresh, { ydoc: buildDocument(doc(paragraph(text("Never stored"))), drawClient()), history: randomUUID(), storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id: fresh, at: 1 }]).get(fresh)!, place: 1 });
      const before = await placeOf(moved);
      const [movedAt, typedAt] = [await now(), await now()];
      moveTo(room, moved, 2);
      firstText(room.secrets.get(typed)!.ydoc).insert(0, "Now ");
      const other = await store(room, [typed], [dm], { times: new Map([[typed, typedAt]]), changes: new Map([[moved, movedAt]]), moves: new Map([[moved, movedAt]]) });
      assert.ok("stored" in other.outcome, JSON.stringify(other.outcome));
      assert.deepEqual(await placeOf(moved), before, "the other secret's store wrote nothing of it");
      assert.deepEqual(other.outcome.places?.get(moved), { anchor: new Uint8Array(before.anchor), at: 1, place: 0 }, "and its places say what it wrote");
      assert.deepEqual([...(other.outcome.places?.keys() ?? [])].sort(), [moved, typed].sort(), "of the stored secrets alone, none for one no store wrote");
      assert.equal((await placeOf(typed)).updated, typedAt);
      const own = await store(room, [moved], [dm], { times: new Map([[moved, movedAt]]), moves: new Map([[moved, movedAt]]) });
      assert.ok("stored" in own.outcome, JSON.stringify(own.outcome));
      const after = await placeOf(moved);
      assert.deepEqual([after.at, after.updated], [2, movedAt]);
    });

    test("the body's store gives a secret its change alone moved the body's last change time, and never the store's own", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const secret = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Secret"))) });
      const room = await load(campaign, dm, page);
      const bodyAt = await now();
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      fragmentOf(room.body.ydoc).insert(0, [block]);
      const { outcome } = await store(room, ["body"], [dm], { times: new Map([["body", bodyAt]]) });
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      const after = await placeOf(secret);
      assert.deepEqual([after.at, after.updated], [2, bodyAt]);
      assert.equal(await pageTime(page), bodyAt);
    });

    test("the body's store gives a secret with a change of its own no store wrote that change's time, the later of it and the body's where the body's change moved the secret too, its content left out of the store", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      // A secret that moved itself to another block, while the body changed elsewhere later.
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("One")), paragraph(text("Two")), paragraph(text("Three"))) });
      const self = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Self"))) });
      const room = await load(campaign, dm, page);
      const [selfAt, bodyAt] = [await now(), await now()];
      moveTo(room, self, 2);
      firstText(room.body.ydoc).insert(0, "Old ");
      const one = await store(room, ["body"], [dm], { times: new Map([["body", bodyAt]]), changes: new Map([[self, selfAt]]) });
      assert.ok("stored" in one.outcome, JSON.stringify(one.outcome));
      const moved = await placeOf(self);
      assert.deepEqual([moved.at, moved.updated], [2, selfAt], "the body's change did not move it");
      // Two secrets with changes of their own, one older and one newer than the block the body's change adds above them.
      const other = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const older = await insertSecret(owner, { campaign, page: other, at: 1, place: 0, body: doc(paragraph(text("Older"))) });
      const newer = await insertSecret(owner, { campaign, page: other, at: 1, place: 1, body: doc(paragraph(text("Newer"))) });
      const room2 = await load(campaign, dm, other);
      const [olderAt, blockAt, newerAt] = [await now(), await now(), await now()];
      firstText(room2.secrets.get(older)!.ydoc).insert(0, "Now ");
      firstText(room2.secrets.get(newer)!.ydoc).insert(0, "Now ");
      const block = new Y.XmlElement("paragraph");
      block.insert(0, [new Y.XmlText("New")]);
      fragmentOf(room2.body.ydoc).insert(0, [block]);
      const two = await store(room2, ["body"], [dm], { times: new Map([["body", blockAt]]), changes: new Map([[older, olderAt], [newer, newerAt]]) });
      assert.ok("stored" in two.outcome, JSON.stringify(two.outcome));
      const [o, n] = [await placeOf(older), await placeOf(newer)];
      assert.deepEqual([o.at, o.updated, n.at, n.updated], [2, blockAt, 2, newerAt]);
      const bodies = await owner.query<{ body: BodyJson }>("select body from page_secrets where page_id = $1 order by place", [other]);
      assert.deepEqual(bodies.rows.map((r) => r.body), [doc(paragraph(text("Older"))), doc(paragraph(text("Newer")))], "their content waits for their own stores");
    });

    test("an order stamp takes the time of the change that swapped the pair, never the newest of the store, and no stamp moves back", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const a = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("A"))) });
      const b = await insertSecret(owner, { campaign, page, at: 1, place: 1, body: doc(paragraph(text("B"))) });
      const [first, second] = a < b ? [a, b] : [b, a];
      const stamp = async () => (await owner.query<{ at: string }>("select changed_at::text as at from secret_order_changes where page_id = $1 and first_id = $2 and second_id = $3", [page, first, second])).rows[0]?.at;
      const room = await load(campaign, dm, page);
      const [swapAt, bodyAt] = [await now(), await now()];
      room.secrets.get(b)!.place = 0;
      room.secrets.get(a)!.place = 1;
      firstText(room.body.ydoc).insert(0, "Old ");
      const one = await store(room, ["body"], [dm], { times: new Map([["body", bodyAt]]), changes: new Map([[b, swapAt]]), moves: new Map([[b, swapAt]]) });
      assert.ok("stored" in one.outcome, JSON.stringify(one.outcome));
      assert.equal(await stamp(), swapAt);
      // A write between gave the pair a newer stamp, and an older swap back leaves it.
      const between = await later(40);
      await owner.query("update secret_order_changes set changed_at = $4 where page_id = $1 and first_id = $2 and second_id = $3", [page, first, second, between]);
      const backAt = await now();
      room.secrets.get(a)!.place = 0;
      room.secrets.get(b)!.place = 1;
      const two = await store(room, ["body", a], [dm], { times: new Map([["body", bodyAt], [a, backAt]]), moves: new Map([[a, backAt]]) });
      assert.ok("stored" in two.outcome, JSON.stringify(two.outcome));
      assert.equal(await stamp(), between);
    });

    test("a deletion's stamps and the page's time never move back past a write between", async () => {
      const [dm, player] = [await insertAccount(owner), await insertAccount(owner)];
      const campaign = await seedCampaign(owner, [
        [dm, "dm"],
        [player, "player"],
      ]);
      const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
      const gone = await insertSecret(owner, { campaign, page, audience: "party", at: 1, place: 0, body: doc(paragraph(text("Gone"))) });
      const room = await load(campaign, dm, page);
      const first: StoreFirst = { edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map() }, scratches: new Map(), places: new Map(), histories: new Map(), took: new Set(), handles: new Map(), action: true };
      const between = await later(10);
      await owner.query("update pages set updated_at = $2 where id = $1", [page, between]);
      await owner.query("insert into secret_stamps (campaign_id, page_id, reader, stamped_at) values ($1, $2, null, $3)", [campaign, page, between]);
      const { outcome } = await storeFirst(first, room);
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      assert.equal(await pageTime(page), between);
      const stamps = await owner.query<{ reader: string | null; at: string }>("select reader::text as reader, stamped_at::text as at from secret_stamps where page_id = $1 order by reader nulls first", [page]);
      assert.deepEqual(stamps.rows, [{ reader: null, at: between }], "the DMs' row, as a party secret touches the page's own time");
    });
  });

  describe("a written secret's place among the stored ones at its index while the body stays as stored (STORE-OPUS-12, STORE-FABLE-13)", () => {
    // Each case runs with the IDs drawn both ways round, since a load breaks a tie of index and place by ID, or not at
    // all, and either may give the room's order by chance.
    const ids = (n: number) => [...Array(n)].map(() => randomUUID()).sort();

    const newSecret = (words: string) => ({ ydoc: buildDocument(doc(paragraph(text(words))), drawClient()), history: randomUUID(), storedSv: new Uint8Array([0]) });

    /** Lays the room's secrets out as `order` lists them, each at its index and numbered there in that order. */
    const layOut = (room: Room, order: ReadonlyArray<readonly [string, number]>) => {
      const next = new Map<number, number>();
      for (const [id, at] of order) {
        const s = room.secrets.get(id)!;
        if (indexIn(room.body.ydoc, s.anchor) !== at) s.anchor = anchorsIn(room.body.ydoc, [{ id, at }]).get(id)!;
        s.place = next.get(at) ?? 0;
        next.set(at, s.place + 1);
      }
    };

    /** The page's secrets in the order a load of it gives, no two sharing an index and a place. */
    async function loadedOrder(campaign: string, account: string, page: string): Promise<string[]> {
      const { rows } = await owner.query<{ id: string; at: number; place: number }>("select id::text as id, at, place from page_secrets where page_id = $1 order by at, place, id", [page]);
      assert.equal(new Set(rows.map((r) => `${r.at} ${r.place}`)).size, rows.length, `no two secrets share an index and a place: ${JSON.stringify(rows)}`);
      const room = await load(campaign, account, page);
      return [...room.secrets]
        .map(([id, s]) => ({ id, at: indexIn(room.body.ydoc, s.anchor) ?? -1, place: s.place }))
        .sort((a, b) => a.at - b.at || a.place - b.place)
        .map((s) => s.id);
    }

    async function stamps(page: string): Promise<Array<{ pair: string; at: string }>> {
      const { rows } = await owner.query<{ first: string; second: string; at: string }>("select first_id::text as first, second_id::text as second, changed_at::text as at from secret_order_changes where page_id = $1 order by first_id, second_id", [page]);
      return rows.map((r) => ({ pair: `${r.first} ${r.second}`, at: r.at }));
    }

    const pair = (x: string, y: string) => (x < y ? `${x} ${y}` : `${y} ${x}`);

    async function rowsOf(page: string) {
      const { rows } = await owner.query<{ id: string; anchor: Buffer; at: number; place: number; updated: string }>("select id::text as id, anchor, at, place, updated_at::text as updated from page_secrets where page_id = $1 order by at, place", [page]);
      return rows;
    }

    test("a secret added before, between or after the stored ones at its index stands where the room has it, by its own store or by its edit's, one or two at once, and a load gives the room's order", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const where of [[0], [1], [2], [1, 2], [0, 2]]) {
        for (const low of [true, false]) {
          for (const first of where.length === 1 && where[0] === 1 ? [false, true] : [false]) {
            const label = `added at ${where.join(" and ")}, ${low ? "lower" : "higher"} IDs, by ${first ? "the edit's" : "its own"} store`;
            const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
            const drawn = ids(2 + where.length);
            const added = low ? drawn.slice(0, where.length) : drawn.slice(2);
            // The stored pair's IDs run with their order, or against it.
            const [a, b] = low ? drawn.slice(where.length) : drawn.slice(0, 2).reverse();
            await insertSecret(owner, { campaign, page, id: a!, at: 1, place: 0, body: doc(paragraph(text("A"))) });
            await insertSecret(owner, { campaign, page, id: b!, at: 1, place: 1, body: doc(paragraph(text("B"))) });
            const room = await load(campaign, dm, page);
            const order = [a!, b!];
            for (const [i, at] of where.entries()) order.splice(at, 0, added[i]!);
            for (const id of added) room.secrets.set(id, { ...newSecret("New"), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 });
            layOut(room, order.map((id) => [id, 1] as const));
            let outcome: StoreOutcome;
            if (first) {
              const id = added[0]!;
              const made = room.secrets.get(id)!;
              room.secrets.delete(id);
              const edit: StoreFirst = {
                edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[id, { urgent: false }]]) },
                scratches: new Map([[id, made.ydoc]]),
                places: new Map(order.map((x) => [x, x === id ? made : room.secrets.get(x)!])),
                histories: new Map([[id, made.history]]),
                took: new Set(),
                handles: new Map(),
                action: false,
              };
              outcome = (await storeFirst(edit, room)).outcome;
            } else outcome = (await store(room, added, [dm])).outcome;
            assert.ok("stored" in outcome, `${label}: ${JSON.stringify(outcome)}`);
            assert.deepEqual(await loadedOrder(campaign, dm, page), order, label);
          }
        }
      }
    });

    test("a secret moved before or after another at its index, by its own store, stands where the room has it, the swap stamped with the move's own time in that store, and the body's next store stamps it no more", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const moved of ["before", "after"] as const) {
        for (const low of [true, false]) {
          const label = `moved ${moved}, ${low ? "lower" : "higher"} ID moving`;
          const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
          const [x, y] = ids(2);
          // B moves before A, or A after B: the mover's ID is the lower or the higher of the two.
          const [a, b] = (moved === "before") === low ? [y!, x!] : [x!, y!];
          await insertSecret(owner, { campaign, page, id: a, at: 1, place: 0, body: doc(paragraph(text("A"))) });
          await insertSecret(owner, { campaign, page, id: b, at: 1, place: 1, body: doc(paragraph(text("B"))) });
          const mover = moved === "before" ? b : a;
          const still = mover === a ? b : a;
          const room = await load(campaign, dm, page);
          const movedAt = await now();
          layOut(room, [
            [b, 1],
            [a, 1],
          ]);
          // The other secret's own change, newer and no store's yet, is no change of the pair's order.
          const typedAt = await now();
          firstText(room.secrets.get(still)!.ydoc).insert(0, "Now ");
          const own = await store(room, [mover], [dm], { times: new Map([[mover, movedAt]]), changes: new Map([[still, typedAt]]), moves: new Map([[mover, movedAt]]) });
          assert.ok("stored" in own.outcome, `${label}: ${JSON.stringify(own.outcome)}`);
          assert.deepEqual(await stamps(page), [{ pair: pair(a, b), at: movedAt }], `${label}: the move's own store stamps the swap with the move's time`);
          firstText(room.body.ydoc).insert(0, "Old ");
          const next = await store(room, ["body"], [dm], { changes: new Map([[still, typedAt]]) });
          assert.ok("stored" in next.outcome, `${label}: ${JSON.stringify(next.outcome)}`);
          assert.deepEqual(await stamps(page), [{ pair: pair(a, b), at: movedAt }], `${label}: the body's next store stamps it no more`);
          assert.deepEqual(await loadedOrder(campaign, dm, page), [b, a], label);
        }
      }
    });

    test("a secret moved in from another index, by its own store, stands where the room has it among the stored ones there, and a load gives the room's order", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const low of [true, false]) {
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
        const drawn = ids(3);
        const [c, a, b] = low ? drawn : [drawn[2]!, drawn[0]!, drawn[1]!];
        await insertSecret(owner, { campaign, page, id: a!, at: 1, place: 0, body: doc(paragraph(text("A"))) });
        await insertSecret(owner, { campaign, page, id: b!, at: 1, place: 1, body: doc(paragraph(text("B"))) });
        await insertSecret(owner, { campaign, page, id: c!, at: 2, place: 0, body: doc(paragraph(text("C"))) });
        const room = await load(campaign, dm, page);
        layOut(room, [
          [a!, 1],
          [c!, 1],
          [b!, 1],
        ]);
        const { outcome } = await store(room, [c!], [dm], { moves: new Map([[c!, await now()]]) });
        assert.ok("stored" in outcome, JSON.stringify(outcome));
        assert.deepEqual(await stamps(page), [], "no pair was at one index before");
        assert.deepEqual(await loadedOrder(campaign, dm, page), [a, c, b], `${low ? "lower" : "higher"} ID moving`);
      }
    });

    test("two secrets the store does not name keep their order, index and anchor and take no time and no stamp, an unstored move of one waiting for its own store, which then gives the room's order", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const low of [true, false]) {
        const label = `${low ? "lower" : "higher"} IDs added`;
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const drawn = ids(3);
        const [n, a, b] = low ? drawn : [drawn[2]!, drawn[0]!, drawn[1]!];
        await insertSecret(owner, { campaign, page, id: a!, at: 1, place: 0, body: doc(paragraph(text("A"))) });
        await insertSecret(owner, { campaign, page, id: b!, at: 1, place: 1, body: doc(paragraph(text("B"))) });
        const room = await load(campaign, dm, page);
        const before = await rowsOf(page);
        // B moves before A, and no store writes that yet, then N is added last.
        const movedAt = await now();
        room.secrets.set(n!, { ...newSecret("N"), anchor: anchorsIn(room.body.ydoc, [{ id: n!, at: 1 }]).get(n!)!, place: 0 });
        layOut(room, [
          [b!, 1],
          [a!, 1],
          [n!, 1],
        ]);
        const added = await store(room, [n!], [dm], { changes: new Map([[b!, movedAt]]), moves: new Map([[b!, movedAt]]) });
        assert.ok("stored" in added.outcome, `${label}: ${JSON.stringify(added.outcome)}`);
        const rows = await rowsOf(page);
        assert.deepEqual(
          rows.map((r) => r.id),
          [a, n, b],
          `${label}: N stands right after A, the nearest before it in the room's order that stands at its index`,
        );
        for (const id of [a!, b!]) {
          const [was, is] = [before.find((r) => r.id === id)!, rows.find((r) => r.id === id)!];
          assert.deepEqual([is.anchor, is.at, is.updated], [was.anchor, was.at, was.updated], `${label}: an unnamed secret keeps its anchor, index and time`);
        }
        assert.deepEqual(await stamps(page), [], `${label}: no pair is stamped`);
        const own = await store(room, [b!], [dm], { times: new Map([[b!, movedAt]]), moves: new Map([[b!, movedAt]]) });
        assert.ok("stored" in own.outcome, `${label}: ${JSON.stringify(own.outcome)}`);
        assert.deepEqual(
          await stamps(page),
          [
            { pair: pair(a!, b!), at: movedAt },
            { pair: pair(b!, n!), at: movedAt },
          ].sort((x, y) => (x.pair < y.pair ? -1 : 1)),
          `${label}: B's store stamps the pairs its move swapped with its time`,
        );
        assert.deepEqual(await loadedOrder(campaign, dm, page), [b, a, n], label);
      }
    });

    test("a secret placed past one whose own move waits stands where the room has it among the secrets with no move, and once that move stored too, the whole index does (STORE-FABLE-15)", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const low of [true, false]) {
        const label = `${low ? "lower" : "higher"} IDs moving`;
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const drawn = ids(3);
        const [b, c, a] = low ? drawn : [drawn[1]!, drawn[2]!, drawn[0]!];
        for (const [id, place] of [[a!, 0], [b!, 1], [c!, 2]] as const) await insertSecret(owner, { campaign, page, id, at: 1, place, body: doc(paragraph(text("S"))) });
        const room = await load(campaign, dm, page);
        // C moves before A, then B moves first, and C is typed in last. No store has written any of it.
        const [cAt, bAt, typedAt] = [await now(), await now(), await now()];
        layOut(room, [
          [b!, 1],
          [c!, 1],
          [a!, 1],
        ]);
        firstText(room.secrets.get(c!)!.ydoc).insert(0, "Now ");
        const one = await store(room, [c!], [dm], { times: new Map([[c!, typedAt]]), moves: new Map([[c!, cAt], [b!, bAt]]) });
        assert.ok("stored" in one.outcome, `${label}: ${JSON.stringify(one.outcome)}`);
        assert.deepEqual(
          (await rowsOf(page)).map((r) => r.id),
          [c, a, b],
          `${label}: C stands before A while B's move waits, B where its last store left it`,
        );
        assert.deepEqual(
          await stamps(page),
          [
            { pair: pair(a!, c!), at: cAt },
            { pair: pair(b!, c!), at: cAt },
          ].sort((x, y) => (x.pair < y.pair ? -1 : 1)),
          `${label}: C's swaps take C's move's time, never that of B's move, which no store has written`,
        );
        const two = await store(room, [b!], [dm], { times: new Map([[b!, bAt]]), moves: new Map([[b!, bAt]]) });
        assert.ok("stored" in two.outcome, `${label}: ${JSON.stringify(two.outcome)}`);
        assert.deepEqual(await loadedOrder(campaign, dm, page), [b, c, a], label);
        assert.deepEqual(
          await stamps(page),
          [
            { pair: pair(a!, b!), at: bAt },
            { pair: pair(a!, c!), at: cAt },
            { pair: pair(b!, c!), at: bAt },
          ].sort((x, y) => (x.pair < y.pair ? -1 : 1)),
          `${label}: each swap stamped with the move that made it, never C's typing`,
        );
        assert.equal((await rowsOf(page)).find((r) => r.id === c)!.updated, typedAt, `${label}: C's time is its own last change`);
      }
    });

    test("a typed secret's store keeps its stored place against a secret moved past it, whose own store, before or after, places the move and stamps it with the move's time, never the typing's (STORE-OPUS-17)", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const typedFirst of [true, false]) {
        for (const low of [true, false]) {
          const label = `${typedFirst ? "typed" : "moved"} secret's store first, ${low ? "lower" : "higher"} ID moving`;
          const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
          const [x, z] = ids(2);
          const [y, w] = low ? [x!, z!] : [z!, x!];
          await insertSecret(owner, { campaign, page, id: y, at: 1, place: 0, body: doc(paragraph(text("Y"))) });
          await insertSecret(owner, { campaign, page, id: w, at: 1, place: 1, body: doc(paragraph(text("W"))) });
          const room = await load(campaign, dm, page);
          // W is typed in, then Y moves past it.
          const typedAt = await now();
          firstText(room.secrets.get(w)!.ydoc).insert(0, "Now ");
          const movedAt = await now();
          layOut(room, [
            [w, 1],
            [y, 1],
          ]);
          const typed = () => store(room, [w], [dm], { times: new Map([[w, typedAt]]), changes: new Map([[y, movedAt]]), moves: new Map(typedFirst ? [[y, movedAt]] : []) });
          const moved = () => store(room, [y], [dm], { times: new Map([[y, movedAt]]), changes: new Map(typedFirst ? [] : [[w, typedAt]]), moves: new Map([[y, movedAt]]) });
          for (const run of typedFirst ? [typed, moved] : [moved, typed]) {
            const { outcome } = await run();
            assert.ok("stored" in outcome, `${label}: ${JSON.stringify(outcome)}`);
            if (run === typed && typedFirst) assert.deepEqual(await stamps(page), [], `${label}: the typing swaps nothing`);
          }
          assert.deepEqual(await stamps(page), [{ pair: pair(w, y), at: movedAt }], label);
          assert.deepEqual(await loadedOrder(campaign, dm, page), [w, y], label);
          assert.equal((await rowsOf(page)).find((r) => r.id === w)!.updated, typedAt, `${label}: the typing's time stays the typed secret's own`);
        }
      }
    });

    test("three moves at one index, each by its own store, end in the room's order whatever order the stores ran in", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const orders = [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
      ];
      for (const order of orders) {
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const [a, b, c] = ids(3);
        for (const [id, place] of [[a!, 0], [b!, 1], [c!, 2]] as const) await insertSecret(owner, { campaign, page, id, at: 1, place, body: doc(paragraph(text("S"))) });
        const room = await load(campaign, dm, page);
        // A moves last, then C first, then B between them: the room's order C, B, A.
        const moves = new Map<string, string>();
        for (const [id, after] of [
          [a!, [b!, c!, a!]],
          [c!, [c!, b!, a!]],
          [b!, [c!, b!, a!]],
        ] as const) {
          moves.set(id, await now());
          layOut(room, after.map((x) => [x, 1] as const));
        }
        for (const id of order.map((i) => [a!, b!, c!][i]!)) {
          const { outcome } = await store(room, [id], [dm], { times: new Map([[id, moves.get(id)!]]), moves: new Map(moves) });
          assert.ok("stored" in outcome, JSON.stringify(outcome));
          moves.delete(id);
        }
        assert.deepEqual(await loadedOrder(campaign, dm, page), [c, b, a], `stores in the order ${order.join(", ")}`);
      }
    });

    test("an edit stored first that adds a secret and moves another at the same index, the body left, writes the move as a move, which an unload and a load keep (STORE-OPUS-14)", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const low of [true, false]) {
        const w = roomsOver((ask, real) => real(ask), { retryMs: 60_000 });
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const drawn = ids(2);
        const [a, b] = low ? drawn : [drawn[1]!, drawn[0]!];
        await insertSecret(owner, { campaign, page, id: a!, at: 1, place: 0, body: doc(paragraph(text("A"))) });
        await insertSecret(owner, { campaign, page, id: b!, at: 1, place: 1, body: doc(paragraph(text("B"))) });
        const room = await opened(w.rooms, campaign, dm, page);
        const id = randomUUID();
        // B moves before A, and the new secret goes last.
        const first: StoreFirst = {
          edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[id, { urgent: false }], [b!, { urgent: false, moved: true }]]) },
          scratches: new Map([[id, buildDocument(doc(paragraph(text("New"))), drawClient())]]),
          places: new Map([
            [b!, { anchor: room.secrets.get(b!)!.anchor, place: 0 }],
            [a!, { anchor: room.secrets.get(a!)!.anchor, place: 1 }],
            [id, { anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 2 }],
          ]),
          histories: new Map([[id, randomUUID()]]),
          took: new Set(),
          handles: new Map(),
          action: false,
        };
        const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, taking(room, first)));
        assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
        assert.deepEqual(await stamps(page), [{ pair: pair(a!, b!), at: first.edit.at }]);
        await w.rooms.stop();
        assert.deepEqual(await loadedOrder(campaign, dm, page), [b, a, id], `${low ? "lower" : "higher"} ID moving`);
      }
    });
  });

  describe("the secrets an edit stored first moves (STORE-OPUS-14, STORE-FABLE-14)", () => {
    async function rowOf(id: string) {
      const { rows } = await owner.query<{ at: number; place: number; body: BodyJson; updated: string }>("select at, place, body, updated_at::text as updated from page_secrets where id = $1", [id]);
      return rows[0];
    }

    /** An edit that moves `moved` to the body's block at `to` and adds a secret at `add`, or deletes `gone`, the body left. */
    async function moving(room: Room, account: string, moved: string, to: number, also: { add: number } | { gone: string }): Promise<StoreFirst> {
      const places = new Map([...room.secrets].map(([id, s]) => [id, { anchor: s.anchor, place: s.place }]));
      places.set(moved, { anchor: anchorsIn(room.body.ydoc, [{ id: moved, at: to }]).get(moved)!, place: 0 });
      const at = await now();
      if ("gone" in also) {
        places.delete(also.gone);
        return { edit: { account, tab: "t1", n: 2, at, docs: new Map([[moved, { urgent: false, moved: true }]]) }, scratches: new Map(), places, histories: new Map(), took: new Set(), handles: new Map(), action: true };
      }
      const id = randomUUID();
      places.set(id, { anchor: anchorsIn(room.body.ydoc, [{ id, at: also.add }]).get(id)!, place: 0 });
      return {
        edit: { account, tab: "t1", n: 2, at, docs: new Map([[id, { urgent: false }], [moved, { urgent: false, moved: true }]]) },
        scratches: new Map([[id, buildDocument(doc(paragraph(text("New"))), drawClient())]]),
        places,
        histories: new Map([[id, randomUUID()]]),
        took: new Set(),
        handles: new Map(),
        action: false,
      };
    }

    test("an add or a Delete secret that moves another secret writes the move with the edit's time, which an unload and a load keep", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      for (const kind of ["add", "delete"] as const) {
        const w = roomsOver((ask, real) => real(ask), { retryMs: 60_000 });
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
        const moved = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Moved"))) });
        const gone = await insertSecret(owner, { campaign, page, at: 1, place: 1, body: doc(paragraph(text("Gone"))) });
        const room = await opened(w.rooms, campaign, dm, page);
        const first = await moving(room, dm, moved, 2, kind === "add" ? { add: 1 } : { gone });
        const ran = await w.executors.run(campaign, dm, 0, () => w.rooms.storeFirst(room, first, taking(room, first)));
        assert.ok("value" in ran && "stored" in ran.value, `${kind}: ${JSON.stringify(ran)}`);
        const row = (await rowOf(moved))!;
        assert.deepEqual([row.at, row.updated], [2, first.edit.at], `${kind}: the edit's store wrote the move with the edit's time`);
        assert.equal(w.rooms.unstoredOf(room).size, 0, `${kind}: nothing waits`);
        await w.rooms.stop();
        const loaded = await load(campaign, dm, page);
        assert.equal(indexIn(loaded.body.ydoc, loaded.secrets.get(moved)!.anchor), 2, `${kind}: a load gives the move`);
        assert.equal(loaded.secrets.has(gone), kind === "add", kind);
      }
    });

    test("a moved secret's older change no store took goes in the edit's store with the move, at the edit's time, and nothing of it waits", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const w = roomsOver((ask, real) => real(ask), { retryMs: 60_000 });
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
      const moved = await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Moved"))) });
      const room = await opened(w.rooms, campaign, dm, page);
      const typedAt = await now();
      const first = await moving(room, dm, moved, 2, { add: 1 });
      const ran = await w.executors.run(campaign, dm, 0, async () => {
        firstText(room.secrets.get(moved)!.ydoc).insert(0, "Typed ");
        assert.ok(w.rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: typedAt, docs: new Map([[moved, { urgent: false }]]) }));
        return w.rooms.storeFirst(room, first, taking(room, first));
      });
      assert.ok("value" in ran && "stored" in ran.value, JSON.stringify(ran));
      const row = (await rowOf(moved))!;
      assert.deepEqual([row.at, row.body, row.updated], [2, doc(paragraph(text("Typed Moved"))), first.edit.at]);
      assert.equal(w.rooms.unstoredOf(room).size, 0, "its own timer ends");
      await w.rooms.stop();
    });
  });

  describe("a deletion at a full page or disk (STORE-FABLE-4, STORE-OPUS-11)", () => {
    const fill = 256 * 1024 * 1024;
    const deleting = async (account: string): Promise<StoreFirst> => ({
      edit: { account, tab: "t1", n: 1, at: await now(), docs: new Map() },
      scratches: new Map(),
      places: new Map(),
      histories: new Map(),
      took: new Set(),
      handles: new Map(),
      action: true,
    });
    const counted = async (page: string) => (await owner.query<{ text_bytes: number; counted: number }>("select text_bytes, hoard_page_bytes(id) as counted from pages where id = $1", [page])).rows[0]!;

    /** A secret an edit added that no store wrote, as the room holds one after a refusal for room. */
    function unwritten(room: Room): string {
      const id = randomUUID();
      room.secrets.set(id, { ydoc: buildDocument(doc(paragraph(text("Never stored"))), drawClient()), history: randomUUID(), storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 });
      return id;
    }

    test("deletes a secret no store wrote at a full budget and at a full disk, its ID's row counted in the page's bytes all the same", async () => {
      for (const full of ["budget", "disk"] as const) {
        const dm = await insertAccount(owner);
        const campaign = await seedCampaign(owner, [[dm, "dm"]]);
        const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
        const room = await load(campaign, dm, page);
        const id = unwritten(room);
        const before = await counted(page);
        if (full === "budget") await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
        const { outcome } = await storeFirst(await deleting(dm), room, full === "disk" ? { disk: fullDisk } : {});
        assert.ok("stored" in outcome, `${full}: ${JSON.stringify(outcome)}`);
        const rows = await owner.query<{ id: string }>("select id::text as id from page_deleted_secrets where page_id = $1", [page]);
        assert.deepEqual(rows.rows, [{ id }]);
        const after = await counted(page);
        assert.deepEqual([after.text_bytes, after.counted], [before.text_bytes + 64, before.text_bytes + 64], full);
      }
    });

    test("deletes at a full disk a small secret shared by name with six Players, whose stamps the page counts", async () => {
      const dm = await insertAccount(owner);
      const players: string[] = [];
      for (let i = 0; i < 6; i++) players.push(await insertAccount(owner));
      const campaign = await seedCampaign(owner, [[dm, "dm"], ...players.map((p) => [p, "player"] as [string, "player"])]);
      const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph(text("Harbor lights"))) });
      const gone = await insertSecret(owner, { campaign, page, audience: "chosen", readers: players, at: 1, place: 0, body: doc(paragraph(text("S"))) });
      const room = await load(campaign, dm, page);
      const { outcome } = await storeFirst(await deleting(dm), room, { disk: fullDisk });
      assert.ok("stored" in outcome, JSON.stringify(outcome));
      assert.equal(await placeExists(gone), false);
      const stamps = await owner.query<{ n: number }>("select count(*)::int as n from secret_stamps where page_id = $1", [page]);
      assert.equal(stamps.rows[0]!.n, 7, "the DMs' row and each Player's");
      const after = await counted(page);
      assert.equal(after.text_bytes, after.counted);
    });

    test("leaves out only ID rows the deletion newly inserts, so a growth of its own still meets the budget where the page already keeps the ID", async () => {
      const dm = await insertAccount(owner);
      const campaign = await seedCampaign(owner, [[dm, "dm"]]);
      const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
      const room = await load(campaign, dm, page);
      const id = unwritten(room);
      await owner.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 0)", [campaign, page, id]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
      // A growth well under the 64 bytes an ID's row counts, so an allowance for the ID would let it through.
      const body = new Y.Doc();
      Y.applyUpdate(body, Y.encodeStateAsUpdate(room.body.ydoc));
      firstText(body).insert(0, "x");
      const first: StoreFirst = { ...(await deleting(dm)), edit: { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: true }]]) }, scratches: new Map([["body", body]]) };
      const before = await counted(page);
      await owner.query("update page_bytes set bytes = bytes + $2 where campaign_id = $1 and owner_id is null", [campaign, fill]);
      assert.deepEqual((await storeFirst(first, room)).outcome, { refused: "page_space" });
      assert.deepEqual(await counted(page), before);
    });

    async function placeExists(id: string): Promise<boolean> {
      return (await owner.query("select 1 from page_secrets where id = $1", [id])).rowCount === 1;
    }
  });
});

describe("the store of a document past its own bound (D-261222-149, D-261225-53)", () => {
  const silent: RoomLog = { warn: () => undefined, error: () => undefined };

  /** Structs written into `ydoc` by two other clients taking turns, as edits leave it, until it holds more than `to`. */
  function grow(ydoc: Y.Doc, to: number): void {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc));
    const words = (fragmentOf(other).get(0) as Y.XmlElement).get(0) as Y.XmlText;
    for (let i = 0; structsOf(ydoc) <= to; i++) {
      other.clientID = 100 + (i % 2);
      words.insert(i % 3, "a");
      words.delete(i % 3, 1);
      Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)));
    }
    other.destroy();
  }

  function roomsOf(told: unknown[], pages: PageDeps = pageDeps(freeDisk), retryMs = 5_000): Rooms {
    return new Rooms({
      load: loadRoom(pool, silent),
      executors: new Executors(),
      log: silent,
      store: roomStore({ pool, pages, editors: () => [], members: () => [] }),
      told: {
        stored: (_room, _rev, docs) => told.push(["stored", [...docs.keys()]]),
        unstored: (_room, d, why) => told.push(["unstored", d, why]),
        lost: () => 0,
        changed: async () => undefined,
        compacted: (_room, was) => told.push(["compacted", [...was.keys()]]),
      },
      quietMs: 1,
      firstMs: 1,
      retryMs,
    });
  }

  async function rowOf(page: string) {
    const { rows } = await owner.query<{ body: BodyJson; state: Buffer; history: string; structs: number; built: number }>(
      "select body, body_ydoc as state, ydoc_id::text as history, ydoc_structs as structs, ydoc_build_structs as built from pages where id = $1",
      [page],
    );
    return rows[0]!;
  }

  async function secretOf(id: string) {
    const { rows } = await owner.query<{ body: BodyJson; state: Buffer; history: string; structs: number; built: number; anchor: Buffer; at: number }>(
      "select body, ydoc as state, ydoc_id::text as history, ydoc_structs as structs, ydoc_build_structs as built, anchor, at from page_secrets where id = $1",
      [id],
    );
    return rows[0]!;
  }

  const docFrom = (state: Uint8Array) => {
    const ydoc = new Y.Doc();
    Y.applyUpdate(ydoc, state);
    return ydoc;
  };

  test("writes the body built again from its own JSON under a new history and its build count, each secret's anchor built into it at its index, and a load takes it as stored", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Line 0 of the harbor log")), paragraph(text("Line 1 of the harbor log"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const told: unknown[] = [];
    const rooms = roomsOf(told);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    const before = await rowOf(page);
    const build = rooms.counted(room, "body")!.build;
    grow(room.body.ydoc, 2 * build + 128);
    // A line more, so the build's count differs from the first build's.
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("Line 2 of the harbor log")]);
    fragmentOf(room.body.ydoc).insert(2, [line]);
    const json = jsonOf(room.body.ydoc);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: false }]]) });
    await until("the store", () => told.some((x) => (x as unknown[])[0] === "stored"), 10_000);
    assert.deepEqual(told, [["compacted", ["body"]], ["stored", ["body"]]]);
    const row = await rowOf(page);
    assert.notEqual(row.history, before.history, "a new history");
    assert.equal(row.history, room.body.history);
    assert.deepEqual(row.body, json, "the text the room held");
    assert.ok(row.built > before.built, `a build of the longer text: ${row.built} against ${before.built}`);
    assert.equal(row.structs, structCount(row.state));
    assert.equal(row.structs, row.built, "a history as small as a first build, its count the build's own");
    const stored = docFrom(row.state);
    assert.deepEqual(jsonOf(stored), row.body);
    const s = await secretOf(secret);
    assert.equal(s.at, 1);
    assert.equal(indexIn(stored, new Uint8Array(s.anchor)), 1, "the secret's anchor stands at its index in the body built again");
    assert.deepEqual(new Uint8Array(s.anchor), room.secrets.get(secret)!.anchor);
    assert.deepEqual(rooms.counted(room, "body"), { build: row.built, json: Buffer.byteLength(JSON.stringify(row.body)), bytes: row.state.length }, "the count exact from the store");
    assert.equal(rooms.stored(campaign, page)!.histories.get("body"), row.history, "a recheck compares with the new history");
    const again = await loadRoom(pool, silent)(campaign, dm, page);
    assert.ok("room" in again);
    assert.deepEqual([...again.changed], [], "a load builds nothing");
    assert.equal(again.room.body.history, row.history);
    again.room.body.ydoc.destroy();
    for (const x of again.room.secrets.values()) x.ydoc.destroy();
    stored.destroy();
    await rooms.stop();
  });

  test("stores a document refused for room that grew past its bound at the room's retry, built again first, which takes the page back under its budget (section 5.8)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Line 0 of the harbor log")), paragraph(text("Line 1 of the harbor log"))) });
    const told: unknown[] = [];
    const deps = pageDeps(freeDisk);
    const rooms = roomsOf(told, deps, 300);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    // The load stored its build. The DMs' budget is held at what the campaign's pages count now, so any growth is refused.
    const { rows } = await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [campaign]);
    deps.config.PAGE_BYTES_DMS = Number(rows[0]!.bytes);
    const before = await rowOf(page);
    const build = rooms.counted(room, "body")!.build;
    grow(room.body.ydoc, build + 64);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([["body", { urgent: false }]]) });
    await until("the refusal", () => told.length > 0, 10_000);
    assert.deepEqual(told, [["unstored", "body", "page_space"]], "a history under its bound, grown past the budget");
    // While the store waits for the retry, the edits take it past its bound.
    grow(room.body.ydoc, 2 * build + 128);
    rooms.accepted(room, { account: dm, tab: "t1", n: 2, at: await now(), docs: new Map([["body", { urgent: false }]]) });
    await until("the retry's store", () => told.length === 3, 10_000);
    assert.deepEqual(told, [["unstored", "body", "page_space"], ["compacted", ["body"]], ["stored", ["body"]]]);
    const row = await rowOf(page);
    assert.notEqual(row.history, before.history);
    assert.ok(row.state.length <= before.state.length + 8, `a state as small as the first build: ${row.state.length} against ${before.state.length}`);
    await rooms.stop();
  });

  test("corrects the document built again and not the room's, and hands none of its corrections to `corrected`, since the reset brings them (section 5.7)", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    const handle = randomUUID();
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Ask "), mention(handle, "Mira"))) });
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label)
       values ($1, $2, $3, 'body', $4, '', 0, 0, 'Mira')`,
      [page, handle, campaign, mira],
    );
    const room = await load(campaign, dm, page);
    const build = structsOf(room.body.ydoc);
    grow(room.body.ydoc, 2 * build + 128);
    await owner.query("update page_links set label = 'Mira Vell' where id = $1", [handle]);
    const read = compaction(room.body.ydoc, { build, json: 100, bytes: 0 }, drawClient);
    assert.ok(read !== null && "compacted" in read);
    const built = read.compacted;
    const { outcome, corrected } = await store(room, ["body"], [dm], { compacted: { docs: new Map([["body", built]]), anchors: new Map() } });
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    assert.deepEqual(corrected, [], "nothing relayed against a history no holder has yet");
    assert.deepEqual(jsonOf(built.ydoc), doc(paragraph(text("Ask "), mention(handle, "Mira Vell"))), "the build holds the label");
    assert.deepEqual(jsonOf(room.body.ydoc), doc(paragraph(text("Ask "), mention(handle, "Mira"))), "the room's own document is as it was");
    const row = await rowOf(page);
    assert.equal(row.history, built.history);
    assert.deepEqual(row.body, jsonOf(built.ydoc));
    assert.deepEqual(outcome.svs.get("body"), Y.encodeStateVector(built.ydoc));
  });

  test("gives a secret the body's store moves by its own move the move's time, where the body goes built again", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Line 0 of the log")), paragraph(text("Line 1 of the log")), paragraph(text("Line 2 of the log"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const room = await load(campaign, dm, page);
    // The secret's own move, after the second line, then the body's edits, later, past its bound.
    room.secrets.get(secret)!.anchor = anchorsIn(room.body.ydoc, [{ id: secret, at: 2 }]).get(secret)!;
    const movedAt = await now();
    const build = structsOf(room.body.ydoc);
    grow(room.body.ydoc, 2 * build + 128);
    const bodyAt = await now();
    const read = compaction(room.body.ydoc, { build, json: 100, bytes: 0 }, drawClient);
    assert.ok(read !== null && "compacted" in read);
    const built = read.compacted;
    const anchors = compactedAnchors(room.body.ydoc, built.ydoc, new Map([[secret, room.secrets.get(secret)!.anchor]]));
    const { outcome } = await store(room, ["body"], [dm], { times: new Map([["body", bodyAt]]), changes: new Map([[secret, movedAt]]), moves: new Map([[secret, movedAt]]), compacted: { docs: new Map([["body", built]]), anchors } });
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    const { rows } = await owner.query<{ at: number; own: boolean }>("select at, updated_at = $2::timestamptz as own from page_secrets where id = $1", [secret, movedAt]);
    assert.deepEqual(rows[0], { at: 2, own: true }, "its own move's time, never the body's, whose change did not move it");
  });

  test("gives a secret stored for the first time, built again and corrected in the same store, one build count in the room and the row: its stored state's", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const told: unknown[] = [];
    const rooms = roomsOf(told);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    // A secret an edit added, which no store has written, holding a mention whose label the room keeps otherwise.
    const [id, handle] = [randomUUID(), randomUUID()];
    const ydoc = buildDocument(doc(paragraph(text("Ask "), mention(handle, "Mira"))), drawClient());
    room.secrets.set(id, { ydoc, history: randomUUID(), storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 });
    room.handles.set(handle, { label: "Mira Vell", secret: id, target: mira, renewed: false, account: dm });
    const build = rooms.counted(room, id)!.build;
    grow(ydoc, 2 * build + 128);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[id, { urgent: false }]]) });
    await until("the store", () => told.some((x) => (x as unknown[])[0] === "stored"), 10_000);
    assert.deepEqual(told, [["compacted", [id]], ["stored", [id]]]);
    const s = await secretOf(id);
    assert.equal(s.history, room.secrets.get(id)!.history);
    assert.deepEqual(s.body, doc(paragraph(text("Ask "), mention(handle, "Mira Vell"))), "corrected in the build");
    assert.equal(s.built, s.structs, "the row's history begins with its stored state");
    assert.equal(rooms.counted(room, id)!.build, s.built, "the room's count names the same build count");
    await rooms.stop();
  });

  test("gives a secret stored for the first time and corrected, with nothing built, one build count in the room and the row: its stored state's", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const told: unknown[] = [];
    const rooms = roomsOf(told);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    // A secret an edit added, which no store has written, holding a mention whose label the room keeps otherwise.
    const [id, handle] = [randomUUID(), randomUUID()];
    const ydoc = buildDocument(doc(paragraph(text("Ask "), mention(handle, "Mira"))), drawClient());
    room.secrets.set(id, { ydoc, history: randomUUID(), storedSv: new Uint8Array([0]), anchor: anchorsIn(room.body.ydoc, [{ id, at: 1 }]).get(id)!, place: 0 });
    room.handles.set(handle, { label: "Mira Vell", secret: id, target: mira, renewed: false, account: dm });
    // The room's count begins before the store, as a count read at the secret's first look does.
    assert.ok(rooms.counted(room, id) !== null);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[id, { urgent: false }]]) });
    await until("the store", () => told.some((x) => (x as unknown[])[0] === "stored"), 10_000);
    assert.deepEqual(told, [["stored", [id]]]);
    const s = await secretOf(id);
    assert.equal(s.history, room.secrets.get(id)!.history);
    assert.deepEqual(s.body, doc(paragraph(text("Ask "), mention(handle, "Mira Vell"))), "corrected");
    assert.equal(s.built, s.structs, "the row's history begins with its stored state");
    assert.equal(rooms.counted(room, id)!.build, s.built, "the room's count names the same build count");
    await rooms.stop();
  });

  test("gives a stored secret built again the struct count of its stored state as its build count, in the room and the row", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const told: unknown[] = [];
    const rooms = roomsOf(told);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    const before = await secretOf(secret);
    const ydoc = room.secrets.get(secret)!.ydoc;
    const build = rooms.counted(room, secret)!.build;
    grow(ydoc, 2 * build + 128);
    // A line more, so the build's count differs from the first build's.
    const line = new Y.XmlElement("paragraph");
    line.insert(0, [new Y.XmlText("And the tide with it")]);
    fragmentOf(ydoc).insert(1, [line]);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[secret, { urgent: false }]]) });
    await until("the store", () => told.some((x) => (x as unknown[])[0] === "stored"), 10_000);
    const s = await secretOf(secret);
    assert.notEqual(s.history, before.history);
    assert.ok(s.built > before.built, `a build of the longer text: ${s.built} against ${before.built}`);
    assert.equal(s.built, s.structs);
    assert.equal(rooms.counted(room, secret)!.build, s.built);
    await rooms.stop();
  });

  test("writes a secret built again under its new history and build count, its anchor and the body as they were", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights"))) });
    const secret = await insertSecret(owner, { campaign, page, at: 1, body: doc(paragraph(text("The ferry runs late"))) });
    const told: unknown[] = [];
    const rooms = roomsOf(told);
    const loaded = await rooms.open(campaign, dm, page);
    assert.ok("room" in loaded);
    const room = loaded.room;
    const [body, before] = [await rowOf(page), await secretOf(secret)];
    const build = rooms.counted(room, secret)!.build;
    grow(room.secrets.get(secret)!.ydoc, 2 * build + 128);
    rooms.accepted(room, { account: dm, tab: "t1", n: 1, at: await now(), docs: new Map([[secret, { urgent: false }]]) });
    await until("the store", () => told.some((x) => (x as unknown[])[0] === "stored"), 10_000);
    assert.deepEqual(told, [["compacted", [secret]], ["stored", [secret]]]);
    const s = await secretOf(secret);
    assert.notEqual(s.history, before.history);
    assert.equal(s.history, room.secrets.get(secret)!.history);
    assert.deepEqual(s.body, before.body);
    assert.equal(s.built, build);
    assert.equal(s.structs, build);
    assert.deepEqual(new Uint8Array(s.anchor), new Uint8Array(before.anchor), "its anchor as it was");
    const after = await rowOf(page);
    assert.equal(after.history, body.history, "the body as it was");
    assert.deepEqual(after.state, body.state);
    await rooms.stop();
  });
});
