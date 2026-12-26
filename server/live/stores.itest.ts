import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import type { PageDeps } from "../pages/pages.ts";
import { BODY_FRAGMENT, documentHolds } from "../pages/secrets.ts";
import { convertPart } from "./bounds.ts";
import { loadRoom, type Room, type StoreAsk, type StoreOutcome } from "./rooms.ts";
import { roomStore, type StoresDeps } from "./stores.ts";

/**
 * A room's store (docs/design/m5-coediting.md, sections 2, 5.7 and 5.8):
 * who it runs as, what each refusal means for the room, the corrections it
 * writes into the room's documents before it encodes them, a secret's
 * store leaving the body as stored, and the room's unstored handles.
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

/** The store's answer to `docs` of the room, run as `authors` first, with what its corrections wrote. */
async function store(room: Room, docs: readonly string[], authors: readonly string[], more: Partial<Pick<StoresDeps, "editors" | "members">> & { disk?: FreeDisk } = {}): Promise<{ outcome: StoreOutcome; corrected: Corrected }> {
  const corrected: Corrected = [];
  const run = roomStore({
    pool,
    pages: pageDeps(more.disk ?? freeDisk),
    editors: more.editors ?? (() => []),
    members: more.members ?? (() => []),
    corrected: (_room, d, update) => corrected.push({ doc: d, update }),
  });
  const at = await now();
  const ask: StoreAsk = { room, rev: (await storedBody(room.page)).body_rev, docs: new Set(docs), times: new Map(docs.map((d) => [d, at])), authors };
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
    assert.deepEqual(await runStore({ room: moved.room, rev, docs: new Set(["body"]), times: new Map([["body", await now()]]), authors: [dm] }), { changed: true });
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
    assert.deepEqual(await runStore({ room, rev, docs: new Set([secret]), times: new Map([[secret, await now()]]), authors: [dm] }), { changed: true });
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
    room.handles.set(held, { label: "Lantern", secret: null, target: lantern, renewed: false });
    room.handles.set(elsewhere, { label: "Lantern", secret: null, target: lantern, renewed: false });
    const { outcome } = await store(room, ["body"], [dm]);
    assert.ok("stored" in outcome, JSON.stringify(outcome));
    const rows = await owner.query<{ id: string; label: string; target: string }>("select id::text as id, label, target_page_id::text as target from page_links where source_page_id = $1", [page]);
    assert.deepEqual(rows.rows, [{ id: held, label: "Lantern", target: lantern }], "the room's label, not one made from the title by the store's account");
    assert.deepEqual([...room.handles.keys()], [elsewhere]);
    assert.deepEqual((await storedBody(page)).body, jsonOf(room.body.ydoc));
  });
});
