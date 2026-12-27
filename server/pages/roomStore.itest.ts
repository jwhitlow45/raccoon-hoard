import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type pg from "pg";
import * as Y from "yjs";
import type { BodyJson, CheckedSecret } from "#shared/editor/check.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { withScope } from "../campaigns/scope.ts";
import { FreeDisk } from "../disk.ts";
import { insertAccount, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { convertPart } from "../live/bounds.ts";
import { loadRoom, type Room } from "../live/rooms.ts";
import { storeRoomPage, type RoomWrite } from "./body.ts";
import type { PageDeps } from "./pages.ts";
import { anchorIndex, anchorsIn, BODY_FRAGMENT, buildDocument } from "./secrets.ts";
import { structCount } from "./structs.ts";

/**
 * A room's store through `storePage()` (docs/design/m5-coediting.md,
 * sections 1 and 5.8): each document it writes takes the room's state and
 * count under the history it has, only the parts whose JSON or state
 * changed are written, a document's time moves to the later of its own and
 * its last accepted change's, a deleted secret leaves its ID with the
 * store's revision, a secret action's documents take that revision as
 * their `secret_rev`, and the room's revision is the store's guard.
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
const deps = (disk: FreeDisk): PageDeps => ({
  limits: null as unknown as SlowLimits,
  config: { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 100, NEW_PAGES_PER_DAY: 500, PAGE_BYTES_DMS: 268_435_456, PAGE_BYTES_PER_PLAYER: 2_097_152 },
  disk,
});

const text = (t: string) => ({ type: "text", text: t });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]): BodyJson => ({ type: "doc", content }) as BodyJson;

type World = { campaign: string; dm: string; page: string; room: Room; secrets: string[] };

/** A DM's page with `secrets` secrets after its first block, and its room as a DM's open loads it. */
async function world(secrets = 0): Promise<World> {
  const dm = await insertAccount(owner);
  const campaign = await seedCampaign(owner, [[dm, "dm"]]);
  const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), paragraph(text("Second"))) });
  const ids: string[] = [];
  for (let i = 0; i < secrets; i++) ids.push(await insertSecret(owner, { campaign, page, at: 1, place: i, body: doc(paragraph(text(`Secret ${i}`))) }));
  const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(campaign, dm, page);
  assert.ok("room" in loaded);
  return { campaign, dm, page, room: loaded.room, secrets: ids };
}

function jsonOf(ydoc: Y.Doc): BodyJson {
  const converted = convertPart({ ydoc, fragment: ydoc.getXmlFragment(BODY_FRAGMENT) }, null);
  assert.ok(converted !== null);
  return converted.json;
}

const fragmentOf = (ydoc: Y.Doc) => ydoc.getXmlFragment(BODY_FRAGMENT);
const firstText = (ydoc: Y.Doc) => (fragmentOf(ydoc).get(0) as Y.XmlElement).get(0) as Y.XmlText;

async function storedBody(page: string) {
  const { rows } = await owner.query<{ body: BodyJson; body_ydoc: Buffer | null; ydoc_id: string; ydoc_structs: number; ydoc_build_structs: number; updated_at: Date; body_rev: number; secret_rev: number; text_bytes: number; counted: number }>(
    "select body, body_ydoc, ydoc_id::text as ydoc_id, ydoc_structs, ydoc_build_structs, updated_at, body_rev, secret_rev, text_bytes, hoard_page_bytes(id) as counted from pages where id = $1",
    [page],
  );
  return rows[0]!;
}

async function storedSecret(id: string) {
  const { rows } = await owner.query<{ body: BodyJson; ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; updated_at: Date; at: number; place: number; anchor: Buffer; secret_rev: number }>(
    "select body, ydoc, ydoc_id::text as ydoc_id, ydoc_structs, ydoc_build_structs, updated_at, at, place, anchor, secret_rev from page_secrets where id = $1",
    [id],
  );
  return rows[0];
}

type Store = {
  /** The documents the store writes, with the time each last changed. */
  writes: ReadonlyMap<string, Date>;
  /** Secrets the room holds beside its stored ones, each with its document and its history. */
  added?: ReadonlyMap<string, { ydoc: Y.Doc; history: string }>;
  deleted?: readonly string[];
  took?: ReadonlySet<string>;
  baseRev?: number;
  disk?: FreeDisk;
  /** New mention handles the documents hold, each with its target. */
  newLinks?: Record<string, string>;
  /** Handles the room's corrections renewed, each with its old row's target and label. */
  renewed?: RoomWrite["renewed"];
};

/** Stores the room's documents `writes` names, as the room's store gives them to `storeRoomPage()`. */
async function store(w: World, s: Store): Promise<number> {
  const stored = await owner.query<{ id: string; body: BodyJson; anchor: Buffer; at: number; place: number }>("select id::text as id, body, anchor, at, place from page_secrets where page_id = $1 order by at, place", [w.page]);
  const deleted = new Set(s.deleted ?? []);
  const places = new Map<string, { anchor: Uint8Array; at: number; place: number }>();
  for (const r of stored.rows) if (!deleted.has(r.id)) places.set(r.id, { anchor: new Uint8Array(r.anchor), at: r.at, place: r.place });
  const fresh = new Map(s.added ?? []);
  const blocks = fragmentOf(w.room.body.ydoc).length;
  for (const id of fresh.keys()) places.set(id, { anchor: anchorsIn(w.room.body.ydoc, [{ id, at: blocks }]).get(id)!, at: blocks, place: 0 });
  const docOf = (id: string): Y.Doc => (id === "body" ? w.room.body.ydoc : (fresh.get(id)?.ydoc ?? w.room.secrets.get(id)!.ydoc));
  const states = new Map<string, { state: Uint8Array; structs: number }>();
  const times = new Map<string, string>();
  for (const [id, at] of s.writes) {
    const state = Y.encodeStateAsUpdate(docOf(id));
    states.set(id, { state, structs: structCount(state) });
    times.set(id, at.toISOString());
  }
  const body = s.writes.has("body") ? jsonOf(w.room.body.ydoc) : (await storedBody(w.page)).body;
  const secrets: CheckedSecret[] = [...s.writes.keys()].filter((id) => id !== "body").map((id) => {
    const json = jsonOf(docOf(id));
    return { id, at: places.get(id)!.at, place: places.get(id)!.place, body: json, bytes: Buffer.byteLength(JSON.stringify(json)) };
  });
  const at = new Date(Math.max(...[...s.writes.values()].map((d) => d.getTime()))).toISOString();
  const room: RoomWrite = {
    states,
    times,
    histories: new Map([...fresh].map(([id, f]) => [id, f.history])),
    at,
    places,
    took: s.took ?? new Set(),
    renewed: s.renewed ?? new Map(),
    labels: new Map(),
    moved: new Map(),
    // A stored secret written takes its own change's time, and one kept here stays where it was stored.
    secretTimes: new Map([...places.keys()].filter((id) => !fresh.has(id)).map((id) => [id, { own: times.get(id) ?? null, body: null, moved: null }])),
  };
  const baseRev = s.baseRev ?? (await storedBody(w.page)).body_rev;
  return withScope(pool, { account: w.dm, campaign: w.campaign }, (tx) =>
    storeRoomPage(tx, deps(s.disk ?? freeDisk), { account: w.dm, campaign: w.campaign }, w.page, async () => ({
      save: { baseRev, saveId: randomUUID(), body, secrets, newLinks: s.newLinks ?? {}, deleted: [...deleted] },
      room,
    })),
  );
}

/** A paragraph of `bytes` letters, about that many bytes of JSON. */
const filler = (bytes: number) => paragraph(text("x".repeat(bytes)));

describe("a room's load", () => {
  test("holds each secret's anchor and place as stored, a built body's anchors as its build stored them, and a client of its own drawn at each load", async () => {
    const w = await world(2);
    const stored = await owner.query<{ id: string; anchor: Buffer; place: number }>("select id::text as id, anchor, place from page_secrets where page_id = $1 order by place", [w.page]);
    assert.deepEqual(
      stored.rows.map((r) => r.id),
      w.secrets,
    );
    for (const r of stored.rows) {
      const held = w.room.secrets.get(r.id)!;
      assert.deepEqual(Buffer.from(held.anchor), r.anchor, "the built body's anchor, as its build stored it");
      assert.equal(anchorIndex(Y.encodeStateAsUpdate(w.room.body.ydoc), held.anchor), 1);
      assert.equal(held.place, r.place);
    }
    const again = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(w.campaign, w.dm, w.page);
    assert.ok("room" in again);
    for (const r of stored.rows) {
      assert.deepEqual(Buffer.from(again.room.secrets.get(r.id)!.anchor), r.anchor, "a stored body's anchor as stored");
      assert.equal(again.room.secrets.get(r.id)!.place, r.place);
    }
    assert.ok(w.room.client >= 2 ** 28 && again.room.client >= 2 ** 28);
    assert.notEqual(again.room.client, w.room.client);
    for (const room of [w.room, again.room]) {
      assert.ok(![...Y.decodeStateVector(Y.encodeStateVector(room.body.ydoc)).keys()].includes(room.client), "no one has written as the room's client yet");
    }
  });
});

describe("a room's store takes what the room accepted (LIVE-ASTRA-09)", () => {
  async function pastBound(secret = false): Promise<World> {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    // Past 256 KiB, as a body a save left near its bound and a rename lengthened can be.
    const page = await insertPage(owner, { campaign, body: doc(paragraph(text("Harbor lights")), ...Array.from({ length: 5 }, () => filler(54_000))) });
    const ids = secret ? [await insertSecret(owner, { campaign, page, at: 1, place: 0, body: doc(paragraph(text("Secret 0"))) })] : [];
    const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(campaign, dm, page);
    assert.ok("room" in loaded);
    return { campaign, dm, page, room: loaded.room, secrets: ids };
  }

  test("stores a body past its bound that an edit made smaller but not small enough", async () => {
    const w = await pastBound();
    const before = await storedBody(w.page);
    assert.ok(JSON.stringify(before.body).length > 256 * 1024);
    ((fragmentOf(w.room.body.ydoc).get(1) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 1_000);
    const rev = await store(w, { writes: new Map([["body", new Date()]]) });
    assert.equal(rev, before.body_rev + 1);
    assert.deepEqual((await storedBody(w.page)).body, jsonOf(w.room.body.ydoc));
  });

  test("stores an edit of a secret on a page whose body stays past its bound", async () => {
    const w = await pastBound(true);
    const before = await storedBody(w.page);
    firstText(w.room.secrets.get(w.secrets[0]!)!.ydoc).insert(0, "Old ");
    const rev = await store(w, { writes: new Map([[w.secrets[0]!, new Date()]]) });
    assert.equal(rev, before.body_rev + 1);
    assert.deepEqual((await storedSecret(w.secrets[0]!))!.body.content?.[0], paragraph(text("Old Secret 0")));
    assert.deepEqual((await storedBody(w.page)).body, before.body, "the body as it was");
  });

  test("stores a body a rename's longer label puts past its bound", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const mira = await insertPage(owner, { campaign, title: "Mira" });
    // A new mention whose target is renamed before the store, its label the target's title as the store reads it.
    // Titles are at most 80 code points, so the body stands 40 bytes inside its bound with the old one.
    const handle = randomUUID();
    const head = [paragraph(text("Harbor"), { type: "pageMention", attrs: { link: handle, text: "Mira" } }), ...Array.from({ length: 4 }, () => filler(65_000))];
    const room = 256 * 1024 - 40 - JSON.stringify(doc(...head, filler(0))).length;
    const body = doc(...head, filler(room));
    assert.equal(JSON.stringify(body).length, 256 * 1024 - 40);
    const page = await insertPage(owner, { campaign, body });
    const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(campaign, dm, page);
    assert.ok("room" in loaded);
    const w: World = { campaign, dm, page, room: loaded.room, secrets: [] };
    const longer = "Mira Vell of the Harbor, Keeper of the Western Lights and the Old Salt Road".padEnd(80, "!");
    await owner.query("update pages set title = $2 where id = $1", [mira, longer]);
    // The store's corrections write the label into the document, as the save writes it into its JSON.
    ((fragmentOf(w.room.body.ydoc).get(0) as Y.XmlElement).get(1) as Y.XmlElement).setAttribute("text", longer);
    const size = JSON.stringify(jsonOf(w.room.body.ydoc)).length;
    assert.ok(size > 256 * 1024, `${size} bytes, past the bound by the rename's label`);
    await store(w, { writes: new Map([["body", new Date()]]), newLinks: { [handle]: mira } });
    const stored = (await storedBody(page)).body;
    // y-prosemirror gives attributes a null prototype, which the stored JSON does not keep.
    assert.deepEqual(stored, JSON.parse(JSON.stringify(jsonOf(w.room.body.ydoc))));
    assert.deepEqual((stored.content?.[0] as { content: unknown[] }).content[1], { type: "pageMention", attrs: { link: handle, text: longer } }, "the rename's label");
    const row = await owner.query<{ label: string; target: string }>("select label, target_page_id::text as target from page_links where source_page_id = $1 and id = $2", [page, handle]);
    assert.deepEqual(row.rows, [{ label: longer, target: mira }]);
  });
});

describe("a room's store takes the handles its corrections renewed (LIVE-ASTRA-10)", () => {
  test("stores a renewed mention of a page gone for good with its label and no target, and a renewed page link with its target", async () => {
    const dm = await insertAccount(owner);
    const campaign = await seedCampaign(owner, [[dm, "dm"]]);
    const lantern = await insertPage(owner, { campaign, title: "Lantern" });
    // The room renewed both handles before the store, so no row holds them and no save could name the mention's target.
    const mention = randomUUID();
    const link = randomUUID();
    const body = doc(paragraph(text("Ask "), { type: "pageMention", attrs: { link: mention, text: "Mira" } }, text(" by "), { type: "text", text: "the lantern", marks: [{ type: "pageLink", attrs: { link } }] }));
    const page = await insertPage(owner, { campaign, body });
    const loaded = await loadRoom(pool, { warn: () => undefined, error: () => undefined })(campaign, dm, page);
    assert.ok("room" in loaded);
    const w: World = { campaign, dm, page, room: loaded.room, secrets: [] };
    await assert.rejects(store(w, { writes: new Map([["body", new Date()]]) }), (err: Error & { code?: string }) => err.code === "link_refused", "with no renewals the mention has no label");
    const renewed = new Map([
      [mention, { target: null, label: "Mira" }],
      [link, { target: lantern, label: null }],
    ]);
    await store(w, { writes: new Map([["body", new Date()]]), renewed });
    const rows = await owner.query<{ id: string; label: string | null; target: string | null }>("select id::text as id, label, target_page_id::text as target from page_links where source_page_id = $1 order by label nulls last", [page]);
    assert.deepEqual(rows.rows, [
      { id: mention, label: "Mira", target: null },
      { id: link, label: null, target: lantern },
    ]);
    const stored = (await storedBody(page)).body;
    assert.deepEqual((stored.content?.[0] as { content: unknown[] }).content[1], { type: "pageMention", attrs: { link: mention, text: "Mira" } });
  });
});

describe("a room's store", () => {
  test("writes the body's state and count under its history, and moves its time to its last change's, never back", async () => {
    const w = await world();
    const before = await storedBody(w.page);
    firstText(w.room.body.ydoc).insert(0, "Old ");
    const rev = await store(w, { writes: new Map([["body", new Date(before.updated_at.getTime() - 3_600_000)]]) });
    const after = await storedBody(w.page);
    assert.equal(rev, before.body_rev + 1);
    assert.equal(after.body_rev, rev);
    assert.deepEqual(after.body.content?.[0], paragraph(text("Old Harbor lights")));
    assert.equal(after.ydoc_id, before.ydoc_id, "the history stays");
    assert.deepEqual(new Uint8Array(after.body_ydoc!), Y.encodeStateAsUpdate(w.room.body.ydoc));
    assert.equal(after.ydoc_structs, structCount(Y.encodeStateAsUpdate(w.room.body.ydoc)));
    assert.equal(after.ydoc_build_structs, before.ydoc_build_structs, "only a build sets the build count");
    assert.equal(after.updated_at.getTime(), before.updated_at.getTime(), "a change older than the row moves nothing back");
    assert.equal(after.text_bytes, after.counted);
    const later = new Date(before.updated_at.getTime() + 60_000);
    firstText(w.room.body.ydoc).insert(0, "Very ");
    await store(w, { writes: new Map([["body", later]]) });
    assert.equal((await storedBody(w.page)).updated_at.getTime(), later.getTime(), "the last change's time, not the store's");
  });

  test("writes the state alone where the JSON stays, and leaves the time", async () => {
    const w = await world();
    const before = await storedBody(w.page);
    firstText(w.room.body.ydoc).insert(0, "gone ");
    firstText(w.room.body.ydoc).delete(0, 5);
    await store(w, { writes: new Map([["body", new Date(before.updated_at.getTime() + 60_000)]]) });
    const after = await storedBody(w.page);
    assert.deepEqual(after.body, before.body);
    assert.notDeepEqual(after.body_ydoc, before.body_ydoc);
    assert.deepEqual(new Uint8Array(after.body_ydoc!), Y.encodeStateAsUpdate(w.room.body.ydoc));
    assert.equal(after.updated_at.getTime(), before.updated_at.getTime());
  });

  test("of a secret alone leaves the body's row as it was and writes the secret's state under its history", async () => {
    const w = await world(1);
    const id = w.secrets[0]!;
    const body = await storedBody(w.page);
    const secret = (await storedSecret(id))!;
    firstText(w.room.secrets.get(id)!.ydoc).insert(0, "Hidden ");
    firstText(w.room.body.ydoc).insert(0, "Unstored ");
    const changed = new Date(secret.updated_at.getTime() + 60_000);
    await store(w, { writes: new Map([[id, changed]]) });
    const after = await storedBody(w.page);
    assert.deepEqual(after.body, body.body, "the body's unstored typing waits for its own timer");
    assert.deepEqual(after.body_ydoc, body.body_ydoc);
    assert.equal(after.updated_at.getTime(), body.updated_at.getTime());
    const written = (await storedSecret(id))!;
    assert.deepEqual(written.body.content?.[0], paragraph(text("Hidden Secret 0")));
    assert.equal(written.ydoc_id, secret.ydoc_id);
    assert.deepEqual(new Uint8Array(written.ydoc!), Y.encodeStateAsUpdate(w.room.secrets.get(id)!.ydoc));
    assert.equal(written.ydoc_structs, structCount(new Uint8Array(written.ydoc!)));
    assert.equal(written.updated_at.getTime(), changed.getTime());
    assert.equal(anchorIndex(new Uint8Array(after.body_ydoc!), new Uint8Array(written.anchor)), written.at, "the anchor resolves to its at in the stored body");
  });

  test("puts in a new secret with its state, history and build count, keeps a deleted one's ID with the store's revision, and gives a secret action's documents that revision", async () => {
    const w = await world(2);
    const [gone, kept] = w.secrets as [string, string];
    const id = randomUUID();
    const ydoc = buildDocument(doc(paragraph(text("New secret"))), 2 ** 29 + 5);
    const history = randomUUID();
    const changed = new Date(Date.now() - 1000);
    const rev = await store(w, { writes: new Map([[id, changed]]), added: new Map([[id, { ydoc, history }]]), deleted: [gone], took: new Set(["body", kept]) });
    const added = (await storedSecret(id))!;
    assert.equal(added.ydoc_id, history);
    assert.deepEqual(new Uint8Array(added.ydoc!), Y.encodeStateAsUpdate(ydoc));
    assert.equal(added.ydoc_structs, structCount(Y.encodeStateAsUpdate(ydoc)));
    assert.equal(added.ydoc_build_structs, added.ydoc_structs);
    assert.equal(added.updated_at.getTime(), changed.getTime());
    assert.equal(await storedSecret(gone), undefined);
    const { rows } = await owner.query<{ deleted_rev: number }>("select deleted_rev from page_deleted_secrets where page_id = $1 and id = $2", [w.page, gone]);
    assert.deepEqual(rows, [{ deleted_rev: rev }]);
    assert.equal((await storedBody(w.page)).secret_rev, rev);
    assert.equal((await storedSecret(kept))!.secret_rev, rev);
    assert.equal(added.secret_rev, 0, "a document the action did not take keeps its secret_rev");
    const body = await storedBody(w.page);
    assert.equal(body.text_bytes, body.counted, "the deleted ID counts in the page's bytes");
  });

  test("from another revision than the stored one answers page_changed and writes nothing", async () => {
    const w = await world();
    const before = await storedBody(w.page);
    firstText(w.room.body.ydoc).insert(0, "Late ");
    await assert.rejects(store(w, { writes: new Map([["body", new Date()]]), baseRev: before.body_rev - 1 }), (err: unknown) => (err as { code?: string }).code === "page_changed");
    assert.deepEqual((await storedBody(w.page)).body, before.body);
  });

  test("that leaves the page counting more bytes while the disk is past its stop answers storage_full, and one that does not passes", async () => {
    const w = await world();
    const before = await storedBody(w.page);
    firstText(w.room.body.ydoc).insert(0, "Much longer text than before. ");
    await assert.rejects(store(w, { writes: new Map([["body", new Date()]]), disk: fullDisk }), (err: unknown) => (err as { code?: string }).code === "storage_full");
    assert.deepEqual((await storedBody(w.page)).body, before.body);
    firstText(w.room.body.ydoc).delete(0, firstText(w.room.body.ydoc).length);
    await store(w, { writes: new Map([["body", new Date()]]), disk: fullDisk });
    assert.deepEqual((await storedBody(w.page)).body.content?.[0], { type: "paragraph" });
  });
});
