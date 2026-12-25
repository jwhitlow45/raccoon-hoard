import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import * as Y from "yjs";
import { checkDocument, type BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { PAGE_SESSION_HEADER, SENTENCE_MAX_BYTES, type LinkedFromAnswer, type Page, type PageListRow, type PagePreview } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, insertImage, insertPage, insertSecret, insertUse, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { projectImage, projectLive } from "../pages/project.ts";
import { anchorIndex, anchorsInState, BODY_FRAGMENT, buildAnchors, STAMP_BYTES } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { LogCapture } from "../testing.ts";

/**
 * Secrets through the body save and the page's reads
 * (docs/design/m4-audiences.md, sections 4, 5.3, 5.6 and 5.9, Appendix D,
 * section 12's Secrets row, and the Projection, Duplicate and Saves rows
 * as they grow to secrets): the split and the splice, what each reader
 * receives, `deleted` and a secret left out, the bounds on the document
 * sent and on the state a save leaves, version 4 IDs, the Yjs state and
 * anchors, a secret's time and its order changes, links and image uses
 * per source, previews, Linked from, lists by the viewer's last change,
 * **Duplicate**, and a data error. Every request runs as the app's own
 * role, and pages, members and secrets of audiences no route writes yet
 * are seeded as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let broken: FastifyInstance;
/** The app on a disk short of space, where a save that grows its page meets the free-disk stop. */
let lowDisk: FastifyInstance;
const log = new LogCapture();
const canaries: string[] = [];

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

/** A pool whose insert of new secrets fails as Postgres fails a value `jsonb` cannot store, past every check. */
function dataErrorPool(base: pg.Pool): pg.Pool {
  const fail = (text: string) => /^insert into page_secrets/.test(text);
  const wrap = <T extends { query: (text: string, values?: unknown[]) => Promise<unknown> }>(target: T) =>
    new Proxy(target, {
      get(t, prop) {
        if (prop === "query") {
          return (text: string, values?: unknown[]) => (fail(text) ? Promise.reject(Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" })) : t.query(text, values));
        }
        const value = Reflect.get(t, prop, t) as unknown;
        return typeof value === "function" ? value.bind(t) : value;
      },
    });
  return new Proxy(base, {
    get(target, prop) {
      if (prop === "connect") return async () => wrap(await target.connect());
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  broken = await buildApp({ config: config(), pool: dataErrorPool(pool), log, dist: null });
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => ({ bavail: 1_048_576, bsize: 1_024 }) });
});

after(async () => {
  for (const a of [app, broken, lowDisk]) await a?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

async function seeded(members: Array<[Who, Role]>): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, $2, $3)", [id, `Campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** A table: two DMs, Bree and Corin as Players, Vale as a Viewer. */
async function table() {
  const [dm, codm, bree, corin, vale] = [await member(), await member(), await member(), await member(), await member()];
  const campaign = await seeded([
    [dm, "dm"],
    [codm, "dm"],
    [bree, "player"],
    [corin, "player"],
    [vale, "viewer"],
  ]);
  return { dm, codm, bree, corin, vale, campaign };
}

function canary(prefix = "Canary text"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}) };
  return on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

async function made(who: Who, campaign: string): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type: "person", title: canary("Canary page") });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

async function read(who: Who, campaign: string, page: string): Promise<Page> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ page: Page }>().page;
}

type Save = { baseRev: number; saveId: string; doc: unknown; newLinks?: Record<string, string>; deleted?: string[] };

function save(who: Who, campaign: string, page: string, input: Save, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, input, on);
}

function newSave(baseRev: number, doc: unknown, more: Partial<Save> = {}): Save {
  return { baseRev, saveId: randomUUID(), doc, newLinks: {}, ...more };
}

const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const secret = (id: string, ...blocks: unknown[]) => ({ type: "secret", attrs: { id }, content: blocks.length > 0 ? blocks : [{ type: "paragraph" }] });
const doc = (...blocks: unknown[]) => ({ type: "doc", content: blocks });
const mention = (link: string, text: string) => ({ type: "pageMention", attrs: { link, text } });
const image = (asset: string) => ({ type: "image", attrs: { asset, alt: "" } });

/** The canonical form of a DM's document, as the server stores it and a DM's read splices it back. */
function canonical(value: unknown): BodyJson {
  const checked = checkDocument(value);
  assert.ok(checked.ok, JSON.stringify(checked));
  // ProseMirror's attributes have no prototype, and a read's JSON does.
  return JSON.parse(JSON.stringify(checked.doc)) as BodyJson;
}

/** A reader's document: the public body with the secrets the answer carries spliced in, as the client does. */
const spliced = (page: Page) => spliceDocument(page.body, page.secrets);

/** The page's secrets as the owner reads them, by place. */
async function storedSecrets(page: string) {
  const { rows } = await owner.query<{ id: string; at: number; place: number; audience: string; body: unknown; anchor: Buffer; updated_at: Date; created_at: Date }>(
    "select id, at, place, audience, body, anchor, updated_at, created_at from page_secrets where page_id = $1 order by at, place",
    [page],
  );
  return rows;
}

async function storedPage(page: string) {
  const { rows } = await owner.query<{ body: BodyJson; body_rev: number; body_ydoc: Buffer | null; updated_at: Date; text_bytes: number }>("select body, body_rev, body_ydoc, updated_at, text_bytes from pages where id = $1", [page]);
  assert.ok(rows[0]);
  return rows[0];
}

/**
 * That each secret's anchor resolves to its `at` in the body's stored state,
 * which a save keeps only where it leaves the body's JSON equal, or else in
 * the state a build of the stored public body makes, as a room's load does
 * (section 5.9, M4-SEC-11, docs/design/m5-coediting.md, section 1,
 * D-261225-6), and that every byte count holds.
 */
async function anchorsHold(page: string): Promise<void> {
  const p = await storedPage(page);
  const secrets = await storedSecrets(page);
  const state = p.body_ydoc ?? buildAnchors(p.body, []).state;
  for (const s of secrets) assert.equal(anchorIndex(state, s.anchor), s.at, `secret ${s.id}'s anchor resolves to its at`);
  const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [page]);
  assert.equal(counted.rows[0]?.ok, true, "text_bytes counts the secrets, the Yjs state and the order changes");
}

async function orderRows(page: string): Promise<Array<[string, string, Date]>> {
  const { rows } = await owner.query<{ first_id: string; second_id: string; changed_at: Date }>("select first_id, second_id, changed_at from secret_order_changes where page_id = $1 order by first_id, second_id", [page]);
  return rows.map((r) => [r.first_id, r.second_id, r.changed_at]);
}

/** A secret's state, history and struct counts, as the owner reads them. */
async function secretState(page: string, id: string) {
  const { rows } = await owner.query<{ ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null }>(
    "select ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from page_secrets where page_id = $1 and id = $2",
    [page, id],
  );
  assert.ok(rows[0]);
  return rows[0];
}

const NO_STATE = { ydoc: null, ydoc_id: null, ydoc_structs: null, ydoc_build_structs: null };

/** A document a write changed: no state and no counts, under a new history, which names the new JSON to a tab holding the old (ROOMS-ASTRA-01). */
function changed(row: Record<string, unknown>, before: unknown, why: string): void {
  const { ydoc_id: history, ...rest } = row;
  assert.deepEqual(rest, Object.fromEntries(Object.keys(rest).map((k) => [k, null])), why);
  assert.ok(typeof history === "string" && history !== before, `${why}: a new history`);
}

/** The body's state, history and struct counts, as the owner reads them. */
async function bodyState(page: string) {
  const { rows } = await owner.query<{ body_ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null }>(
    "select body_ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from pages where id = $1",
    [page],
  );
  assert.ok(rows[0]);
  return rows[0];
}

/**
 * States, histories and counts on the body and the named secrets, each
 * equal to its stored JSON, as a room stores them, the body's built as
 * another client than a save's build, and the page's bytes counted again.
 */
async function plantStates(page: string, secrets: readonly string[]): Promise<void> {
  const stateOf = (body: unknown, clientId: number) => {
    const ydoc = new Y.Doc();
    ydoc.clientID = clientId;
    prosemirrorJSONToYXmlFragment(editorSchema, body, ydoc.getXmlFragment(BODY_FRAGMENT));
    const state = Buffer.from(Y.encodeStateAsUpdate(ydoc));
    ydoc.destroy();
    return state;
  };
  const facts = (state: Buffer) => [state, randomUUID(), structCount(state)];
  const p = await storedPage(page);
  await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page, ...facts(stateOf(p.body, 7))]);
  for (const s of (await storedSecrets(page)).filter((row) => secrets.includes(row.id))) {
    await owner.query("update page_secrets set ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where page_id = $1 and id = $2", [page, s.id, ...facts(stateOf(s.body, 9))]);
  }
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
}

/** Two version 4 IDs in ascending order, so a pair's first is known. */
function idPair(): [string, string] {
  const [a, b] = [randomUUID(), randomUUID()];
  return a < b ? [a, b] : [b, a];
}

async function setAudience(page: string, audience: "party" | "chosen" | "dms", readers: string[] = []): Promise<void> {
  await owner.query("update pages set audience = $2, readers = $3 where id = $1", [page, audience, readers.sort()]);
}

describe("saving secrets", () => {
  test("a DM's document splits into the public body and each secret, and the DM's read splices back the same document with every secret's audience", async () => {
    const { dm, codm, campaign } = await table();
    const page = await made(dm, campaign);
    const [s1, s2, s3] = [randomUUID(), randomUUID(), randomUUID()];
    const sent = doc(secret(s1, paragraph(canary())), paragraph(canary()), secret(s2, paragraph(canary())), secret(s3, paragraph(canary())), paragraph(canary()));
    const res = await save(dm, campaign, page.id, newSave(0, sent));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json<SaveBodyAnswer>(), { bodyRev: 1, links: {}, images: [], labels: {}, kept: [] });
    const stored = await storedSecrets(page.id);
    assert.deepEqual(
      stored.map((s) => [s.id, s.at, s.place, s.audience]),
      [
        [s1, 0, 0, "dms"],
        [s2, 1, 0, "dms"],
        [s3, 1, 1, "dms"],
      ],
    );
    for (const who of [dm, codm]) {
      const answer = await read(who, campaign, page.id);
      assert.deepEqual(spliced(answer), canonical(sent), "the DM's document splices back to itself");
      assert.deepEqual((answer.body as BodyJson).content?.length, 2, "the public body holds the public blocks alone");
      for (const s of answer.secrets) {
        assert.deepEqual(Object.keys(s).sort(), ["at", "audience", "body", "id", "readers", "updatedAt"], "a DM's secret carries its audience and never its place");
        assert.deepEqual([s.audience, s.readers], ["dms", []]);
      }
    }
    await anchorsHold(page.id);
  });

  test("a document of secrets alone stores an empty paragraph as its public body, every secret at index 0, and splices back with it after them", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [s1, s2] = [randomUUID(), randomUUID()];
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(secret(s1, paragraph(canary())), secret(s2, paragraph(canary())))))).statusCode, 200);
    assert.deepEqual((await storedPage(page.id)).body, { type: "doc", content: [{ type: "paragraph" }] });
    assert.deepEqual((await storedSecrets(page.id)).map((s) => [s.at, s.place]), [
      [0, 0],
      [0, 1],
    ]);
    const answer = await read(dm, campaign, page.id);
    assert.deepEqual(
      spliced(answer).content?.map((n) => (n as { type: string }).type),
      ["secret", "secret", "paragraph"],
    );
    await anchorsHold(page.id);
  });

  test("a reader receives only the secrets they read, a party one with nothing about it and a chosen one with you, at indexes that count public blocks alone, and no place or count of any other", async () => {
    const { dm, bree, corin, vale, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("One."), paragraph("Two."), paragraph("Three.")) });
    const ids = { only: randomUUID(), party: randomUUID(), bree: randomUUID(), party2: randomUUID() };
    // Each at index 1, between One and Two, in this order.
    await insertSecret(owner, { campaign, page, id: ids.only, at: 1, place: 0, body: doc(paragraph(canary("Only you"))) });
    await insertSecret(owner, { campaign, page, id: ids.party, audience: "party", at: 1, place: 1, body: doc(paragraph("For the party.")) });
    await insertSecret(owner, { campaign, page, id: ids.bree, audience: "chosen", readers: [bree.id], at: 1, place: 2, body: doc(paragraph("For Bree.")) });
    await insertSecret(owner, { campaign, page, id: ids.party2, audience: "party", at: 3, place: 0, body: doc(paragraph("At the end.")) });
    const dmDoc = spliced(await read(dm, campaign, page));
    const without = (hidden: string[]) => ({ ...dmDoc, content: dmDoc.content?.filter((n) => !hidden.includes(((n as { attrs?: { id?: string } }).attrs?.id ?? "") as string)) });
    const expect: Array<[Who, string[], Array<{ id: string; flag: "none" | "you" }>]> = [
      [bree, [ids.only], [{ id: ids.party, flag: "none" }, { id: ids.bree, flag: "you" }, { id: ids.party2, flag: "none" }]],
      [corin, [ids.only, ids.bree], [{ id: ids.party, flag: "none" }, { id: ids.party2, flag: "none" }]],
      [vale, [ids.only, ids.bree], [{ id: ids.party, flag: "none" }, { id: ids.party2, flag: "none" }]],
    ];
    for (const [who, hidden, shown] of expect) {
      const answer = await read(who, campaign, page);
      assert.deepEqual(spliced(answer), without(hidden), "a reader's document is the DM's without the secrets they cannot read");
      assert.deepEqual(answer.secrets.map((s) => s.id), shown.map((s) => s.id));
      for (const [i, s] of answer.secrets.entries()) {
        assert.deepEqual(Object.keys(s).sort(), shown[i]!.flag === "you" ? ["at", "body", "id", "updatedAt", "you"] : ["at", "body", "id", "updatedAt"]);
      }
      assert.deepEqual(answer.secrets.map((s) => s.at), shown.map((s) => (s.id === ids.party2 ? 3 : 1)));
      assert.ok(!JSON.stringify(answer).includes(ids.only), "no trace of a secret the reader cannot read");
    }
    // A page only the DMs read gives a Player nothing at all.
    await setAudience(page, "dms");
    assert.equal((await call("GET", `/api/campaigns/${campaign}/pages/${page}`, bree)).statusCode, 404);
  });

  test("a stored secret the document leaves out stays, at its old index cut to the body's length and after the others there, and only deleted takes it, with its links, uses, order changes and history", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const target = await made(dm, campaign);
    const pic = await insertImage(owner, { campaign });
    const [s1, s2] = idPair();
    const s3 = randomUUID();
    const handle = randomUUID();
    const first = doc(paragraph("a"), paragraph("b"), paragraph("c"), secret(s1, paragraph("one"), { type: "paragraph", content: [mention(handle, "Linked")] }, image(pic)), secret(s2, paragraph("two")));
    assert.equal((await save(dm, campaign, page.id, newSave(0, first, { newLinks: { [handle]: target.id } }))).statusCode, 200);
    // A stale save holds one block and a new secret at its end, and neither stored secret.
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), secret(s3, paragraph("three")))))).statusCode, 200);
    assert.deepEqual(
      (await storedSecrets(page.id)).map((s) => [s.id, s.at, s.place]),
      [
        [s3, 1, 0],
        [s1, 1, 1],
        [s2, 1, 2],
      ],
      "kept at their index cut to the body's one block, after the document's own, in their old order",
    );
    const links = await owner.query<{ id: string; source_secret: string | null; detached_at: Date | null }>("select id, source_secret, detached_at from page_links where source_page_id = $1", [page.id]);
    assert.deepEqual(links.rows.map((r) => [r.id, r.source_secret, r.detached_at]), [[handle, s1, null]], "a kept secret's link stays attached");
    assert.equal((await owner.query("select 1 from asset_uses where page_id = $1 and source_secret = $2 and asset_id = $3", [page.id, s1, pic])).rowCount, 1, "and its use stays");
    await anchorsHold(page.id);
    // A history row of s1, as the audience route writes one, seeded as the owner.
    await owner.query("insert into reveals (campaign_id, page_id, id, item, secret_id, from_audience, to_audience, by_id, seq) values ($1, $2, $3, 'secret', $4, 'dms', 'party', $5, 1)", [campaign, page.id, randomUUID(), s1, dm.id]);
    // s1 and s2 share an index, so an order change of theirs is a row that goes with s1.
    const res = await save(dm, campaign, page.id, newSave(2, doc(paragraph("a"), secret(s3, paragraph("three")), secret(s2, paragraph("two"))), { deleted: [s1] }));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await storedSecrets(page.id)).map((s) => s.id), [s3, s2]);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [page.id])).rowCount, 0, "its link went with it");
    assert.equal((await owner.query("select 1 from asset_uses where page_id = $1", [page.id])).rowCount, 0, "and its use");
    assert.equal((await owner.query("select 1 from reveals where page_id = $1", [page.id])).rowCount, 0, "and its history");
    assert.equal((await owner.query<{ uses: number }>("select uses from assets where id = $1", [pic])).rows[0]?.uses, 0, "the image counts no use");
    // A name in deleted that the page does not hold, as a retry's, changes nothing.
    assert.equal((await save(dm, campaign, page.id, newSave(3, doc(paragraph("a"), secret(s3, paragraph("three"))), { deleted: [s1, randomUUID()] }))).statusCode, 200);
    assert.deepEqual((await storedSecrets(page.id)).map((s) => s.id), [s3, s2]);
    await anchorsHold(page.id);
  });

  test("a secret the document holds and deleted names, an ID that is not a UUID version 4 or is held twice, a secret inside another block, and a secret on a page with an owner each answer 400 invalid_body and change nothing", async () => {
    const { dm, bree, campaign } = await table();
    const page = await made(dm, campaign);
    const own = await made(bree, campaign);
    const id = randomUUID();
    const refusals: Array<[Who, string, Save]> = [
      [dm, page.id, newSave(0, doc(secret(id, paragraph("x"))), { deleted: [id] })],
      [dm, page.id, newSave(0, doc(secret("00000000-0000-1000-8000-000000000000", paragraph("x"))))],
      [dm, page.id, newSave(0, doc(secret(id.toUpperCase(), paragraph("x"))))],
      [dm, page.id, newSave(0, doc(secret(id, paragraph("x")), secret(id, paragraph("y"))))],
      [dm, page.id, newSave(0, doc({ type: "blockquote", content: [secret(id, paragraph("x"))] }))],
      [dm, page.id, newSave(0, doc(secret(id, secret(randomUUID(), paragraph("x")))))],
      [dm, page.id, newSave(0, doc(secret(id)), { deleted: ["not an id"] })],
      [bree, own.id, newSave(0, doc(secret(id, paragraph("x"))))],
    ];
    for (const [who, target, input] of refusals) {
      const res = await save(who, campaign, target, input);
      assert.equal(res.statusCode, 400, JSON.stringify(input));
      assert.ok(["invalid_body", "bad_request"].includes(res.json<{ error: string }>().error), res.body);
      assert.equal((await storedPage(target)).body_rev, 0);
    }
    assert.equal((await owner.query("select 1 from page_secrets where page_id = any($1::uuid[])", [[page.id, own.id]])).rowCount, 0);
  });

  test("the document's bounds: 101 secrets, a secret past 64 KiB, a public body past 256 KiB and the whole past 512 KiB, each refused with its part", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const many = await save(dm, campaign, page.id, newSave(0, doc(...Array.from({ length: 101 }, () => secret(randomUUID(), paragraph("x"))))));
    assert.deepEqual([many.statusCode, many.json()], [400, { error: "invalid_body", field: "doc" }]);
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(...Array.from({ length: 100 }, () => secret(randomUUID(), paragraph("x"))))))).statusCode, 200, "100 pass");
    const text = (kib: number) => "x".repeat(kib * 1024);
    const bigSecret = await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), secret(randomUUID(), paragraph(text(65)))), { deleted: (await storedSecrets(page.id)).map((s) => s.id) }));
    assert.equal(bigSecret.statusCode, 400);
    assert.deepEqual({ ...bigSecret.json<object>(), bytes: 0 }, { error: "page_too_big", part: "secret", max: 64 * 1024, bytes: 0 });
    const bigBody = await save(dm, campaign, page.id, newSave(1, doc(...Array.from({ length: 5 }, () => paragraph(text(55))), secret(randomUUID(), paragraph("a")))));
    assert.deepEqual({ ...bigBody.json<object>(), bytes: 0 }, { error: "page_too_big", max: 256 * 1024, bytes: 0 }, "the public body's answer is milestone 3's");
    const whole = await save(dm, campaign, page.id, newSave(1, doc(...Array.from({ length: 4 }, () => paragraph(text(60))), ...Array.from({ length: 5 }, () => secret(randomUUID(), paragraph(text(60)))))));
    assert.deepEqual({ ...whole.json<object>(), bytes: 0 }, { error: "page_too_big", part: "document", max: 512 * 1024, bytes: 0 });
    assert.equal((await storedPage(page.id)).body_rev, 1);
  });

  test("a document past 512 KiB with no secret answers the public body's page_too_big, with no part, as milestone 3 answered it", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const res = await save(dm, campaign, page.id, newSave(0, doc(paragraph("x".repeat(300_000)), paragraph("y".repeat(300_000)))));
    assert.equal(res.statusCode, 400);
    assert.deepEqual({ ...res.json<object>(), bytes: 0 }, { error: "page_too_big", max: 256 * 1024, bytes: 0 });
    assert.equal((await storedPage(page.id)).body_rev, 0);
  });

  test("saves that keep leaving out the secrets they replace are refused at the bounds on the state they leave, its count, its whole size and its handles, and change nothing (M4D-ASTRA-05)", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const targetPage = await made(dm, campaign);
    const first = Array.from({ length: 60 }, () => randomUUID());
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), ...first.map((id) => secret(id, paragraph("kept"))))))).statusCode, 200);
    const count = await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), ...Array.from({ length: 41 }, () => secret(randomUUID(), paragraph("new"))))));
    assert.deepEqual([count.statusCode, count.json()], [400, { error: "invalid_body", field: "doc" }], "60 kept and 41 sent are 101");
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), ...Array.from({ length: 40 }, () => secret(randomUUID(), paragraph("new"))))))).statusCode, 200, "60 kept and 40 sent are 100");
    // Size: 5 secrets of 60 KiB kept, 5 more sent.
    const sized = await made(dm, campaign);
    const big = () => paragraph("y".repeat(60 * 1024));
    assert.equal((await save(dm, campaign, sized.id, newSave(0, doc(paragraph("a"), ...Array.from({ length: 5 }, () => secret(randomUUID(), big())))))).statusCode, 200);
    const grown = await save(dm, campaign, sized.id, newSave(1, doc(paragraph("a"), ...Array.from({ length: 4 }, () => secret(randomUUID(), big())))));
    assert.equal(grown.statusCode, 400);
    assert.deepEqual({ ...grown.json<object>(), bytes: 0 }, { error: "page_too_big", part: "document", max: 512 * 1024, bytes: 0 });
    // Handles: 300 kept in a secret, 201 new sent in another.
    const linked = await made(dm, campaign);
    const keptHandles = Array.from({ length: 300 }, () => randomUUID());
    const keptSecret = randomUUID();
    const mentions = (handles: string[]) => ({ type: "paragraph", content: handles.map((h) => mention(h, "M")) });
    // The kept ones are dead page links, which hold their handles with no row, as a mention with no row cannot (M4C1-OPUS-8).
    const deadLinks = (handles: string[]) => ({ type: "paragraph", content: handles.map((h) => ({ type: "text", text: "M", marks: [{ type: "pageLink", attrs: { link: h } }] })) });
    assert.equal((await save(dm, campaign, linked.id, newSave(0, doc(paragraph("a"), secret(keptSecret, deadLinks(keptHandles)))))).statusCode, 200);
    const sentHandles = Array.from({ length: 201 }, () => randomUUID());
    const handles = await save(dm, campaign, linked.id, newSave(1, doc(paragraph("a"), secret(randomUUID(), mentions(sentHandles))), { newLinks: Object.fromEntries(sentHandles.map((h) => [h, targetPage.id])) }));
    assert.deepEqual([handles.statusCode, handles.json()], [400, { error: "invalid_body", field: "doc" }]);
    for (const p of [sized.id, linked.id]) assert.equal((await storedPage(p)).body_rev, 1);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [linked.id])).rowCount, 0);
  });

  test("a stale save whose document and the secrets stored since pass 100 answers 409 page_changed, which the editor offers to resolve, not a refusal its edit cannot fix", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    // Another tab stored 60 secrets from revision 0, and this one, still at 0, sends 50 of its own.
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), ...Array.from({ length: 60 }, () => secret(randomUUID(), paragraph("theirs"))))))).statusCode, 200);
    const stale = await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), ...Array.from({ length: 50 }, () => secret(randomUUID(), paragraph("mine"))))));
    const theirs = (await storedSecrets(page.id)).map((sc) => sc.id).sort();
    assert.equal(theirs.length, 60);
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "page_changed", bodyRev: 1, secrets: theirs }]);
  });

  test("409 page_changed names, by ID, the stored secrets its writer reads at the revision it gives: a DM every one, a page's owner only those of the party and chosen for them, and none when they read none", async () => {
    const { dm, bree, corin, campaign } = await table();
    // The DMs' page, with a secret of each audience seeded as the owner beside the DM's own.
    const page = await made(dm, campaign);
    const own = randomUUID();
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), secret(own, paragraph(canary())))))).statusCode, 200);
    const seededIds = [
      await insertSecret(owner, { campaign, page: page.id, audience: "party", body: doc(paragraph(canary())), place: 1 }),
      await insertSecret(owner, { campaign, page: page.id, audience: "chosen", readers: [bree.id], body: doc(paragraph(canary())), place: 2 }),
    ];
    const stale = await save(dm, campaign, page.id, newSave(0, doc(paragraph("mine"))));
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "page_changed", bodyRev: 1, secrets: [own, ...seededIds].sort() }]);
    // Bree's own page, which no route gives a secret: seeded as the owner with one of each audience, she is told only
    // of the party's and the one chosen for her, never the DMs' or Corin's, and once those go, of none.
    const hers = await made(bree, campaign);
    assert.equal((await save(bree, campaign, hers.id, newSave(0, doc(paragraph("a"))))).statusCode, 200);
    const party = await insertSecret(owner, { campaign, page: hers.id, audience: "party", body: doc(paragraph(canary())) });
    const forBree = await insertSecret(owner, { campaign, page: hers.id, audience: "chosen", readers: [bree.id], body: doc(paragraph(canary())), place: 1 });
    const hidden = [
      await insertSecret(owner, { campaign, page: hers.id, audience: "dms", body: doc(paragraph(canary())), place: 2 }),
      await insertSecret(owner, { campaign, page: hers.id, audience: "chosen", readers: [corin.id], body: doc(paragraph(canary())), place: 3 }),
    ];
    const told = await save(bree, campaign, hers.id, newSave(0, doc(paragraph("b"))));
    assert.deepEqual([told.statusCode, told.json()], [409, { error: "page_changed", bodyRev: 1, secrets: [party, forBree].sort() }]);
    for (const id of hidden) assert.ok(!told.body.includes(id), "an ID she cannot read is in the answer");
    await owner.query("delete from page_secrets where page_id = $1 and id = any($2::uuid[])", [hers.id, [party, forBree]]);
    const none = await save(bree, campaign, hers.id, newSave(0, doc(paragraph("c"))));
    assert.deepEqual([none.statusCode, none.json()], [409, { error: "page_changed", bodyRev: 1, secrets: [] }]);
    assert.equal((await storedSecrets(hers.id)).length, 2, "a refused save changes nothing");
  });

  test("a save names up to 200 deletions, an ID the page does not store ignored, and 201 is refused before anything is read", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const stored = Array.from({ length: 100 }, () => randomUUID());
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), ...stored.map((id) => secret(id, paragraph("x"))))))).statusCode, 200);
    // As a page's last edits behind a save whose answer has not come name the deletions either of its outcomes leaves.
    const never = Array.from({ length: 100 }, () => randomUUID());
    const over = await save(dm, campaign, page.id, newSave(1, doc(paragraph("b")), { deleted: [...stored, ...never, randomUUID()] }));
    assert.deepEqual([over.statusCode, over.json()], [400, { error: "invalid_body", field: "deleted" }]);
    assert.equal((await storedPage(page.id)).body_rev, 1);
    const res = await save(dm, campaign, page.id, newSave(1, doc(paragraph("b")), { deleted: [...stored, ...never] }));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(await storedSecrets(page.id), []);
    await anchorsHold(page.id);
  });

  test("every anchor is written at each save of a page that holds or held a secret, and no save stores a Yjs state (D-261225-6)", async () => {
    const { dm, campaign } = await table();
    const plain = await made(dm, campaign);
    assert.equal((await save(dm, campaign, plain.id, newSave(0, doc(paragraph("plain"))))).statusCode, 200);
    assert.equal((await storedPage(plain.id)).body_ydoc, null);
    const page = await made(dm, campaign);
    const s = randomUUID();
    const steps = [
      doc(paragraph("a"), secret(s, paragraph("x")), paragraph("b")),
      doc(paragraph("new"), paragraph("a"), secret(s, paragraph("x")), paragraph("b")),
      doc(secret(s, paragraph("x")), paragraph("a")),
      doc(paragraph("a"), paragraph("b"), paragraph("c"), secret(s, paragraph("x"))),
    ];
    for (const [i, d] of steps.entries()) {
      assert.equal((await save(dm, campaign, page.id, newSave(i, d))).statusCode, 200);
      await anchorsHold(page.id);
    }
    assert.equal((await save(dm, campaign, page.id, newSave(steps.length, doc(paragraph("only")), { deleted: [s] }))).statusCode, 200);
    await anchorsHold(page.id);
  });

  test("a save sets to null the state and struct counts of each document whose stored JSON it changes, with a new history, and keeps those of each it leaves equal, the body after a change to a secret alone and a secret sent unchanged among them, with every anchor built in a kept body state (docs/design/m5-coediting.md, section 1, D-261225-6)", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [sent, same, kept] = [randomUUID(), randomUUID(), randomUUID()];
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), secret(sent, paragraph("one")), secret(same, paragraph("three")), secret(kept, paragraph("two")))))).statusCode, 200);
    await plantStates(page.id, [sent, same, kept]);
    const bodyBefore = await bodyState(page.id);
    const [sentBefore, sameBefore, keptBefore] = [await secretState(page.id, sent), await secretState(page.id, same), await secretState(page.id, kept)];
    assert.ok(bodyBefore.body_ydoc !== null && sameBefore.ydoc !== null && keptBefore.ydoc !== null);
    const touched = (await storedPage(page.id)).updated_at;

    // The public body and one sent secret stay equal, the other sent secret changes, and the kept one is left out.
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), secret(sent, paragraph("one, changed")), secret(same, paragraph("three")))))).statusCode, 200);
    assert.deepEqual(await bodyState(page.id), bodyBefore, "the body, whose JSON stayed, keeps its state, history and counts");
    assert.equal((await storedPage(page.id)).updated_at.getTime(), touched.getTime(), "and its time");
    changed(await secretState(page.id, sent), sentBefore.ydoc_id, "a secret whose JSON changed loses its own");
    assert.deepEqual(await secretState(page.id, same), sameBefore, "one sent unchanged keeps its own");
    assert.deepEqual(await secretState(page.id, kept), keptBefore, "and so does one the document left out");
    // The planted body state was built as another client than a save's build, so an anchor resolves there only if it
    // was made in that state.
    await anchorsHold(page.id);

    assert.equal((await save(dm, campaign, page.id, newSave(2, doc(paragraph("a, changed"), secret(same, paragraph("three")))))).statusCode, 200);
    changed(await bodyState(page.id), bodyBefore.ydoc_id, "a body whose JSON changed loses its state and counts");
    assert.deepEqual(await secretState(page.id, same), sameBefore, "while a secret whose JSON stayed keeps its own");
    await anchorsHold(page.id);
  });

  test("a kept secret whose handle a new secret takes is renewed, and its state, history and counts go with its old JSON while another kept secret and the body keep theirs (STORED-DOCS-OPUS-4)", async () => {
    const { dm, campaign } = await table();
    const target = await made(dm, campaign);
    const page = await made(dm, campaign);
    const [held, other, taker] = [randomUUID(), randomUUID(), randomUUID()];
    const h = randomUUID();
    const first = doc(paragraph("a"), secret(held, { type: "paragraph", content: [{ type: "text", text: "Met " }, mention(h, "them")] }), secret(other, paragraph("two")));
    assert.equal((await save(dm, campaign, page.id, newSave(0, first, { newLinks: { [h]: target.id } }))).statusCode, 200);
    await plantStates(page.id, [held, other]);
    const [bodyBefore, otherBefore, heldBefore] = [await bodyState(page.id), await secretState(page.id, other), await secretState(page.id, held)];

    // A new secret holds the kept one's handle, so the save renews the handle in the kept one's body.
    const res = await save(dm, campaign, page.id, newSave(1, doc(paragraph("a"), secret(taker, { type: "paragraph", content: [{ type: "text", text: "Saw " }, mention(h, "them")] }))));
    assert.equal(res.statusCode, 200, res.body);
    const heldBody = JSON.stringify((await storedSecrets(page.id)).find((s) => s.id === held)?.body);
    assert.ok(!heldBody.includes(h), "the kept secret's handle was renewed");
    changed(await secretState(page.id, held), heldBefore.ydoc_id, "so its state goes with its old JSON");
    assert.deepEqual(await secretState(page.id, other), otherBefore, "another kept secret keeps its own");
    assert.deepEqual(await bodyState(page.id), bodyBefore, "and so does the body, whose JSON stayed");
    await anchorsHold(page.id);
  });

  test("a save that leaves the body equal keeps each stored anchor whose at stays and that still resolves to it in the kept state, one a room left on a deleted block included, so a Player's view of a secret it reads stays byte for byte, and makes a new one for a secret put in or moved and for one whose anchor resolves elsewhere (DOCSTORE-SOL-04, STORED-DOCS-OPUS-7)", async () => {
    const { dm, bree, campaign } = await table();
    const page = await made(dm, campaign);
    const [shared, hidden, moved, stray, added] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const [harbor, docks, gate] = [paragraph("Harbor"), paragraph("Docks"), paragraph("Gate")];
    const first = doc(harbor, secret(moved, paragraph("moves")), docks, secret(shared, paragraph("for the party")), secret(hidden, paragraph("for the DMs")), gate, secret(stray, paragraph("strays")));
    assert.equal((await save(dm, campaign, page.id, newSave(0, first))).statusCode, 200);
    await setAudience(page.id, "party");
    await owner.query("update page_secrets set audience = 'party', readers = '{}' where id = $1", [shared]);

    // The body's state as a room leaves it: built as another client, its middle block deleted and typed again. The
    // shared secret's anchor stays on the deleted block, where it resolves to 2 as a new one on the live block does.
    const ydoc = new Y.Doc();
    ydoc.clientID = 7;
    const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
    prosemirrorJSONToYXmlFragment(editorSchema, doc(harbor, docks, gate), fragment);
    const onDeleted = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment, 2, -1));
    const elsewhere = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment, 1, -1));
    fragment.delete(1, 1);
    const typed = new Y.XmlElement("paragraph");
    typed.insert(0, [new Y.XmlText("Docks")]);
    fragment.insert(1, [typed]);
    const state = Y.encodeStateAsUpdate(ydoc);
    ydoc.destroy();
    assert.equal(anchorIndex(state, onDeleted), 2);
    assert.notDeepEqual(anchorsInState(state, [{ id: shared, at: 2 }]).get(shared), onDeleted, "a new anchor at 2 has other bytes");
    await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page.id, Buffer.from(state), randomUUID(), structCount(state)]);
    await owner.query("update page_secrets set anchor = $2 where id = $1", [shared, Buffer.from(onDeleted)]);
    await owner.query("update page_secrets set anchor = $2 where id = $1", [stray, Buffer.from(elsewhere)]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page.id]);
    const viewOf = () => withScope(pool, { account: bree.id, campaign }, (tx) => projectLive(tx, campaign, [page.id]));
    const [viewBefore, readBefore, bodyBefore] = [await viewOf(), await read(bree, campaign, page.id), await bodyState(page.id)];
    assert.deepEqual(viewBefore.get(page.id)?.secrets, [{ id: shared, anchor: Buffer.from(onDeleted).toString("base64") }]);

    // The DMs' save: a hidden secret put in before the shared one at its index, with new text, a secret added, one
    // moved to the end, and the stray one left at its index, the public body equal.
    const second = doc(harbor, secret(added, paragraph("new")), docks, secret(hidden, paragraph("for the DMs, changed")), secret(shared, paragraph("for the party")), gate, secret(moved, paragraph("moves")), secret(stray, paragraph("strays")));
    assert.equal((await save(dm, campaign, page.id, newSave(1, second))).statusCode, 200);
    assert.deepEqual(await bodyState(page.id), bodyBefore, "the body keeps its state");
    const after = new Map((await storedSecrets(page.id)).map((row) => [row.id, row]));
    assert.deepEqual(new Uint8Array(after.get(shared)!.anchor), onDeleted, "the shared secret keeps its anchor bytes");
    assert.deepEqual(await viewOf(), viewBefore, "so the Player's live view is as it was");
    assert.deepEqual(await read(bree, campaign, page.id), readBefore, "and so is the Player's read");
    assert.notDeepEqual(new Uint8Array(after.get(stray)!.anchor), elsewhere, "an anchor that resolved elsewhere is made again");
    assert.deepEqual([after.get(moved)!.at, after.get(stray)!.at, after.get(added)!.at], [3, 3, 1]);
    // Each anchor, the moved, added and stray ones' new ones included, resolves to its at in the kept state.
    await anchorsHold(page.id);
  });

  test("a save that leaves the body equal over a state marked −1, one whose bytes apply included, or over a counted one whose bytes do not apply answers 200, keeps it for a room's load to build again, and makes every anchor in a build of the body (STORED-DOCS-OPUS-10)", async () => {
    const { dm, campaign } = await table();
    const unbuilt = (body: unknown, clientId: number) => {
      const ydoc = new Y.Doc();
      ydoc.clientID = clientId;
      prosemirrorJSONToYXmlFragment(editorSchema, body, ydoc.getXmlFragment(BODY_FRAGMENT));
      const state = Buffer.from(Y.encodeStateAsUpdate(ydoc));
      ydoc.destroy();
      return state;
    };
    const body = doc(paragraph("Harbor"), paragraph("Docks"));
    // Bytes that apply but count −1 are never read, and bytes counted that do not apply are left for the build.
    for (const [name, state, structs] of [
      ["marked −1", unbuilt(body, 7), -1],
      ["counted and not applying", Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]), 5],
    ] as const) {
      const page = await made(dm, campaign);
      const [s, t] = [randomUUID(), randomUUID()];
      assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("Harbor"), secret(s, paragraph("one")), paragraph("Docks"), secret(t, paragraph("two")))))).statusCode, 200);
      await owner.query("update pages set body_ydoc = $2, ydoc_structs = $3 where id = $1", [page.id, state, structs]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page.id]);
      const before = await bodyState(page.id);
      const res = await save(dm, campaign, page.id, newSave(1, doc(paragraph("Harbor"), secret(s, paragraph("one, changed")), paragraph("Docks"), secret(t, paragraph("two")))));
      assert.equal(res.statusCode, 200, `${name}: ${res.body}`);
      assert.deepEqual(await bodyState(page.id), before, `${name}: the body keeps the state for a room's load`);
      const built = buildAnchors(body as BodyJson, []).state;
      for (const row of await storedSecrets(page.id)) assert.equal(anchorIndex(built, row.anchor), row.at, `${name}: secret ${row.id}'s anchor resolves in a build of the body`);
    }
  });

  test("on a short disk a save that leaves the page's bytes equal is taken and one byte more is refused, with the body kept or changed, and a kept body state, a kept secret's state, one sent unchanged, a renewed one's, a changed one's, a deleted one's and the deleted IDs all counted as the save leaves them (STORED-DOCS-OPUS-4, STORED-DOCS-OPUS-10)", async () => {
    const { dm, campaign } = await table();
    const target = await made(dm, campaign);
    const [held, other, same, gone, changed, taker] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const h = randomUUID();
    const said = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }, mention(h, "them")] });
    /** A page in the same state each time: five secrets with states, a body state and two deleted IDs. */
    async function planted(): Promise<string> {
      const page = await made(dm, campaign);
      const first = doc(paragraph("a"), secret(held, said("Met ")), secret(other, paragraph("two")), secret(same, paragraph("three")), secret(gone, paragraph("gone")), secret(changed, paragraph("y".repeat(2_000))));
      assert.equal((await save(dm, campaign, page.id, newSave(0, first, { newLinks: { [h]: target.id } }))).statusCode, 200);
      await owner.query("insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) values ($1, $2, $3, 1), ($1, $2, $4, 1)", [campaign, page.id, randomUUID(), randomUUID()]);
      await plantStates(page.id, [held, other, same, gone, changed]);
      return page.id;
    }
    const bytes = async (page: string) => (await owner.query<{ text_bytes: number; counted: number }>("select text_bytes, hoard_page_bytes(id) as counted from pages where id = $1", [page])).rows[0]!;
    // The stamps a save's deletions write count in the page's bytes and never refuse it (B4-FABLE-18).
    const stamped = async (page: string) => STAMP_BYTES * Number((await owner.query<{ n: string }>("select count(*) as n from secret_stamps where page_id = $1", [page])).rows[0]!.n);

    for (const body of ["a", "b"]) {
      // The save keeps the body or changes it, renews the held secret's handle in the new one, sends one secret
      // unchanged, changes one, deletes one and leaves one out, its changed secret's text `length` bytes long, where it
      // was 2,000, so some length leaves the page's bytes equal.
      const second = (length: number) =>
        newSave(1, doc(paragraph(body), secret(same, paragraph("three")), secret(changed, paragraph("x".repeat(length))), secret(taker, said("Saw "))), { deleted: [gone] });
      const measured = await planted();
      const before = await bytes(measured);
      assert.equal(before.text_bytes, before.counted);
      assert.equal(await stamped(measured), 0);
      const START = 4_000;
      assert.equal((await save(dm, campaign, measured, second(START))).statusCode, 200);
      const stamps = await stamped(measured);
      const grew = (await bytes(measured)).counted - before.text_bytes - stamps;
      const equal = START - grew;
      assert.ok(equal > 0 && equal < 8_000, `body ${body}: a growth of ${grew} bytes`);

      const taken = await planted();
      const takenBefore = await bytes(taken);
      const res = await save(dm, campaign, taken, second(equal), lowDisk);
      assert.equal(res.statusCode, 200, `body ${body}: ${res.body}`);
      const takenAfter = takenBefore.text_bytes + stamps;
      assert.deepEqual(await bytes(taken), { text_bytes: takenAfter, counted: takenAfter }, `body ${body}: the save left the page's bytes equal but for its stamps`);
      assert.notDeepEqual(await secretState(taken, same), NO_STATE, `body ${body}: the secret sent unchanged kept its state`);
      assert.equal((await bodyState(taken)).body_ydoc === null, body !== "a", `body ${body}: the body's state stays only with its JSON`);
      await anchorsHold(taken);

      const refused = await planted();
      const refusedBefore = await bytes(refused);
      const over = await save(dm, campaign, refused, second(equal + 1), lowDisk);
      assert.equal(over.statusCode, 507, `body ${body}: ${over.body}`);
      assert.deepEqual(await bytes(refused), refusedBefore, `body ${body}: and one byte more changed nothing`);
    }
  });

  test("Duplicate stores no body state for its copy, each copied anchor resolving in the body built from its JSON, and no secret's state (docs/design/m5-coediting.md, Appendix J, ROOMS-FABLE-11)", async () => {
    const { dm, campaign } = await table();
    const page = await made(dm, campaign);
    const [s1, s2] = idPair();
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("a"), secret(s1, paragraph("one")), paragraph("b"), secret(s2, paragraph("two")))))).statusCode, 200);
    // The source's history and counts, as a room stores them, which the copy takes none of.
    const sourceState = Buffer.from(buildAnchors((await storedPage(page.id)).body, []).state);
    await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page.id, sourceState, randomUUID(), structCount(sourceState)]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page.id]);
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${page.id}/duplicate`, dm, {});
    assert.equal(res.statusCode, 201, res.body);
    const copy = res.json<{ page: Page }>().page.id;
    const row = await owner.query<{ body: BodyJson; body_ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null }>(
      "select body, body_ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from pages where id = $1",
      [copy],
    );
    const stored = row.rows[0]!;
    assert.deepEqual([stored.body_ydoc, stored.ydoc_structs, stored.ydoc_id, stored.ydoc_build_structs], [null, null, null, null], "a writer's first load builds the body");
    const built = Buffer.from(buildAnchors(stored.body, []).state);
    const secrets = await storedSecrets(copy);
    assert.equal(secrets.length, 2);
    for (const s of secrets) {
      assert.equal(anchorIndex(built, s.anchor), s.at, `secret ${s.id}'s anchor resolves to its at`);
      assert.deepEqual(await secretState(copy, s.id), { ydoc: null, ydoc_id: null, ydoc_structs: null, ydoc_build_structs: null });
    }
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [copy]);
    assert.equal(counted.rows[0]?.ok, true);
  });
});

describe("a secret's time and its order", () => {
  test("a secret's time moves when its body or its index among the public blocks changes, not when another secret comes, goes or moves beside it, and the page's own time moves only with the public body (M4D-ASTRA-07)", async () => {
    const { dm, bree, campaign } = await table();
    const page = await made(dm, campaign);
    const [a, b] = [randomUUID(), randomUUID()];
    assert.equal((await save(dm, campaign, page.id, newSave(0, doc(paragraph("p"), secret(a, paragraph("a")))))).statusCode, 200);
    const timeOf = async (id: string) => (await storedSecrets(page.id)).find((s) => s.id === id)!.updated_at.getTime();
    const t0 = await timeOf(a);
    const page0 = (await storedPage(page.id)).updated_at.getTime();
    // Another secret comes at the same index, before it: its place changes, its time does not.
    assert.equal((await save(dm, campaign, page.id, newSave(1, doc(paragraph("p"), secret(b, paragraph("b")), secret(a, paragraph("a")))))).statusCode, 200);
    assert.equal(await timeOf(a), t0, "a new secret beside it moves nothing of it");
    assert.equal((await storedPage(page.id)).updated_at.getTime(), page0, "nor the page's own time, since the public body is the same");
    // The other goes: nothing moves.
    assert.equal((await save(dm, campaign, page.id, newSave(2, doc(paragraph("p"), secret(a, paragraph("a"))), { deleted: [b] }))).statusCode, 200);
    assert.equal(await timeOf(a), t0);
    // Its body changes: its time moves, the page's does not.
    assert.equal((await save(dm, campaign, page.id, newSave(3, doc(paragraph("p"), secret(a, paragraph("a, changed")))))).statusCode, 200);
    const t1 = await timeOf(a);
    assert.ok(t1 > t0, "its body changed");
    assert.equal((await storedPage(page.id)).updated_at.getTime(), page0);
    // The page's time is the viewer's: the DM's is the secret's, a Player who reads the page and not the secret keeps the page's own.
    await owner.query("update pages set audience = 'party' where id = $1", [page.id]);
    assert.equal((await read(dm, campaign, page.id)).updatedAt, new Date(t1).toISOString(), "the DM reads the secret, so its time is the page's");
    assert.equal((await read(bree, campaign, page.id)).updatedAt, new Date(page0).toISOString(), "Bree reads only the public body");
    // The DM moves it among public blocks: its index changes, and its time moves.
    assert.equal((await save(dm, campaign, page.id, newSave(4, doc(secret(a, paragraph("a, changed")), paragraph("p"))))).statusCode, 200);
    assert.ok((await timeOf(a)) > t1, "its index among the public blocks changed");
    // The public body changes: the page's time moves.
    assert.equal((await save(dm, campaign, page.id, newSave(5, doc(secret(a, paragraph("a, changed")), paragraph("p, changed"))))).statusCode, 200);
    assert.ok((await storedPage(page.id)).updated_at.getTime() > page0);
  });

  test("two secrets a reader reads swapping at one index move that reader's page time, the same swap with one unreadable moves nothing, and a pair no longer at one index loses its row (M4-SEC-12)", async () => {
    const { dm, bree, corin, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const [x, y] = idPair();
    await insertSecret(owner, { campaign, page, id: x, audience: "party", at: 1, place: 0, body: doc(paragraph("x")) });
    await insertSecret(owner, { campaign, page, id: y, audience: "chosen", readers: [bree.id], at: 1, place: 1, body: doc(paragraph("y")) });
    // The DM's own read and save give the stored secrets their state.
    const dmDoc = spliced(await read(dm, campaign, page));
    assert.equal((await save(dm, campaign, page, newSave(0, dmDoc))).statusCode, 200);
    const before = { bree: (await read(bree, campaign, page)).updatedAt, corin: (await read(corin, campaign, page)).updatedAt, dm: (await read(dm, campaign, page)).updatedAt };
    await new Promise((r) => setTimeout(r, 5));
    const swapped = doc(paragraph("p"), secret(y, paragraph("y")), secret(x, paragraph("x")));
    assert.equal((await save(dm, campaign, page, newSave(1, swapped))).statusCode, 200);
    assert.deepEqual((await orderRows(page)).map((r) => [r[0], r[1]]), [[x, y]]);
    const after = { bree: (await read(bree, campaign, page)).updatedAt, corin: (await read(corin, campaign, page)).updatedAt, dm: (await read(dm, campaign, page)).updatedAt };
    assert.ok(after.bree > before.bree, "Bree reads both, so her page time moves");
    assert.equal(after.corin, before.corin, "Corin reads one, so his moves nothing");
    assert.ok(after.dm > before.dm, "the DM reads both");
    // Bree's list by last change follows her time, Corin's does not move the page.
    const listed = async (who: Who) => (await call("GET", `/api/campaigns/${campaign}/pages?type=person&sort=changed`, who)).json<{ pages: PageListRow[] }>().pages.find((p) => p.id === page)?.updatedAt;
    assert.equal(await listed(bree), after.bree);
    assert.equal(await listed(corin), before.corin);
    // An audience change of a secret moves no reader's time (M4-SEC-12), here made as the owner, as the audience route
    // makes one.
    await owner.query("update page_secrets set audience = 'party', readers = '{}' where id = $1", [y]);
    assert.equal((await read(corin, campaign, page)).updatedAt, after.bree, "Corin now reads both, and the swap's time is his");
    // Moving one to another index takes the pair's row away.
    assert.equal((await save(dm, campaign, page, newSave(2, doc(secret(y, paragraph("y")), paragraph("p"), secret(x, paragraph("x")))))).statusCode, 200);
    assert.deepEqual(await orderRows(page), []);
    await anchorsHold(page);
  });
});

describe("links and images per source", () => {
  test("a link inside a secret is a row of that secret, read and listed in Linked from only by its readers, and a handle moves between the body and a secret with its row", async () => {
    const { dm, bree, corin, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const target = await insertPage(owner, { campaign, audience: "party", title: canary("Target") });
    const s = randomUUID();
    const h = randomUUID();
    const inSecret = doc(paragraph("p"), secret(s, { type: "paragraph", content: [{ type: "text", text: "Meet " }, mention(h, "the target")] }));
    assert.equal((await save(dm, campaign, page, newSave(0, inSecret, { newLinks: { [h]: target } }))).statusCode, 200);
    assert.deepEqual((await owner.query("select source_secret from page_links where source_page_id = $1 and id = $2", [page, h])).rows, [{ source_secret: s }]);
    await owner.query("update page_secrets set audience = 'chosen', readers = $2 where id = $1", [s, [bree.id]]);
    const linkedFrom = async (who: Who) => (await call("GET", `/api/campaigns/${campaign}/pages/${target}/linked-from`, who)).json<LinkedFromAnswer>().links.map((l) => l.pageId);
    assert.deepEqual(await linkedFrom(dm), [page]);
    assert.deepEqual(await linkedFrom(bree), [page], "Bree reads the secret, so its link");
    assert.deepEqual(await linkedFrom(corin), [], "Corin reads the page but not the secret, so not its link");
    assert.deepEqual(Object.keys((await read(corin, campaign, page)).links), [], "nor its handle in the link map");
    assert.deepEqual(Object.keys((await read(bree, campaign, page)).links), [h]);
    // The DM drags the paragraph out of the secret: the handle's row is the body's now, the same row.
    const moved = doc(paragraph("p"), { type: "paragraph", content: [{ type: "text", text: "Meet " }, mention(h, "the target")] }, secret(s, paragraph("x")));
    assert.equal((await save(dm, campaign, page, newSave(1, moved))).statusCode, 200);
    assert.deepEqual((await owner.query("select source_secret, detached_at from page_links where source_page_id = $1 and id = $2", [page, h])).rows, [{ source_secret: null, detached_at: null }]);
    assert.deepEqual(await linkedFrom(corin), [page]);
    // And back in, then the secret deleted: the row goes with it, and Undo's new secret with new handles links again (OPUS-19).
    assert.equal((await save(dm, campaign, page, newSave(2, inSecret))).statusCode, 200);
    assert.equal((await save(dm, campaign, page, newSave(3, doc(paragraph("p")), { deleted: [s] }))).statusCode, 200);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [page])).rowCount, 0);
    const [again, h2] = [randomUUID(), randomUUID()];
    const undone = doc(paragraph("p"), secret(again, { type: "paragraph", content: [{ type: "text", text: "Meet " }, mention(h2, "the target")] }));
    assert.equal((await save(dm, campaign, page, newSave(4, undone, { newLinks: { [h2]: target } }))).statusCode, 200);
    assert.deepEqual((await owner.query("select id, source_secret, target_page_id from page_links where source_page_id = $1", [page])).rows, [{ id: h2, source_secret: again, target_page_id: target }]);
    assert.deepEqual(await linkedFrom(dm), [page]);
    assert.deepEqual(await linkedFrom(corin), [], "Undo's secret is only you");
  });

  /** What a reader reads of a page's links: its link map, the target's Linked from sentences, and the page's time for them. */
  async function linksSeen(who: Who, campaign: string, page: string, target: string) {
    const answer = await read(who, campaign, page);
    const from = (await call("GET", `/api/campaigns/${campaign}/pages/${target}/linked-from`, who)).json<LinkedFromAnswer>().links;
    return { links: answer.links, from: from.map((l) => [l.pageId, l.sentence, l.at, l.length]), updatedAt: answer.updatedAt };
  }

  const said = (text: string, link: string) => ({ type: "paragraph", content: [{ type: "text", text: `${text} ` }, mention(link, "the target")] });

  test("a save that copies a public link's handle into an earlier secret leaves the row the public body's: a Player's link map, Linked from and page time stay as they were", async () => {
    const { dm, bree, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const target = await insertPage(owner, { campaign, audience: "party", title: canary("Target") });
    const h = randomUUID();
    const publicOnly = doc(paragraph("p"), said("The guards answer to", h));
    assert.equal((await save(dm, campaign, page, newSave(0, publicOnly, { newLinks: { [h]: target } }))).statusCode, 200);
    const before = await linksSeen(bree, campaign, page, target);
    assert.deepEqual(Object.keys(before.links), [h]);
    // A drag copy that kept its handle, or any client: the sentence copied into a secret at index 0, before the public one.
    const s = randomUUID();
    const copied = doc(secret(s, said("In secret, the guards answer to", h)), paragraph("p"), said("The guards answer to", h));
    assert.equal((await save(dm, campaign, page, newSave(1, copied))).statusCode, 200);
    assert.deepEqual((await owner.query("select source_secret from page_links where source_page_id = $1 and id = $2", [page, h])).rows, [{ source_secret: null }]);
    assert.deepEqual(await linksSeen(bree, campaign, page, target), before);
    await anchorsHold(page);
  });

  test("a save whose public body holds a kept secret's handle takes the row back for the public body: a Player's link map, Linked from and page time are as before the secret took it", async () => {
    const { dm, bree, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const target = await insertPage(owner, { campaign, audience: "party", title: canary("Target") });
    const h = randomUUID();
    const publicOnly = doc(paragraph("p"), said("The guards answer to", h));
    assert.equal((await save(dm, campaign, page, newSave(0, publicOnly, { newLinks: { [h]: target } }))).statusCode, 200);
    const before = await linksSeen(bree, campaign, page, target);
    // A stored state in which a secret took the row, as the first-in-document-order rule left it: the secret at index 0,
    // the row its own with its sentence.
    const k = await insertSecret(owner, { campaign, page, at: 0, body: doc(said("In secret, the guards answer to", h)) });
    await owner.query("update page_links set source_secret = $3, sentence = 'In secret, the guards answer to the target', sentence_at = 32, sentence_len = 10 where source_page_id = $1 and id = $2", [page, h, k]);
    assert.deepEqual(Object.keys((await read(bree, campaign, page)).links), [], "the setup hides the public link from Bree");
    // A tab whose document never held the secret saves the same public body: the secret is kept, and the public body holds h.
    assert.equal((await save(dm, campaign, page, newSave(1, publicOnly))).statusCode, 200);
    assert.deepEqual((await owner.query("select source_secret from page_links where source_page_id = $1 and id = $2", [page, h])).rows, [{ source_secret: null }]);
    assert.deepEqual((await storedSecrets(page)).map((x) => x.id), [k], "the secret stays");
    assert.deepEqual(await linksSeen(bree, campaign, page, target), before);
  });

  test("an image inside a secret is a use of that secret, listed and served to its readers alone, moves between sources as no new image, and the 100 images count across the whole document", async () => {
    const { dm, bree, corin, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const [pic, other] = [await insertImage(owner, { campaign }), await insertImage(owner, { campaign })];
    const s = randomUUID();
    assert.equal((await save(dm, campaign, page, newSave(0, doc(paragraph("p"), image(other), secret(s, image(pic)))))).statusCode, 200);
    assert.deepEqual(
      (await owner.query("select source_secret, asset_id from asset_uses where page_id = $1 order by asset_id", [page])).rows.map((r: { source_secret: string | null; asset_id: string }) => [r.source_secret, r.asset_id]).sort(),
      [
        [null, other],
        [s, pic],
      ].sort(),
    );
    await owner.query("update page_secrets set audience = 'chosen', readers = $2 where id = $1", [s, [bree.id]]);
    const imagesOf = async (who: Who) => (await read(who, campaign, page)).images.map((i) => i.id).sort();
    assert.deepEqual(await imagesOf(bree), [pic, other].sort());
    assert.deepEqual(await imagesOf(corin), [other]);
    const serves = (who: Who, id: string) => withScope(pool, { account: who.id, campaign }, (tx) => projectImage(tx, campaign, id));
    assert.notEqual(await serves(bree, pic), null, "Bree reads the image inside the secret she reads");
    assert.equal(await serves(corin, pic), null, "Corin reads none of it");
    assert.notEqual(await serves(corin, other), null);
    // The same image in the body and the secret is two uses, listed once.
    assert.equal((await save(dm, campaign, page, newSave(1, doc(paragraph("p"), image(pic), secret(s, image(pic)))))).statusCode, 200);
    assert.deepEqual(await imagesOf(bree), [pic]);
    assert.equal((await owner.query<{ uses: number }>("select uses from assets where id = $1", [pic])).rows[0]?.uses, 2);
    // 100 images across the whole document.
    const many = await Promise.all(Array.from({ length: 51 }, () => insertImage(owner, { campaign })));
    const over = await save(dm, campaign, page, newSave(2, doc(...many.slice(0, 50).map(image), secret(s, ...many.slice(50).map(image), ...many.slice(0, 50).map(image)))));
    assert.deepEqual([over.statusCode, over.json()], [400, { error: "invalid_body", field: "doc" }]);
  });

  test("at the 500 detached rows, a save that detaches one more and deletes a secret with detached rows of its own keeps every other detached row, since the deleted secret's go with it", async () => {
    const { dm, campaign } = await table();
    const target = await insertPage(owner, { campaign, audience: "party", title: canary("Target") });
    const h = randomUUID();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p"), { type: "paragraph", content: [mention(h, "the target")] }) });
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 'the target', 0, 10)", [page, h, campaign, target]);
    const d = await insertSecret(owner, { campaign, page, at: 2, body: doc(paragraph("gone")) });
    // 497 detached rows of the public body, the oldest first, and 3 newer ones of the secret the save deletes: 500.
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       select $1, gen_random_uuid(), $2, 'body', case when i > 497 then $3::uuid end, $4, '', 0, 0, now() - make_interval(mins => 1000 - i) from generate_series(1, 500) as i`,
      [page, campaign, d, target],
    );
    const oldest = (await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 and detached_at is not null order by detached_at limit 1", [page])).rows[0]!.id;
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
    assert.equal((await save(dm, campaign, page, newSave(0, doc(paragraph("p")), { deleted: [d] }))).statusCode, 200);
    const detached = await owner.query<{ id: string }>("select id from page_links where source_page_id = $1 and detached_at is not null", [page]);
    assert.equal(detached.rowCount, 498, "497 kept, and the one this save detached");
    assert.ok(detached.rows.some((r) => r.id === oldest), "the oldest public row stays");
    assert.ok(detached.rows.some((r) => r.id === h));
  });

  test("one image in the public body on both sides of a secret is one use of the public body, stored once and counted once, so a save that changes nothing meets no free-disk stop", async () => {
    const { dm, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("p")) });
    const pic = await insertImage(owner, { campaign });
    const s = randomUUID();
    const both = doc(image(pic), secret(s, paragraph("x")), image(pic));
    assert.equal((await save(dm, campaign, page, newSave(0, both))).statusCode, 200);
    const uses = async () => (await owner.query("select source_secret, asset_id from asset_uses where page_id = $1 and part = 'body'", [page])).rows;
    assert.deepEqual(await uses(), [{ source_secret: null, asset_id: pic }]);
    assert.equal((await owner.query<{ uses: number }>("select uses from assets where id = $1", [pic])).rows[0]?.uses, 1);
    // The page stores that use now, and the same document again on a short disk does not grow the page.
    const again = await save(dm, campaign, page, newSave(1, both), lowDisk);
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(await uses(), [{ source_secret: null, asset_id: pic }]);
    await anchorsHold(page);
  });

  test("a hover preview takes its excerpt from the viewer's own document, the secrets they read spliced in", async () => {
    const { dm, corin, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: doc(paragraph("Public start."), paragraph("Public end.")) });
    const hidden = canary("Hidden");
    await insertSecret(owner, { campaign, page, at: 1, body: doc(paragraph(hidden)) });
    await insertSecret(owner, { campaign, page, at: 1, place: 1, audience: "party", body: doc(paragraph("Revealed.")) });
    const excerpt = async (who: Who) => (await call("GET", `/api/campaigns/${campaign}/pages/${page}/preview`, who)).json<{ preview: PagePreview }>().preview.excerpt;
    assert.equal(await excerpt(dm), `Public start. ${hidden} Revealed. Public end.`);
    assert.equal(await excerpt(corin), "Public start. Revealed. Public end.");
  });
});

describe("a page's link sentences, each its own", () => {
  /**
   * Four secrets at index 0 whose 460 mentions each stand in a sentence
   * past 256 bytes, more than milestone 3's 128 KiB allowance held whole,
   * and a public paragraph after them linking the same target, with each
   * handle's target for newLinks.
   */
  function fullOfSecrets(target: string) {
    // 150 code points each side, so each sentence is cut around its mention and each secret keeps within its 64 KiB.
    const long = "word ".repeat(30);
    const handles = Array.from({ length: 460 }, () => randomUUID());
    const said = (h: string) => ({ type: "paragraph", content: [{ type: "text", text: long }, mention(h, "the target"), { type: "text", text: ` ${long}` }] });
    const ids = Array.from({ length: 4 }, () => randomUUID());
    const publicHandle = randomUUID();
    const body = doc(...ids.map((id, i) => secret(id, ...handles.slice(i * 115, (i + 1) * 115).map(said))), { type: "paragraph", content: [{ type: "text", text: "The guards answer to " }, mention(publicHandle, "the target"), { type: "text", text: "." }] });
    const newLinks = Object.fromEntries([...handles, publicHandle].map((h) => [h, target]));
    return { body, newLinks, publicHandle };
  }

  const sentences = async (page: string) =>
    (await owner.query<{ id: string; sentence: string; sentence_at: number; sentence_len: number; sentence_marks: unknown }>("select id, sentence, sentence_at, sentence_len, sentence_marks from page_links where source_page_id = $1 and source_secret is not null order by id", [page])).rows;

  test("460 mentions in four secrets each keep a sentence of their own within 256 bytes, the public sentence after them and a field entry written later keep theirs whole, a field write changes no secret's sentence, and the page's sentences stay within 128 KiB", async () => {
    const { dm, bree, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", type: "person", body: doc(paragraph("p")) });
    const title = canary("Target");
    const target = await insertPage(owner, { campaign, audience: "party", title });
    const place = await insertPage(owner, { campaign, audience: "party", type: "place", title: "Saltmere" });
    const { body, newLinks, publicHandle } = fullOfSecrets(target);
    assert.equal((await save(dm, campaign, page, newSave(0, body, { newLinks }))).statusCode, 200);
    // Each mention's words are the server's label, its target's title (D-261206-46).
    const from = (await call("GET", `/api/campaigns/${campaign}/pages/${target}/linked-from`, bree)).json<LinkedFromAnswer>().links;
    assert.deepEqual(from.map((l) => [l.pageId, l.sentence]), [[page, `The guards answer to ${title}.`]], "Bree's Linked from shows the public sentence whole");
    assert.equal((await owner.query("select sentence from page_links where id = $1", [publicHandle])).rows[0]?.sentence, `The guards answer to ${title}.`);
    const stored = await sentences(page);
    assert.equal(stored.length, 460);
    for (const s of stored) {
      assert.ok(Buffer.byteLength(s.sentence) <= SENTENCE_MAX_BYTES, `${Buffer.byteLength(s.sentence)} bytes`);
      assert.equal(s.sentence.slice(s.sentence_at, s.sentence_at + s.sentence_len), title, "every mention keeps its own words, the last ones too");
    }
    const total = async () => (await owner.query<{ n: number }>("select coalesce(sum(octet_length(sentence)), 0)::int as n from page_links where source_page_id = $1", [page])).rows[0]!.n;
    assert.ok((await total()) <= 128 * 1024, "the page's sentences keep within 128 KiB by each row's own bound");
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${page}/properties`, dm, { fields: { location: [{ pageId: place }] } });
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual((await owner.query("select sentence from page_links where source_page_id = $1 and source_part = 'location'", [page])).rows, [{ sentence: "Location: Saltmere" }]);
    const placeFrom = (await call("GET", `/api/campaigns/${campaign}/pages/${place}/linked-from`, bree)).json<LinkedFromAnswer>().links;
    assert.deepEqual(placeFrom.map((l) => [l.pageId, l.sentence]), [[page, "Location: Saltmere"]], "Bree's Linked from shows the field's sentence whole");
    assert.deepEqual(await sentences(page), stored, "no secret's sentence moved for the field");
    assert.ok((await total()) <= 128 * 1024);
    const counted = await owner.query<{ ok: boolean }>("select text_bytes = hoard_page_bytes(id) as ok from pages where id = $1", [page]);
    assert.equal(counted.rows[0]?.ok, true, "the page counts its sentences as they are");
  });
});
