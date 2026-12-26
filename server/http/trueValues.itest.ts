import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { BODY_MAX_BYTES, byteLength, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, type BodyJson } from "#shared/editor/check.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { NAMES_HIDE_PER_HOUR, nameKeys, PAGE_SESSION_HEADER, PROPERTIES_REQUEST_MAX_BYTES, type LinkedFromAnswer, type MatchAnswer, type Page, type PageListRow, type PagePreview, type PageProperties } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { asShown } from "../fixtures/asShown.ts";
import { freshIp, insertAccount, insertImage, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { projectLabels } from "../pages/project.ts";
import { anchorIndex, buildAnchors } from "../pages/secrets.ts";
import { structCount } from "../pages/structs.ts";
import { LogCapture } from "../testing.ts";

/**
 * Aliases, values only the DMs see and names in text
 * (docs/design/m4-audiences.md, sections 5.10 and 5.11, section 12's True
 * values and Names in text rows, D-261206-35, D-261206-43, D-261206-46,
 * D-261206-47, D-261206-49): every title, Status mark, Other name and
 * field value in an answer is its viewer's, a real name and a hidden
 * Other name never match for anyone who reads the alias, labels are the
 * server's on every save, a write that hides a name rewrites every label
 * that links to the page in the same transaction and is refused whole at
 * a limit, and each mention, entry, excerpt and sentence reads as its
 * viewer's title. Every request runs as the app's role, and only rows no
 * route writes yet are seeded as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** The app on a disk short of space, where a write that grows a page meets the free-disk stop. */
let lowDisk: FastifyInstance;
/** The app with the DMs' budget at its least, 1 MiB, which a test fills. */
let tight: FastifyInstance;
const TIGHT = 1_048_576;
const log = new LogCapture();
const canaries: string[] = [];
const openers: Array<() => void> = [];

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  lowDisk = await buildApp({ config: config(), pool, log, dist: null, measureDisk: async () => ({ bavail: 1_048_576, bsize: 1_024 }) });
  tight = await buildApp({ config: config({ PAGE_BYTES_DMS: String(TIGHT) }), pool, log, dist: null });
});

after(async () => {
  for (const open of openers) open();
  for (const a of [app, lowDisk, tight]) await a?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName: `Canary ${randomUUID().slice(0, 8)}` });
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

/** A table: a DM and a co-DM, Bree and Corin as Players, Vale as a Viewer. */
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

/** A name only the DMs read, which no answer to anyone else and no log line may hold. */
function canary(prefix: string): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}) };
  return on.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

async function made(who: Who, campaign: string, title: string, type = "person"): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type, title });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

async function read(who: Who, campaign: string, page: string): Promise<Page> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ page: Page }>().page;
}

/** A type's list as `who` reads it, or as a DM's preview of `as` does, by page. */
async function rowsOf(who: Who, campaign: string, as?: string): Promise<Map<string, PageListRow>> {
  const res = await app.inject({
    method: "GET",
    url: `/api/campaigns/${campaign}/pages?type=person&sort=name`,
    remoteAddress: freshIp(),
    headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session, ...(as === undefined ? {} : { [PREVIEW_HEADER]: as }) },
  });
  assert.equal(res.statusCode, 200, res.body);
  return new Map(res.json<{ pages: PageListRow[] }>().pages.map((row) => [row.id, row]));
}

const properties = (who: Who, campaign: string, page: string, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/properties`, who, body, on);

async function written(who: Who, campaign: string, page: string, body: unknown, on: FastifyInstance = app): Promise<PageProperties> {
  const res = await properties(who, campaign, page, body, on);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ properties: PageProperties }>().properties;
}

/** **Remove alias** as a DM's screen sends it, with the real name it shows. */
async function unaliased(who: Who, campaign: string, page: string): Promise<object> {
  return asShown(await read(who, campaign, page), { alias: null });
}

async function share(dm: Who, campaign: string, page: string): Promise<void> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages/${page}/audience`, dm, { audience: "party" });
  assert.equal(res.statusCode, 200, res.body);
}

type Save = { baseRev: number; saveId: string; doc: unknown; newLinks?: Record<string, string> };
const newSave = (baseRev: number, doc: unknown, newLinks: Record<string, string> = {}): Save => ({ baseRev, saveId: randomUUID(), doc, newLinks });
const save = (who: Who, campaign: string, page: string, input: Save, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, input, on);

async function saved(who: Who, campaign: string, page: string, input: Save): Promise<void> {
  const res = await save(who, campaign, page, input);
  assert.equal(res.statusCode, 200, res.body);
}

const text = (t: string, marks?: unknown[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const pageLink = (link: string) => [{ type: "pageLink", attrs: { link } }];
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const secret = (id: string, ...blocks: unknown[]) => ({ type: "secret", attrs: { id }, content: blocks });
const doc = (...content: unknown[]) => ({ type: "doc", content });

async function match(who: Who, campaign: string, q: string): Promise<MatchAnswer["pages"]> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages/match`, who, { q });
  assert.equal(res.statusCode, 200, res.body);
  return res.json<MatchAnswer>().pages;
}

async function listed(who: Who, campaign: string, type = "person"): Promise<PageListRow[]> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages?type=${type}&sort=name`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ pages: PageListRow[] }>().pages;
}

async function linkedFrom(who: Who, campaign: string, page: string): Promise<LinkedFromAnswer["links"]> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}/linked-from`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<LinkedFromAnswer>().links;
}

async function preview(who: Who, campaign: string, page: string): Promise<PagePreview> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${page}/preview`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ preview: PagePreview }>().preview;
}

/** Each sentence's own words, the text its row's link stands for, as its reader reads them. */
const ownWords = (links: LinkedFromAnswer["links"]) => links.map((l) => l.sentence.slice(l.at, l.at + l.length));

/** The link rows of a page as the owner reads them, by handle. */
async function rows(page: string) {
  const { rows: found } = await owner.query<{ id: string; source_part: string; target_page_id: string | null; label: string | null; sentence: string; sentence_marks: Array<[string, number, number]> | null; detached: boolean }>(
    "select id, source_part, target_page_id, label, sentence, sentence_marks, detached_at is not null as detached from page_links where source_page_id = $1 order by id",
    [page],
  );
  return found;
}

async function stored(page: string) {
  const { rows: found } = await owner.query<{ title: string; body: unknown; body_rev: number; body_ydoc: Buffer | null; updated_at: Date; text_bytes: number }>(
    "select title, body, body_rev, body_ydoc, updated_at, text_bytes from pages where id = $1",
    [page],
  );
  assert.ok(found[0]);
  return found[0];
}

async function storedSecrets(page: string) {
  const { rows: found } = await owner.query<{ id: string; at: number; body: unknown; anchor: Buffer; updated_at: Date }>("select id, at, body, anchor, updated_at from page_secrets where page_id = $1 order by at, place", [page]);
  return found;
}

/** That every page of a campaign counts what `hoard_page_bytes()` gives it. */
async function bytesHold(campaign: string): Promise<void> {
  const { rows: found } = await owner.query<{ id: string; ok: boolean }>("select id, text_bytes = hoard_page_bytes(id) as ok from pages where campaign_id = $1", [campaign]);
  for (const row of found) assert.ok(row.ok, `page ${row.id} counts its bytes`);
}

/** Every mention's text and every typed link's text in a document, in order, with its kind. */
function names(node: unknown): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const walk = (n: unknown): void => {
    if (typeof n !== "object" || n === null) return;
    const value = n as { type?: string; text?: string; attrs?: { text?: string }; marks?: Array<{ type: string }>; content?: unknown[] };
    if (value.type === "pageMention") out.push(["mention", value.attrs?.text ?? ""]);
    if (value.type === "text" && value.marks?.some((m) => m.type === "pageLink")) out.push(["typed", value.text ?? ""]);
    for (const child of value.content ?? []) walk(child);
  };
  walk(node);
  return out;
}

/** That each secret's anchor resolves to its `at` (M4-SEC-11) in the state a build of the stored public body makes, as a save stores none (D-261225-6). */
async function anchorsHold(page: string): Promise<void> {
  const p = await stored(page);
  const state = buildAnchors(p.body as BodyJson, []).state;
  for (const s of await storedSecrets(page)) assert.equal(anchorIndex(state, s.anchor), s.at, `secret ${s.id}'s anchor resolves to its at`);
}

/**
 * Gives a page's body and each of its secrets a state, a history and struct
 * counts, as a room stores them (docs/design/m5-coediting.md, section 1),
 * so a test can see a write drop them. Seeded as the owner.
 */
async function roomStored(page: string): Promise<void> {
  const facts = (body: unknown) => {
    const state = Buffer.from(buildAnchors(body as BodyJson, []).state);
    return [state, randomUUID(), structCount(state)];
  };
  await owner.query("update pages set body_ydoc = $2, ydoc_id = $3, ydoc_structs = $4, ydoc_build_structs = $4 where id = $1", [page, ...facts((await stored(page)).body)]);
  for (const s of await storedSecrets(page)) {
    await owner.query("update page_secrets set ydoc = $3, ydoc_id = $4, ydoc_structs = $5, ydoc_build_structs = $5 where page_id = $1 and id = $2", [page, s.id, ...facts(s.body)]);
  }
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page]);
}

/** A page's body's and secrets' states, histories and struct counts, by secret ID, the bytes in hex. */
async function documents(page: string) {
  const body = await owner.query<{ ydoc: string | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null }>(
    "select encode(body_ydoc, 'hex') as ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from pages where id = $1",
    [page],
  );
  const secrets = await owner.query<{ id: string; ydoc: string | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null }>(
    "select id, encode(ydoc, 'hex') as ydoc, ydoc_id, ydoc_structs, ydoc_build_structs from page_secrets where page_id = $1 order by id",
    [page],
  );
  return { body: body.rows[0], secrets: Object.fromEntries(secrets.rows.map(({ id, ...facts }) => [id, facts])) };
}

/** A rewritten document: no state or counts, and a history that is new, which names its new text to a tab holding the old (ROOMS-ASTRA-01). */
const GONE = { ydoc: null, ydoc_id: "new", ydoc_structs: null, ydoc_build_structs: null };

/** A page's documents with each history that is not `before`'s, and not null, read as `new`. */
function newHistories(after: Awaited<ReturnType<typeof documents>>, before: Awaited<ReturnType<typeof documents>> | null) {
  type Row = { ydoc_id: string | null };
  const named = <T extends Row>(row: T, was: Row | undefined): T => ({ ...row, ydoc_id: row.ydoc_id !== null && row.ydoc_id !== was?.ydoc_id ? "new" : row.ydoc_id });
  return {
    body: after.body ? named(after.body, before?.body) : after.body,
    secrets: Object.fromEntries(Object.entries(after.secrets).map(([id, row]) => [id, named(row, before?.secrets[id])])),
  };
}

/**
 * A pool whose connections hold the first statement `match` finds until
 * the test opens the gate, so a test holds a request at a step of its
 * transaction with the locks it took before that step.
 */
function heldAt(match: RegExp): { pool: pg.Pool; reached: Promise<void>; open: () => void } {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let arrived!: () => void;
  const reached = new Promise<void>((resolve) => (arrived = resolve));
  let armed = true;
  openers.push(release);
  const wrap = (client: pg.PoolClient) =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === "query") {
          return async (sql: unknown, values?: unknown[]) => {
            if (armed && typeof sql === "string" && match.test(sql)) {
              armed = false;
              arrived();
              await held;
            }
            return target.query(sql as string, values);
          };
        }
        const value = Reflect.get(target, prop, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const gated = new Proxy(pool, {
    get(target, prop) {
      if (prop === "connect") return async () => wrap(await target.connect());
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { pool: gated, reached, open: release };
}

/** Waits until a backend of this database waits on a lock of `event`, or fails after 5 seconds. */
async function waitingOn(event: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const { rows: found } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = $1", [event]);
    if ((found[0]?.n ?? 0) > 0) return;
    await delay(10);
  }
  throw new Error(`no request waited on a ${event} lock`);
}

/**
 * A party person, its real name a canary, and a party place that mentions
 * it twice, once in its public text and once in a secret only the DMs read.
 */
async function aliased() {
  const t = await table();
  const real = canary("Mira Vell");
  const mira = await made(t.dm, t.campaign, real);
  const docks = await made(t.dm, t.campaign, "The Docks", "place");
  const [a, b, s] = [randomUUID(), randomUUID(), randomUUID()];
  const body = doc(paragraph(text("Ask "), mention(a, real), text(" at dawn.")), secret(s, paragraph(text("Only "), mention(b, real), text(" knows."))));
  await saved(t.dm, t.campaign, docks.id, newSave(0, body, { [a]: mira.id, [b]: mira.id }));
  await roomStored(docks.id);
  await share(t.dm, t.campaign, mira.id);
  await share(t.dm, t.campaign, docks.id);
  return { ...t, real, mira, docks, a, b, s, body };
}

const ALIAS = "The Harbormaster";

describe("an alias", () => {
  test("keeps the title as a real name only the DMs read, and every other reader reads the alias in the page, the list, the link map, the menu, the preview and Linked from, where the real name never matches", async () => {
    const t = await aliased();
    const from = log.lines.length;
    const before = await stored(t.mira.id);
    const answer = await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    assert.equal(answer.title, t.real, "the DM reads the real name");
    assert.deepEqual(answer.values, { alias: ALIAS, fields: {}, parts: [{ part: "title", audience: "dms", readers: [], valueAt: await valueAt(t.mira.id, "title") }], linkedFrom: 1 });
    const after = await stored(t.mira.id);
    assert.equal(after.title, ALIAS, "the page row holds the alias");
    assert.ok(after.updated_at > before.updated_at, "every reader reads a new title");
    const { rows: truth } = await owner.query<{ value: unknown; keys: string[]; audience: string }>("select value, keys, audience from page_true_values where page_id = $1", [t.mira.id]);
    assert.deepEqual(truth.map((r) => [r.value, r.audience]), [[t.real, "dms"]]);
    assert.deepEqual(truth[0]!.keys, nameKeys(t.real), "the real name keeps its keys, for the DMs' menu");
    for (const reader of [t.bree, t.vale]) {
      const page = await read(reader, t.campaign, t.mira.id);
      assert.equal(page.title, ALIAS);
      assert.equal(page.values, undefined, "no reader learns there is more");
      assert.equal((await listed(reader, t.campaign)).find((r) => r.id === t.mira.id)?.title, ALIAS);
      const docks = await read(reader, t.campaign, t.docks.id);
      assert.equal(docks.links[t.a]?.title, ALIAS);
      assert.deepEqual(names(docks.body), [["mention", ALIAS]]);
      assert.deepEqual(await match(reader, t.campaign, "mira"), [], "the real name never matches");
      assert.deepEqual((await match(reader, t.campaign, "harbormaster")).map((p) => [p.id, p.title, p.text]), [[t.mira.id, ALIAS, ALIAS]]);
      assert.equal((await preview(reader, t.campaign, t.mira.id)).title, ALIAS);
      assert.ok((await preview(reader, t.campaign, t.docks.id)).excerpt.includes(ALIAS));
      assert.deepEqual(ownWords(await linkedFrom(reader, t.campaign, t.mira.id)), [ALIAS]);
      for (const answer of [page, docks, await preview(reader, t.campaign, t.docks.id), await linkedFrom(reader, t.campaign, t.mira.id)]) assert.ok(!JSON.stringify(answer).includes(t.real), "no answer holds the real name");
    }
    // The DM finds the real name, and a mention picked from it stores the alias.
    assert.deepEqual((await match(t.dm, t.campaign, "mira")).map((p) => [p.id, p.title, p.text]), [[t.mira.id, t.real, ALIAS]]);
    const dmDocks = await read(t.dm, t.campaign, t.docks.id);
    assert.equal(dmDocks.links[t.a]?.title, t.real, "the DM's link map draws the real name");
    assert.deepEqual(names(dmDocks.body), [["mention", ALIAS]], "each mention's text is its stored label, the map drawing the real name");
    assert.deepEqual(names(dmDocks.secrets[0]?.body), [["mention", ALIAS]]);
    assert.deepEqual(ownWords(await linkedFrom(t.dm, t.campaign, t.mira.id)), [t.real, t.real]);
    assert.ok((await preview(t.dm, t.campaign, t.docks.id)).excerpt.includes(t.real));
    // One line with IDs and a count alone.
    const lines = log.entries().filter((l) => l.msg === "alias set" && l.pageId === t.mira.id);
    assert.equal(lines.length, 1);
    assert.deepEqual([lines[0]!.campaignId, lines[0]!.accountId, lines[0]!.rewritten], [t.campaign, t.dm.id, 1]);
    assert.ok(!log.lines.slice(from).join("").includes(ALIAS), "no line holds a name");
    await bytesHold(t.campaign);
  });

  test("rewrites every label that links to the page, in bodies, secrets and pages fields, dropping each rewritten body's Yjs state, raising no revision or time, and leaves typed link text as typed (D-261206-43, B3-FABLE-3)", async () => {
    const t = await aliased();
    const notes = await made(t.dm, t.campaign, "Notes", "lore");
    const [h, typed] = [randomUUID(), randomUUID()];
    await saved(t.dm, t.campaign, notes.id, newSave(0, doc(paragraph(text("Met "), mention(h, t.real), text(" and "), text(t.real, pageLink(typed)), text("."))), { [h]: t.mira.id, [typed]: t.mira.id }));
    const letter = await made(t.dm, t.campaign, "A letter", "handout");
    await written(t.dm, t.campaign, letter.id, { fields: { from: [{ pageId: t.mira.id }] } });
    const sources = [t.docks.id, notes.id, letter.id];
    const before = await Promise.all(sources.map((id) => stored(id)));
    const docksBefore = await documents(t.docks.id);
    const secretBefore = (await storedSecrets(t.docks.id))[0]!;
    const fieldBefore = (await owner.query<{ updated_at: Date }>("select updated_at from page_fields where page_id = $1", [letter.id])).rows[0]!;
    const answer = await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    assert.equal(answer.title, t.real);
    const after = await Promise.all(sources.map((id) => stored(id)));
    after.forEach((page, i) => {
      assert.equal(page.body_rev, before[i]!.body_rev, "no revision raised");
      assert.equal(page.updated_at.getTime(), before[i]!.updated_at.getTime(), "no time raised");
    });
    assert.deepEqual(names(after[0]!.body), [["mention", ALIAS]]);
    assert.deepEqual(names(after[1]!.body), [["mention", ALIAS], ["typed", t.real]], "typed link text stays as the DM typed it");
    const secretAfter = (await storedSecrets(t.docks.id))[0]!;
    assert.deepEqual(names(secretAfter.body), [["mention", ALIAS]]);
    assert.equal(secretAfter.updated_at.getTime(), secretBefore.updated_at.getTime(), "the secret's time stays");
    const field = (await owner.query<{ value: Array<{ text: string }>; updated_at: Date }>("select value, updated_at from page_fields where page_id = $1", [letter.id])).rows[0]!;
    assert.deepEqual(field.value.map((e) => e.text), [ALIAS]);
    assert.equal(field.updated_at.getTime(), fieldBefore.updated_at.getTime(), "the field's time stays");
    const all = (await Promise.all(sources.map((id) => rows(id)))).flat();
    assert.deepEqual(all.filter((r) => r.id !== typed).map((r) => r.label), [ALIAS, ALIAS, ALIAS, ALIAS], "every generated label is the alias");
    assert.equal(all.find((r) => r.id === typed)?.label, null, "a page link's stays null");
    assert.ok(all.every((r) => !r.sentence.includes(t.real) || r.id === typed || r.id === h), "no stored sentence holds the real name but the typed link's own words");
    assert.deepEqual(newHistories(await documents(t.docks.id), docksBefore), { body: GONE, secrets: { [t.s]: GONE } }, "each rewritten document's state goes with its old text and counts, under a new history, and a room's next load builds it again from the JSON");
    for (const reader of [t.bree, t.corin, t.vale]) assert.ok(!JSON.stringify(await read(reader, t.campaign, t.docks.id)).includes(t.real));
    await bytesHold(t.campaign);
  });

  test("a rewrite counts each page's bytes as hoard_page_bytes() does, for names with quotes, backslashes, accents and characters past the Basic Multilingual Plane", async () => {
    const t = await aliased();
    const letter = await made(t.dm, t.campaign, "A letter", "handout");
    await written(t.dm, t.campaign, letter.id, { fields: { from: [{ pageId: t.mira.id }] } });
    for (const alias of ['The "Knife" of \\ Saltmere', "Café Noir \u{1F409}", "Ty"]) {
      await written(t.dm, t.campaign, t.mira.id, { alias });
      assert.deepEqual(names((await stored(t.docks.id)).body), [["mention", alias]]);
      await bytesHold(t.campaign);
    }
  });

  test("each link map entry, excerpt and sentence reads as its viewer's title while each mention keeps its stored label, and a real name the party reads needs no rewrite when it is hidden again (D-261206-35, OPUS-31)", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    // Revealed to the party as the audience route does, which the owner seeds here, Bree reads the real name everywhere
    // a name is drawn, and the stored label, the alias, as each mention's text.
    await owner.query("update page_true_values set audience = 'party' where page_id = $1", [t.mira.id]);
    assert.equal((await read(t.bree, t.campaign, t.mira.id)).title, t.real);
    const docks = await read(t.bree, t.campaign, t.docks.id);
    assert.equal(docks.links[t.a]?.title, t.real);
    assert.deepEqual(names(docks.body), [["mention", ALIAS]]);
    assert.ok((await preview(t.bree, t.campaign, t.docks.id)).excerpt.includes(t.real));
    assert.deepEqual(ownWords(await linkedFrom(t.bree, t.campaign, t.mira.id)), [t.real]);
    assert.deepEqual((await match(t.bree, t.campaign, "mira")).map((p) => [p.id, p.title, p.text]), [[t.mira.id, t.real, ALIAS]], "a match stores the alias, which every reader reads");
    // Hidden again, nothing needs a rewrite: no stored label ever held the real name.
    await owner.query("update page_true_values set audience = 'dms' where page_id = $1", [t.mira.id]);
    assert.ok(!JSON.stringify(await read(t.bree, t.campaign, t.docks.id)).includes(t.real));
    assert.ok(!JSON.stringify(await linkedFrom(t.bree, t.campaign, t.mira.id)).includes(t.real));
    const { rows: held } = await owner.query<{ n: number }>("select count(*)::int as n from page_links where label = $1", [t.real]);
    assert.equal(held[0]!.n, 0, "no stored label holds the real name");
  });

  test("a save sent from an editor that still holds the real name stores the alias, after the target is deleted for good too (D-261206-46)", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const rev = (await stored(t.docks.id)).body_rev;
    await saved(t.codm, t.campaign, t.docks.id, newSave(rev, t.body));
    assert.deepEqual(names((await stored(t.docks.id)).body), [["mention", ALIAS]], "the server's label is stored, never the editor's");
    assert.deepEqual(names((await storedSecrets(t.docks.id))[0]!.body), [["mention", ALIAS]]);
    await owner.query("delete from pages where id = $1", [t.mira.id]);
    await saved(t.codm, t.campaign, t.docks.id, newSave(rev + 1, t.body));
    assert.deepEqual(names((await stored(t.docks.id)).body), [["mention", ALIAS]], "the dead row's label is the alias");
    assert.deepEqual(names((await storedSecrets(t.docks.id))[0]!.body), [["mention", ALIAS]]);
  });

  test("a document in an answer holds each mention's stored label, never a name rewritten for its viewer, a target in the trash included, while the map draws the live name and a writer's reads and saves carry every stored label (M4C3-OPUS-1, M4C3-OPUS-8)", async () => {
    const t = await aliased();
    const letter = await made(t.dm, t.campaign, "A letter", "handout");
    await written(t.dm, t.campaign, letter.id, { fields: { from: [{ pageId: t.mira.id }] } });
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const live = await read(t.dm, t.campaign, t.docks.id);
    assert.equal(live.links[t.a]?.title, t.real, "the DM's map draws the real name");
    assert.deepEqual(names(live.body), [["mention", ALIAS]]);
    assert.deepEqual(names(live.secrets[0]?.body), [["mention", ALIAS]]);
    assert.deepEqual(live.labels, Object.fromEntries([t.a, t.b].sort().map((h) => [h, ALIAS])), "a writer's read carries each row's stored label");
    const field = await read(t.dm, t.campaign, letter.id);
    const entry = (field.fields.from as Array<{ link: string; text: string }>)[0]!;
    assert.equal(entry.text, ALIAS, "a pages field entry holds its stored label");
    assert.equal(field.links[entry.link]?.title, t.real, "which the panel draws from the map");
    for (const reader of [t.bree, t.vale]) assert.equal((await read(reader, t.campaign, t.docks.id)).labels, undefined, "only a writer's answer carries labels");
    // The DM moves Mira Vell to the trash: the map leaves her out, so the editor draws each mention's text.
    const trashed = await call("DELETE", `/api/campaigns/${t.campaign}/pages/${t.mira.id}`, t.dm);
    assert.ok(trashed.statusCode < 300, trashed.body);
    const dead = await read(t.dm, t.campaign, t.docks.id);
    assert.equal(dead.links[t.a], undefined);
    assert.deepEqual(names(dead.body), [["mention", ALIAS]], "the dead mention's text is the alias, never the real name");
    assert.ok(!JSON.stringify([dead.body, dead.secrets, (await read(t.dm, t.campaign, letter.id)).fields]).includes(t.real), "no document or field the DM reads holds the real name");
    // A properties write answers the map with the labels that go with it, so an editor that takes the map from it,
    // before any read or save, turns each mention that left it into the alias (M4C3-OPUS-13).
    const wrote = await properties(t.codm, t.campaign, t.docks.id, { fields: { status: "destroyed" } });
    assert.equal(wrote.statusCode, 200, wrote.body);
    const answered = wrote.json<{ links: Record<string, unknown>; labels?: Record<string, string> }>();
    assert.equal(answered.links[t.a], undefined);
    assert.deepEqual(answered.labels, Object.fromEntries([t.a, t.b].sort().map((h) => [h, ALIAS])));
    // An excerpt and a sentence follow the map's rule, a target in the trash keeping its stored label.
    assert.ok(!(await preview(t.dm, t.campaign, t.docks.id)).excerpt.includes(t.real));
    assert.deepEqual(ownWords(await linkedFrom(t.dm, t.campaign, t.mira.id)), [ALIAS, ALIAS, ALIAS]);
    // A save from an editor that still holds the real name answers with every stored label.
    const res = await save(t.dm, t.campaign, t.docks.id, newSave((await stored(t.docks.id)).body_rev, t.body));
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json<{ labels: Record<string, string> }>().labels, Object.fromEntries([t.a, t.b].sort().map((h) => [h, ALIAS])));
  });

  test("a save that waits on the campaign's lock behind a write hiding a name stores the new label, never the one it was sent with (D-261206-43)", async () => {
    const t = await aliased();
    const gate = heldAt(/^update page_links l set label = \$3 from pages p/);
    const held = await buildApp({ config: config(), pool: gate.pool, log, dist: null });
    try {
      const hiding = properties(t.dm, t.campaign, t.mira.id, { alias: ALIAS }, held);
      await Promise.race([gate.reached, hiding.then((res) => assert.fail(`answered ${res.statusCode} before its rewrite: ${res.body}`))]);
      const rev = (await stored(t.docks.id)).body_rev;
      const saving = save(t.codm, t.campaign, t.docks.id, newSave(rev, t.body));
      await waitingOn("advisory");
      gate.open();
      assert.equal((await hiding).statusCode, 200);
      const res = await saving;
      assert.equal(res.statusCode, 200, res.body);
      assert.deepEqual(names((await stored(t.docks.id)).body), [["mention", ALIAS]]);
      assert.deepEqual(names((await storedSecrets(t.docks.id))[0]!.body), [["mention", ALIAS]]);
    } finally {
      gate.open();
      await held.close();
    }
  });

  test("Use an alias moves the cover to the real name and Remove alias moves it back before it deletes the real name", async () => {
    const t = await aliased();
    const face = await insertImage(owner, { campaign: t.campaign, createdBy: t.dm.id });
    const cover = (description: string, sawAlias = false) => call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/cover`, t.dm, { cover: { image: face, x: 0.5, y: 0.5, description }, sawAlias });
    assert.equal((await cover("A face")).statusCode, 200);
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const parts = async () => (await owner.query<{ part: string; description: string }>("select part, description from asset_uses where page_id = $1 order by part", [t.mira.id])).rows.map((r) => [r.part, r.description]);
    assert.deepEqual(await parts(), [["true_cover", "A face"]], "the face goes with the real name");
    assert.equal((await read(t.bree, t.campaign, t.mira.id)).cover, null, "Bree sees no face");
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).cover?.id, face, "the DM sees it");
    // While the alias stands, the cover route writes the real name's face, for a screen that saw the alias.
    assert.equal((await cover("Older", true)).statusCode, 200);
    assert.deepEqual(await parts(), [["true_cover", "Older"]]);
    const from = log.lines.length;
    const answer = await written(t.dm, t.campaign, t.mira.id, await unaliased(t.dm, t.campaign, t.mira.id));
    assert.equal(answer.title, t.real);
    assert.deepEqual(answer.values, { alias: null, fields: {}, parts: [], linkedFrom: 1 });
    assert.deepEqual(await parts(), [["cover", "Older"]]);
    const bree = await read(t.bree, t.campaign, t.mira.id);
    assert.deepEqual([bree.title, bree.cover?.id], [t.real, face]);
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1", [t.mira.id])).rowCount, 0);
    assert.equal(log.entries().filter((l) => l.msg === "alias removed" && l.pageId === t.mira.id).length, 1);
    assert.ok(!log.lines.slice(from).join("").includes(t.real));
    await bytesHold(t.campaign);
  });

  test("a source whose public text the alias changes loses its Yjs state, history and counts, counted, and its next save stores none with each secret in place, and one whose public text stays keeps its state and anchors (B3-FABLE-3, B3-FABLE-14, D-261225-6)", async () => {
    const t = await aliased();
    const quiet = await made(t.dm, t.campaign, "Quiet notes", "lore");
    const [k, s] = [randomUUID(), randomUUID()];
    await saved(t.dm, t.campaign, quiet.id, newSave(0, doc(paragraph(text("Nothing here.")), secret(s, paragraph(text("Only "), mention(k, t.real), text(" knows.")))), { [k]: t.mira.id }));
    const harbor = await made(t.dm, t.campaign, "Harbor log", "lore");
    const [h, x, y, sx, sy] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const harborBody = (label: string, time: string) =>
      doc(
        paragraph(text("Ask "), mention(h, label), text(` at ${time}.`)),
        secret(sx, paragraph(text("Only "), mention(x, label), text(" knows."))),
        paragraph(text("The tide turns.")),
        secret(sy, paragraph(text("And "), mention(y, label), text(" keeps it."))),
      );
    await saved(t.dm, t.campaign, harbor.id, newSave(0, harborBody(t.real, "dawn"), { [h]: t.mira.id, [x]: t.mira.id, [y]: t.mira.id }));
    await roomStored(quiet.id);
    await roomStored(harbor.id);
    const anchors = async (id: string) => (await storedSecrets(id)).map((r) => [r.id, r.at, r.anchor.toString("hex")]);
    const [quietBefore, harborBefore] = [await documents(quiet.id), await documents(harbor.id)];
    const [quietAnchors, harborAnchors] = [await anchors(quiet.id), await anchors(harbor.id)];
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    assert.deepEqual(newHistories(await documents(quiet.id), quietBefore), { body: quietBefore.body, secrets: { [s]: GONE } }, "the secret's mention changed, so its state goes, and the public text did not, so the body's stays");
    assert.deepEqual(await anchors(quiet.id), quietAnchors);
    assert.deepEqual(names((await storedSecrets(quiet.id))[0]!.body), [["mention", ALIAS]]);
    const harborRewritten = await documents(harbor.id);
    assert.deepEqual(newHistories(harborRewritten, harborBefore), { body: GONE, secrets: { [sx]: GONE, [sy]: GONE } }, "the public text changed, so the body's state goes, and each rewritten secret's");
    assert.deepEqual(await anchors(harbor.id), harborAnchors, "each secret keeps its place and anchor");
    assert.notDeepEqual(harborBefore.body, GONE);
    assert.equal((await stored(t.docks.id)).body_ydoc, null);
    await bytesHold(t.campaign);
    // The next save stores no state, and builds each anchor from the body as stored, with each secret where it was.
    await saved(t.dm, t.campaign, harbor.id, newSave(1, harborBody(ALIAS, "noon")));
    // The body's text changed again, so it takes another history. The secrets' did not, so they keep theirs.
    assert.deepEqual(newHistories(await documents(harbor.id), harborRewritten), { body: GONE, secrets: harborRewritten.secrets });
    assert.deepEqual((await storedSecrets(harbor.id)).map((r) => [r.id, r.at]), [[sx, 1], [sy, 2]]);
    await anchorsHold(harbor.id);
    await bytesHold(t.campaign);
  });

  test("a DM reads how many other DM pages link to the page, which an alias would rewrite, and no one else reads it (B3-FABLE-7)", async () => {
    const t = await aliased();
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).values?.linkedFrom, 1, "the Docks, once, though it links twice");
    const more = await made(t.dm, t.campaign, "More notes", "lore");
    const [k, self, own] = [randomUUID(), randomUUID(), randomUUID()];
    await saved(t.dm, t.campaign, more.id, newSave(0, doc(paragraph(mention(k, t.real))), { [k]: t.mira.id }));
    await saved(t.dm, t.campaign, t.mira.id, newSave(0, doc(paragraph(mention(self, t.real))), { [self]: t.mira.id }));
    const mine = await made(t.bree, t.campaign, "Bree's notes", "lore");
    await saved(t.bree, t.campaign, mine.id, newSave(0, doc(paragraph(mention(own, t.real))), { [own]: t.mira.id }));
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).values?.linkedFrom, 2, "another DM page counts, the page itself and a Player's own page do not");
    assert.equal((await read(t.bree, t.campaign, t.mira.id)).values, undefined);
    // A page whose only link went, its row detached with its label, and a page in the trash show nothing (M4C3-SOL-05).
    await saved(t.dm, t.campaign, more.id, newSave(1, doc(paragraph(text("Gone.")))));
    const [d] = await owner.query<{ detached: boolean; label: string | null }>("select detached_at is not null as detached, label from page_links where id = $1", [k]).then((r) => r.rows);
    assert.deepEqual(d, { detached: true, label: t.real }, "the row stays, detached, with its label, which an alias rewrites");
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).values?.linkedFrom, 1);
    const bin = await made(t.dm, t.campaign, "Old notes", "lore");
    const b = randomUUID();
    await saved(t.dm, t.campaign, bin.id, newSave(0, doc(paragraph(mention(b, t.real))), { [b]: t.mira.id }));
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).values?.linkedFrom, 2);
    const trashed = await call("DELETE", `/api/campaigns/${t.campaign}/pages/${bin.id}`, t.dm);
    assert.ok(trashed.statusCode < 300, trashed.body);
    assert.equal((await read(t.dm, t.campaign, t.mira.id)).values?.linkedFrom, 1);
  });

  test("Remove alias names the real name its screen showed, and one that another DM renamed or gave a face since is refused whole (D-261225-16)", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const shown = await unaliased(t.dm, t.campaign, t.mira.id);
    const remove = async (body: object) => {
      const res = await properties(t.dm, t.campaign, t.mira.id, body);
      return [res.statusCode, res.json<{ error?: string }>().error];
    };
    const refused = [409, "audience_changed"];
    const bree = async () => {
      const page = await read(t.bree, t.campaign, t.mira.id);
      return [page.title, page.cover?.id ?? null];
    };
    assert.deepEqual(await remove({ alias: null }), refused, "one that names none");
    await written(t.codm, t.campaign, t.mira.id, { title: "Mira Vayne", sawAlias: true });
    assert.deepEqual(await remove(shown), refused, "another DM's name");
    assert.deepEqual(await remove({ ...shown, title: "Mira at Last" }), refused, "and nothing beside it is written");
    assert.deepEqual(await bree(), [ALIAS, null]);
    const renamed = await unaliased(t.dm, t.campaign, t.mira.id);
    const face = await insertImage(owner, { campaign: t.campaign, createdBy: t.codm.id });
    assert.equal((await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/cover`, t.codm, { cover: { image: face, x: 0.5, y: 0.5, description: "A face" }, sawAlias: true })).statusCode, 200);
    assert.deepEqual(await remove(renamed), refused, "another DM's face");
    assert.deepEqual(await bree(), [ALIAS, null]);
    // An alias written over the one there shows nobody the name, so it needs none, and none goes with it.
    assert.deepEqual(await remove({ alias: "The Keeper" }), [200, undefined]);
    assert.deepEqual((await remove({ alias: "The Keeper", valueAt: "1.000000" }))[0], 400);
    assert.deepEqual(await remove(await unaliased(t.dm, t.campaign, t.mira.id)), [200, undefined]);
    assert.deepEqual(await bree(), ["Mira Vayne", face]);
    // A page without an alias has nothing to show anyone, whatever the screen saw.
    assert.deepEqual(await remove(shown), [200, undefined]);
    assert.deepEqual(await remove({ alias: null }), [200, undefined]);
  });

  test("a real name or a value that more people read by now than its writer's screen showed is refused whole, says who reads it, and goes once the screen shows them (D-261225-15)", async () => {
    const t = await aliased();
    const salt = await made(t.dm, t.campaign, "Saltmere", "place");
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS, trueValues: { status: "dead", location: [{ pageId: t.docks.id }] } });
    const setFor = async (item: object, audience: string, readers?: string[]) => {
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/audience`, t.codm, asShown(await read(t.codm, t.campaign, t.mira.id), { item, audience, ...(readers === undefined ? {} : { readers }) }));
      assert.equal(res.statusCode, 200, res.body);
    };
    const write = async (body: object) => {
      const res = await properties(t.dm, t.campaign, t.mira.id, body);
      const { error, part, audience } = res.json<{ error?: string; part?: string; audience?: { kind: string; readers: Array<{ id: string }> } }>();
      return error === undefined ? res.statusCode : [res.statusCode, error, part, audience?.kind, audience?.readers.map((r) => r.id)];
    };
    const [title, status, location] = [{ kind: "title" }, { kind: "field", key: "status" }, { kind: "field", key: "location" }];
    const onlyDms = { kind: "dms", readers: [] };
    // Set for the DMs alone, each goes, and so does one that nobody has yet.
    assert.equal(await write({ title: "Mira Vayne", sawAlias: true, trueValues: { status: "missing" }, saw: { title: onlyDms, status: onlyDms } }), 200);
    const stored = async () => {
      const page = await read(t.dm, t.campaign, t.mira.id);
      return [page.title, page.fields.status, page.fields.location];
    };
    const before = await stored();
    await setFor(title, "chosen", [t.bree.id]);
    await setFor(status, "party");
    await setFor(location, "party");
    assert.deepEqual(await write({ title: "Mira the Elder", sawAlias: true, saw: { title: onlyDms } }), [409, "audience_changed", "title", "chosen", [t.bree.id]]);
    assert.deepEqual(await write({ title: "Mira the Elder", sawAlias: true }), [409, "audience_changed", "title", "chosen", [t.bree.id]], "one that says nothing saw the DMs alone");
    assert.deepEqual(await write({ trueValues: { status: "dead" }, saw: { status: { kind: "chosen", readers: [t.bree.id] } } }), [409, "audience_changed", "status", "party", []]);
    assert.deepEqual(await write({ trueValues: { location: [{ pageId: salt.id }] } }), [409, "audience_changed", "location", "party", []]);
    assert.deepEqual(await write({ fields: { status: "alive" }, trueValues: { status: "dead" } }), [409, "audience_changed", "status", "party", []], "and nothing beside it is written");
    assert.deepEqual(await stored(), before);
    // The text as stored shows nobody anything new, as a write sent again after its answer was lost.
    assert.equal(await write({ title: "Mira Vayne", sawAlias: true, trueValues: { status: "missing" } }), 200);
    // Read by fewer by now than the screen showed, it goes.
    await setFor(title, "dms");
    assert.equal(await write({ title: "Mira the Elder", sawAlias: true, saw: { title: { kind: "chosen", readers: [t.bree.id] } } }), 200);
    // As the screen that shows the party says it, and gone it shows nobody anything.
    assert.equal(await write({ trueValues: { status: "dead" }, saw: { status: { kind: "party", readers: [] } } }), 200);
    assert.equal(await write({ trueValues: { status: null, location: null } }), 200);
    assert.equal(await write({ trueValues: { status: "missing" } }), 200, "a new one is the DMs' alone again");
    assert.deepEqual((await stored()).slice(0, 2), ["Mira the Elder", "missing"]);
    assert.equal((await write({ trueValues: { status: "dead" }, saw: { status: { kind: "author", readers: [] } } }) as unknown[])[1], "invalid_body");
  });

  test("a real name or a value is refused with what is stored once the page holds another than it was typed over, and goes over what its device knows of (D-261225-21)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, canary("Mira Vell"), "character");
    await share(t.dm, t.campaign, mira.id);
    await written(t.dm, t.campaign, mira.id, { alias: ALIAS, trueValues: { status: "dead", class: "Rogue 3" } });
    const name = mira.title;
    const write = async (body: object, who = t.dm) => {
      const res = await properties(who, t.campaign, mira.id, body);
      return res.statusCode === 200 ? 200 : [res.statusCode, res.json<object>()];
    };
    const dms = { kind: "dms", readers: [] };
    const refused = (part: string, value: string | null, audience: object = dms) => [409, { error: "audience_changed", part, audience, value }];
    // As typed over, each goes, and one that says no base is the last one and wins.
    assert.equal(await write({ title: "Mira Vayne", sawAlias: true, trueValues: { status: "missing" }, base: { title: [name], status: ["dead"] } }), 200);
    assert.equal(await write({ title: "Mira Theirs", sawAlias: true, trueValues: { status: "alive", class: null } }, t.codm), 200);
    assert.deepEqual(await write({ title: "Mira Mine", sawAlias: true, base: { title: [name, "Mira Vayne"] } }), refused("title", "Mira Theirs"));
    assert.deepEqual(await write({ trueValues: { status: "dead" }, base: { status: ["missing"] } }), refused("status", "alive"));
    assert.deepEqual(await write({ trueValues: { status: null }, base: { status: ["missing"] } }), refused("status", "alive"), "nor does it take the other away");
    assert.deepEqual(await write({ trueValues: { class: "Rogue 4" }, base: { class: ["Rogue 3"] } }), refused("class", null), "one taken away since is another too");
    // Over one its device sent, whose answer was lost, or the very text stored, it goes.
    assert.equal(await write({ trueValues: { status: "dead" }, base: { status: ["missing", "alive"] } }), 200);
    assert.equal(await write({ trueValues: { status: "dead" }, base: { status: ["missing"] } }), 200);
    assert.equal(await write({ trueValues: { class: "Rogue 4" }, base: { class: [""] } }), 200);
    // Where more people read it as well, one answer says both.
    const shared = await call("POST", `/api/campaigns/${t.campaign}/pages/${mira.id}/audience`, t.codm, asShown(await read(t.codm, t.campaign, mira.id), { item: { kind: "field", key: "status" }, audience: "party" }));
    assert.equal(shared.statusCode, 200, shared.body);
    assert.deepEqual(await write({ trueValues: { status: "missing" }, base: { status: ["alive"] } }), refused("status", "dead", { kind: "party", readers: [] }));
    assert.equal(await write({ trueValues: { status: "missing" }, saw: { status: { kind: "party", readers: [] } }, base: { status: ["dead"] } }), 200);
    const now = await read(t.dm, t.campaign, mira.id);
    assert.deepEqual([now.title, now.fields.status, now.fields.class], ["Mira Theirs", "missing", "Rogue 4"]);
  });

  test("a copy's write of a real name and three values typed for 499 chosen Players is taken, and one past the route's limit is not (SOL-11)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell", "character");
    await written(t.dm, t.campaign, mira.id, { alias: ALIAS, trueValues: { status: "dead", class: "Rogue 3", played_by: "Odo" } });
    const typedFor = { kind: "chosen", readers: Array.from({ length: 499 }, () => randomUUID()) };
    const body = { title: "Mira Vayne", sawAlias: true, trueValues: { status: "missing", class: "Rogue 4", played_by: "Ida" }, saw: { title: typedFor, status: typedFor, class: typedFor, played_by: typedFor }, base: { title: ["Mira Vell"], status: ["dead"], class: ["Rogue 3"], played_by: ["Odo"] } };
    assert.ok(Buffer.byteLength(JSON.stringify(body)) > 64 * 1024);
    const taken = await properties(t.dm, t.campaign, mira.id, body);
    assert.equal(taken.statusCode, 200, taken.body);
    const now = await read(t.dm, t.campaign, mira.id);
    assert.deepEqual([now.title, now.fields.status, now.fields.class, now.fields.played_by], ["Mira Vayne", "missing", "Rogue 4", "Ida"]);
    assert.equal((await properties(t.dm, t.campaign, mira.id, { ...body, pad: " ".repeat(PROPERTIES_REQUEST_MAX_BYTES) })).statusCode, 413);
  });

  test("while an alias stands, setting, moving or removing the cover raises the real name's time for the DMs alone, and Bree's time and list order stay (M4C3-ASTRA-01, M4C3-OPUS-2)", async () => {
    const t = await aliased();
    const later = await made(t.dm, t.campaign, "Zed");
    await share(t.dm, t.campaign, later.id);
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const face = await insertImage(owner, { campaign: t.campaign, createdBy: t.dm.id });
    const changed = async (who: Who) => {
      const res = await call("GET", `/api/campaigns/${t.campaign}/pages?type=person&sort=changed`, who);
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ pages: PageListRow[] }>().pages.map((p) => p.id);
    };
    // Zed changed after Mira, so Bree's list by last change has Zed first.
    await delay(5);
    await written(t.dm, t.campaign, later.id, { fields: { status: "alive" } });
    const order = await changed(t.bree);
    assert.deepEqual(order.slice(0, 2), [later.id, t.mira.id]);
    for (const cover of [{ image: face, x: 0.5, y: 0.5, description: "A face" }, { image: face, x: 0.25, y: 0.5, description: "A face" }, null]) {
      const before = await read(t.bree, t.campaign, t.mira.id);
      const dmBefore = await read(t.dm, t.campaign, t.mira.id);
      await delay(5);
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/cover`, t.dm, { cover, sawAlias: true });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((await owner.query("select 1 from asset_uses where page_id = $1 and part = 'true_cover'", [t.mira.id])).rowCount, cover === null ? 0 : 1);
      assert.equal((await read(t.bree, t.campaign, t.mira.id)).updatedAt, before.updatedAt, "Bree's time stays");
      assert.deepEqual(await changed(t.bree), order, "and her list's order");
      assert.ok(new Date((await read(t.dm, t.campaign, t.mira.id)).updatedAt) > new Date(dmBefore.updatedAt), "the DM's moves");
      assert.equal((await changed(t.dm))[0], t.mira.id, "to the top of their list");
    }
    await bytesHold(t.campaign);
  });

  test("a title or cover written by a screen that saw otherwise than the page holds now answers 409 alias_changed, either way, and an old copy with no flag reads as having seen none (B3-FABLE-17)", async () => {
    const t = await aliased();
    const face = await insertImage(owner, { campaign: t.campaign, createdBy: t.dm.id });
    const cover = (sawAlias?: boolean) => call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/cover`, t.dm, { cover: { image: face, x: 0.5, y: 0.5, description: "A face" }, ...(sawAlias === undefined ? {} : { sawAlias }) });
    // A screen opened before another DM set the alias: its title and its cover meet the conflict, and nothing changes.
    const opened = await stored(t.mira.id);
    await written(t.codm, t.campaign, t.mira.id, { alias: ALIAS });
    for (const body of [{ title: "Mira the Elder", sawAlias: false }, { title: "Mira the Elder" }]) {
      const res = await properties(t.dm, t.campaign, t.mira.id, body);
      assert.deepEqual([res.statusCode, res.json()], [409, { error: "alias_changed" }], JSON.stringify(body));
    }
    for (const sawAlias of [false, undefined]) assert.deepEqual([(await cover(sawAlias)).statusCode, (await cover(sawAlias)).json()], [409, { error: "alias_changed" }]);
    assert.equal((await stored(t.mira.id)).title, ALIAS);
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1 and part = 'title' and value = to_jsonb($2::text)", [t.mira.id, opened.title])).rowCount, 1, "the real name stands");
    assert.equal((await owner.query("select 1 from asset_uses where page_id = $1", [t.mira.id])).rowCount, 0, "no cover written");
    // Read again, the screen sees the alias, and both go to the real name and its face.
    assert.equal((await written(t.dm, t.campaign, t.mira.id, { title: "Mira the Elder", sawAlias: true })).title, "Mira the Elder");
    assert.equal((await cover(true)).statusCode, 200);
    assert.deepEqual((await owner.query<{ part: string }>("select part from asset_uses where page_id = $1", [t.mira.id])).rows.map((r) => r.part), ["true_cover"]);
    // It moved the real name's time, so an answer that says that time says whose face it is, whatever the write was of
    // (MEMBERS-FIRST-OPUS-12).
    const edited = await written(t.dm, t.campaign, t.mira.id, { fields: { status: "alive" } });
    const now = await read(t.dm, t.campaign, t.mira.id);
    assert.deepEqual([edited.cover, edited.values?.parts], [now.cover, now.values?.parts]);
    assert.equal(edited.cover?.id, face);
    // The other way: a screen that saw the alias after another DM removed it.
    await written(t.codm, t.campaign, t.mira.id, await unaliased(t.codm, t.campaign, t.mira.id));
    const late = await properties(t.dm, t.campaign, t.mira.id, { title: "The Old Name", sawAlias: true });
    assert.deepEqual([late.statusCode, late.json()], [409, { error: "alias_changed" }]);
    assert.deepEqual([(await cover(true)).statusCode, (await cover(true)).json()], [409, { error: "alias_changed" }]);
    assert.equal((await stored(t.mira.id)).title, "Mira the Elder");
    // A copy made before the flag existed has none, which reads as no alias, so with no alias standing it applies.
    assert.equal((await written(t.dm, t.campaign, t.mira.id, { title: "Mira Vell Again" })).title, "Mira Vell Again");
    // The titles a device knows of are held against the name its title goes to: the real one while an alias stands (D-261223-47).
    await written(t.codm, t.campaign, t.mira.id, { alias: ALIAS });
    const known = await properties(t.dm, t.campaign, t.mira.id, { title: "Mira Kept", sawAlias: true, base: { title: [ALIAS] } });
    assert.deepEqual([known.statusCode, known.json()], [409, { error: "audience_changed", part: "title", audience: { kind: "dms", readers: [] }, value: "Mira Vell Again" }]);
    assert.equal((await written(t.dm, t.campaign, t.mira.id, { title: "Mira Kept", sawAlias: true, base: { title: ["Mira Vell Again"] } })).title, "Mira Kept");
    await written(t.codm, t.campaign, t.mira.id, await unaliased(t.codm, t.campaign, t.mira.id));
    // A title sent with an alias decides which name it is, whatever the screen saw.
    assert.equal((await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS, title: "Mira at Last", sawAlias: false })).title, "Mira at Last");
  });

  test("while an alias stands, a new title is the real name, its time raised for the DMs alone", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    const before = await read(t.bree, t.campaign, t.mira.id);
    await delay(5);
    const renamed = canary("Mira Vell the Elder");
    assert.equal((await written(t.dm, t.campaign, t.mira.id, { title: renamed, sawAlias: true })).title, renamed);
    assert.equal((await stored(t.mira.id)).title, ALIAS);
    assert.equal((await read(t.bree, t.campaign, t.mira.id)).updatedAt, before.updatedAt, "Bree's time stays");
    assert.ok(new Date((await read(t.dm, t.campaign, t.mira.id)).updatedAt) > new Date(before.updatedAt), "the DM's moves");
    assert.deepEqual((await match(t.dm, t.campaign, "elder")).map((p) => p.id), [t.mira.id]);
    assert.deepEqual(await match(t.bree, t.campaign, "elder"), []);
  });

  test("an alias too long for a page that mentions the page is refused whole, and one that just fits is stored (D-261206-47)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    const big = await made(t.dm, t.campaign, "Big", "lore");
    const h = randomUUID();
    const filled = (pad: number) => doc(paragraph(text("See "), mention(h, "Ty"), text(".")), ...[0, 1, 2].map(() => paragraph(text("x".repeat(80_000)))), paragraph(text("y".repeat(pad))));
    await saved(t.dm, t.campaign, big.id, newSave(0, filled(1_000), { [h]: ty.id }));
    // The body padded to 10 bytes under its limit, so a label 10 bytes longer fits and one 11 longer does not.
    const size = byteLength(JSON.stringify((await stored(big.id)).body));
    await saved(t.dm, t.campaign, big.id, newSave(1, filled(1_000 + BODY_MAX_BYTES - 10 - size)));
    assert.equal(byteLength(JSON.stringify((await stored(big.id)).body)), BODY_MAX_BYTES - 10);
    const refused = await properties(t.dm, t.campaign, ty.id, { alias: "T".repeat(13) });
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "page_too_big", part: "links" }]);
    assert.equal((await stored(ty.id)).title, "Ty", "nothing stored");
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1", [ty.id])).rowCount, 0);
    assert.deepEqual((await rows(big.id)).map((r) => r.label), ["Ty"]);
    assert.equal((await written(t.dm, t.campaign, ty.id, { alias: "T".repeat(12) })).values?.alias, "T".repeat(12));
    assert.equal(byteLength(JSON.stringify((await stored(big.id)).body)), BODY_MAX_BYTES);
    await bytesHold(t.campaign);
  });

  test("an alias too long for a secret that mentions the page, or for the whole document, is refused whole, and one that just fits is stored (B3-FABLE-4)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    // A secret 10 bytes under its 64 KiB, its mention the page's only one.
    const inSecret = await made(t.dm, t.campaign, "Secret notes", "lore");
    const [h, s] = [randomUUID(), randomUUID()];
    const secretDoc = (pad: number) => doc(paragraph(text("Open.")), secret(s, paragraph(text("See "), mention(h, "Ty"), text(".")), paragraph(text("y".repeat(pad)))));
    await saved(t.dm, t.campaign, inSecret.id, newSave(0, secretDoc(1_000), { [h]: ty.id }));
    const secretBytes = byteLength(JSON.stringify((await storedSecrets(inSecret.id))[0]!.body));
    await saved(t.dm, t.campaign, inSecret.id, newSave(1, secretDoc(1_000 + SECRET_MAX_BYTES - 10 - secretBytes)));
    assert.equal(byteLength(JSON.stringify((await storedSecrets(inSecret.id))[0]!.body)), SECRET_MAX_BYTES - 10);
    const refused = await properties(t.dm, t.campaign, ty.id, { alias: "T".repeat(13) });
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "page_too_big", part: "links" }]);
    assert.equal((await stored(ty.id)).title, "Ty", "nothing stored");
    await owner.query("delete from pages where id = $1", [inSecret.id]);
    // A document 10 bytes under its 512 KiB, each part well within its own bound.
    const whole = await made(t.dm, t.campaign, "Long notes", "lore");
    const k = randomUUID();
    const ids = [0, 1, 2, 3, 4].map(() => randomUUID());
    const wholeDoc = (pad: number) =>
      doc(
        paragraph(text("See "), mention(k, "Ty"), text(".")),
        ...[0, 1, 2].map(() => paragraph(text("x".repeat(80_000)))),
        ...ids.map((id, i) => secret(id, paragraph(text("z".repeat(i === 4 ? pad : 60_000))))),
      );
    await saved(t.dm, t.campaign, whole.id, newSave(0, wholeDoc(1_000), { [k]: ty.id }));
    const documentBytes = async () => {
      const body = (await stored(whole.id)).body;
      const secrets = (await storedSecrets(whole.id)).map((x) => ({ id: x.id, at: x.at, body: x.body }));
      return byteLength(JSON.stringify(spliceDocument(body, secrets)));
    };
    const before = await documentBytes();
    await saved(t.dm, t.campaign, whole.id, newSave(1, wholeDoc(1_000 + DOCUMENT_MAX_BYTES - 10 - before)));
    assert.equal(await documentBytes(), DOCUMENT_MAX_BYTES - 10);
    const past = await properties(t.dm, t.campaign, ty.id, { alias: "T".repeat(13) });
    assert.deepEqual([past.statusCode, past.json()], [400, { error: "page_too_big", part: "links" }]);
    assert.deepEqual((await rows(whole.id)).map((r) => r.label), ["Ty"]);
    assert.equal((await written(t.dm, t.campaign, ty.id, { alias: "T".repeat(12) })).values?.alias, "T".repeat(12));
    assert.equal(await documentBytes(), DOCUMENT_MAX_BYTES);
    await bytesHold(t.campaign);
  });

  test("an alias over 101 sources rewrites them in two batches, the first's write out while the second is planned, and a source past its bound in the second refuses the whole write (B3-FABLE-4)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    const sources: string[] = [];
    for (let i = 0; i < 101; i++) {
      const id = randomUUID();
      const h = randomUUID();
      await owner.query("insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body) values ($1, $2, 'lore', $3, $4, 'dms', $5, $6)", [
        id,
        t.campaign,
        `Source ${i}`,
        nameKeys(`Source ${i}`),
        t.dm.id,
        JSON.stringify(doc(paragraph(text("See "), mention(h, "Ty"), text(".")))),
      ]);
      await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) values ($1, $2, $3, 'body', $4, 'See Ty.', 4, 2, 'Ty')", [id, h, t.campaign, ty.id]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [id]);
      sources.push(id);
    }
    // The last source by ID, which the second batch takes, padded to 10 bytes under its body's bound.
    const last = [...sources].sort().at(-1)!;
    const h = (await rows(last))[0]!.id;
    const padded = (pad: number) => doc(paragraph(text("See "), mention(h, "Ty"), text(".")), ...[0, 1, 2].map(() => paragraph(text("x".repeat(80_000)))), paragraph(text("y".repeat(pad))));
    const size = byteLength(JSON.stringify(padded(1_000)));
    await owner.query("update pages set body = $2 where id = $1", [last, JSON.stringify(padded(1_000 + BODY_MAX_BYTES - 10 - size))]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [last]);
    const refused = await properties(t.dm, t.campaign, ty.id, { alias: "T".repeat(13) });
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "page_too_big", part: "links" }]);
    const labels = async () => (await owner.query<{ label: string }>("select distinct label from page_links where target_page_id = $1", [ty.id])).rows.map((r) => r.label);
    assert.deepEqual(await labels(), ["Ty"], "the first batch's write rolled back with the refusal");
    assert.equal((await written(t.dm, t.campaign, ty.id, { alias: "T".repeat(12) })).values?.alias, "T".repeat(12));
    assert.deepEqual(await labels(), ["T".repeat(12)]);
    const { rows: bodies } = await owner.query<{ n: number }>("select count(*)::int as n from pages where id = any($1::uuid[]) and body::text like '%' || $2 || '%'", [sources, "T".repeat(12)]);
    assert.equal(bodies[0]!.n, 101, "every source in both batches holds the alias");
    await bytesHold(t.campaign);
  });

  test("an alias whose first batch of sources grows and whose second does not is refused at a full budget, so the growth of every batch is counted (B3-FABLE-21)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    const alias = "T".repeat(13);
    const ids = Array.from({ length: 101 }, () => randomUUID()).sort();
    for (const [i, id] of ids.entries()) {
      // The last source by ID, which the second batch takes alone, holds the alias already, its sentence and marks as the
      // rewrite would store them, so that batch changes no byte, and only the first batch grows.
      const last = i === ids.length - 1;
      const label = last ? alias : "Ty";
      const h = randomUUID();
      await owner.query("insert into pages (id, campaign_id, type, title, title_keys, audience, created_by, body) values ($1, $2, 'lore', $3, $4, 'dms', $5, $6)", [
        id,
        t.campaign,
        `Source ${i}`,
        nameKeys(`Source ${i}`),
        t.dm.id,
        JSON.stringify(doc(paragraph(text("See "), mention(h, label), text(".")))),
      ]);
      await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, sentence_marks, label) values ($1, $2, $3, 'body', $4, $5, 4, $6, '[]'::jsonb, $7)", [
        id,
        h,
        t.campaign,
        ty.id,
        `See ${label}.`,
        label.length,
        label,
      ]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [id]);
    }
    const { rows: before } = await owner.query<{ id: string; text_bytes: number }>("select id, text_bytes from pages where id = any($1::uuid[]) order by id", [ids]);
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    const full = await properties(t.dm, t.campaign, ty.id, { alias }, tight);
    assert.deepEqual([full.statusCode, full.json()], [409, { error: "page_space", max: TIGHT, cap: "campaign", part: "links" }]);
    assert.equal((await stored(ty.id)).title, "Ty", "nothing stored");
    // With room, the first batch grows and the second changes nothing.
    await owner.query("update page_bytes set bytes = 0 where campaign_id = $1 and owner_id is null", [t.campaign]);
    assert.equal((await written(t.dm, t.campaign, ty.id, { alias }, tight)).values?.alias, alias);
    const { rows: after } = await owner.query<{ id: string; text_bytes: number }>("select id, text_bytes from pages where id = any($1::uuid[]) order by id", [ids]);
    assert.ok(after.slice(0, 100).every((r, i) => r.text_bytes > before[i]!.text_bytes), "each source of the first batch grew");
    assert.equal(after[100]!.text_bytes, before[100]!.text_bytes, "the second batch's source changed no byte");
    await bytesHold(t.campaign);
  });

  test("an alias that grows its sources at a full budget answers 409 page_space naming the links, an alias that shrinks them is stored, and a page nothing links is hidden whatever the budget (OPUS-32)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty Morrow");
    const source = await made(t.dm, t.campaign, "Source", "lore");
    const k = randomUUID();
    await saved(t.dm, t.campaign, source.id, newSave(0, doc(paragraph(text("See "), mention(k, "Ty Morrow"))), { [k]: ty.id }));
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    const full = await properties(t.dm, t.campaign, ty.id, { alias: ALIAS }, tight);
    assert.deepEqual([full.statusCode, full.json()], [409, { error: "page_space", max: TIGHT, cap: "campaign", part: "links" }]);
    assert.equal((await stored(ty.id)).title, "Ty Morrow");
    assert.deepEqual((await rows(source.id)).map((r) => r.label), ["Ty Morrow"]);
    assert.equal((await written(t.dm, t.campaign, ty.id, { alias: "Ty" }, tight)).values?.alias, "Ty", "a shorter label grows nothing");
    const lone = await made(t.dm, t.campaign, "Lone");
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    assert.equal((await written(t.dm, t.campaign, lone.id, { alias: "Someone Else Entirely" }, tight)).values?.alias, "Someone Else Entirely");
  });

  test("an alias's budget check leaves out every byte its own page grows, as a source of its own links and by the name itself, and refuses one byte past what the other sources leave, while a write that also changes a field spares only its growth as a source (M4C3-SOL-01)", async () => {
    /** A page that mentions itself, or not, and a source that mentions it, so the alias grows both. */
    const world = async (self = true) => {
      const t = await table();
      const ty = await made(t.dm, t.campaign, "Ty Morrow");
      const source = await made(t.dm, t.campaign, "Source", "lore");
      const [own, k] = [randomUUID(), randomUUID()];
      if (self) await saved(t.dm, t.campaign, ty.id, newSave(0, doc(paragraph(text("I am "), mention(own, "Ty Morrow"))), { [own]: ty.id }));
      else await saved(t.dm, t.campaign, ty.id, newSave(0, doc(paragraph(text("I am Ty Morrow")))));
      await saved(t.dm, t.campaign, source.id, newSave(0, doc(paragraph(text("See "), mention(k, "Ty Morrow"))), { [k]: ty.id }));
      return { ...t, ty, source };
    };
    const counted = async (id: string) => Number((await owner.query<{ text_bytes: string }>("select text_bytes from pages where id = $1", [id])).rows[0]!.text_bytes);
    // What the alias grows each page by, measured on a world of the same shape with room to spare.
    const measure = await world();
    const before = [await counted(measure.ty.id), await counted(measure.source.id)];
    await written(measure.dm, measure.campaign, measure.ty.id, { alias: ALIAS });
    const own = (await counted(measure.ty.id)) - before[0]!;
    const other = (await counted(measure.source.id)) - before[1]!;
    assert.ok(own > 0 && other > 0, `the alias grows both pages, ${own} and ${other} bytes`);
    const t = await world();
    const room = async (left: number) => owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT - left]);
    await room(other - 1);
    const over = await properties(t.dm, t.campaign, t.ty.id, { alias: ALIAS }, tight);
    assert.deepEqual([over.statusCode, over.json()], [409, { error: "page_space", max: TIGHT, cap: "campaign", part: "links" }]);
    assert.equal((await stored(t.ty.id)).title, "Ty Morrow");
    await room(other);
    assert.equal((await written(t.dm, t.campaign, t.ty.id, { alias: ALIAS }, tight)).values?.alias, ALIAS, "the other sources' growth fits to the byte, whatever the page grew");
    assert.equal(Number((await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [t.campaign])).rows[0]!.bytes), TIGHT + own);
    // An alias with a Status meets the budget for the page's own bytes, so only its growth as a source is spared: what
    // the same write grows a page that mentions no one, measured apart, counts against the budget with the source's.
    const plain = await world(false);
    const from = await counted(plain.ty.id);
    await written(plain.dm, plain.campaign, plain.ty.id, { alias: ALIAS, fields: { status: "dead" } });
    const named = (await counted(plain.ty.id)) - from;
    const both = await world();
    const leave = async (left: number) => owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [both.campaign, TIGHT - left]);
    await leave(named + other - 1);
    const past = await properties(both.dm, both.campaign, both.ty.id, { alias: ALIAS, fields: { status: "dead" } }, tight);
    assert.deepEqual([past.statusCode, past.json()], [409, { error: "page_space", max: TIGHT, cap: "campaign", part: "links" }]);
    await leave(named + other);
    assert.equal((await written(both.dm, both.campaign, both.ty.id, { alias: ALIAS, fields: { status: "dead" } }, tight)).values?.alias, ALIAS);
  });

  test("a real name written while an alias stands meets the free-disk stop, and an alias set with a new title meets the page's budget, since neither only hides (M4C3-SOL-02)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    await written(t.dm, t.campaign, ty.id, { alias: ALIAS });
    const longer = "Ty Morrow of the Salt Roads";
    const stopped = await properties(t.dm, t.campaign, ty.id, { title: longer, sawAlias: true }, lowDisk);
    assert.deepEqual([stopped.statusCode, stopped.json<{ error: string }>().error], [507, "storage_full"]);
    assert.equal((await read(t.dm, t.campaign, ty.id)).title, "Ty", "nothing stored");
    assert.equal((await written(t.dm, t.campaign, ty.id, { title: "T", sawAlias: true }, lowDisk)).title, "T", "a shorter real name frees bytes and goes");
    // A page nothing links, at a full budget: an alias alone is never refused for the page's own bytes, but one sent
    // with a new title is a change of the page's, refused whole.
    const lone = await made(t.dm, t.campaign, "Lone");
    const full = async () => owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    await full();
    const both = await properties(t.dm, t.campaign, lone.id, { alias: "Someone Else", title: "Lone Wanderer" }, tight);
    assert.deepEqual([both.statusCode, both.json()], [409, { error: "page_space", max: TIGHT, cap: "campaign" }]);
    assert.equal((await stored(lone.id)).title, "Lone", "nothing stored");
    await full();
    assert.equal((await written(t.dm, t.campaign, lone.id, { alias: "Someone Else" }, tight)).values?.alias, "Someone Else");
  });

  test("an alias that grows only a detached label meets the free-disk stop and the budget (M4D-ASTRA-17, M4-SEC-16)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty");
    const source = await made(t.dm, t.campaign, "Source", "lore");
    const k = randomUUID();
    await saved(t.dm, t.campaign, source.id, newSave(0, doc(paragraph(text("See "), mention(k, "Ty"))), { [k]: ty.id }));
    await saved(t.dm, t.campaign, source.id, newSave(1, doc(paragraph(text("Gone.")))));
    assert.deepEqual((await rows(source.id)).map((r) => [r.detached, r.label]), [[true, "Ty"]], "a detached row keeps its label");
    const stopped = await properties(t.dm, t.campaign, ty.id, { alias: ALIAS }, lowDisk);
    assert.deepEqual([stopped.statusCode, stopped.json<{ error: string }>().error], [507, "storage_full"]);
    assert.equal((await stored(ty.id)).title, "Ty", "nothing stored");
    const budget = (await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id is null", [t.campaign])).rows[0]!.bytes;
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    const full = await properties(t.dm, t.campaign, ty.id, { alias: ALIAS }, tight);
    assert.equal(full.statusCode, 409, full.body);
    assert.deepEqual((await rows(source.id)).map((r) => r.label), ["Ty"]);
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, budget]);
    await written(t.dm, t.campaign, ty.id, { alias: ALIAS });
    assert.deepEqual((await rows(source.id)).map((r) => r.label), [ALIAS], "the detached row's label is rewritten too");
    await bytesHold(t.campaign);
  });

  test("names:hide allows 20 writes that hide a name an hour per account and answers the 21st 429, while a write that hides nothing is never counted", async () => {
    const t = await table();
    const page = await made(t.dm, t.campaign, "Ty");
    for (let i = 0; i < NAMES_HIDE_PER_HOUR; i++) assert.equal((await properties(t.dm, t.campaign, page.id, { alias: `Alias ${i}` })).statusCode, 200);
    const refused = await properties(t.dm, t.campaign, page.id, { alias: "One more" });
    assert.deepEqual([refused.statusCode, refused.json()], [429, { error: "rate_limited", max: NAMES_HIDE_PER_HOUR, limit: "names:hide" }]);
    assert.equal((await written(t.dm, t.campaign, page.id, { title: "A new real name", sawAlias: true })).title, "A new real name", "a title hides nothing");
    assert.equal((await written(t.dm, t.campaign, page.id, await unaliased(t.dm, t.campaign, page.id))).values?.alias, null, "Remove alias hides nothing");
    assert.equal((await written(t.codm, t.campaign, page.id, { alias: "Another DM's" })).values?.alias, "Another DM's", "each account counts its own");
  });

  test("a hide refused after its slot was spent still counts, so 20 refused hides leave the 21st 429 (M4C3-ASTRA-03)", async () => {
    const t = await table();
    const ty = await made(t.dm, t.campaign, "Ty Morrow");
    const source = await made(t.dm, t.campaign, "Source", "lore");
    const k = randomUUID();
    await saved(t.dm, t.campaign, source.id, newSave(0, doc(paragraph(text("See "), mention(k, "Ty Morrow"))), { [k]: ty.id }));
    await owner.query("update page_bytes set bytes = $2 where campaign_id = $1 and owner_id is null", [t.campaign, TIGHT]);
    for (let i = 0; i < NAMES_HIDE_PER_HOUR; i++) {
      const res = await properties(t.dm, t.campaign, ty.id, { alias: `${ALIAS} ${i}` }, tight);
      assert.equal(res.json<{ error: string }>().error, "page_space");
    }
    const refused = await properties(t.dm, t.campaign, ty.id, { alias: "One more" }, tight);
    assert.deepEqual([refused.statusCode, refused.json()], [429, { error: "rate_limited", max: NAMES_HIDE_PER_HOUR, limit: "names:hide" }]);
  });

  test("a second hide while one runs in the campaign answers 429 busy at once, and other writes wait as before (M4C3-OPUS-4)", async () => {
    const t = await aliased();
    const ty = await made(t.dm, t.campaign, "Ty");
    const gate = heldAt(/^update page_links l set label = \$3 from pages p/);
    const held = await buildApp({ config: config(), pool: gate.pool, log, dist: null });
    try {
      const hiding = properties(t.dm, t.campaign, t.mira.id, { alias: ALIAS }, held);
      await Promise.race([gate.reached, hiding.then((res) => assert.fail(`answered ${res.statusCode} before its rewrite: ${res.body}`))]);
      const second = await Promise.race([properties(t.codm, t.campaign, ty.id, { alias: "Someone" }), delay(5_000).then(() => null)]);
      assert.ok(second !== null, "the second hide waited");
      assert.deepEqual([second.statusCode, second.json(), second.headers["retry-after"]], [429, { error: "busy" }, "2"]);
      assert.equal((await stored(ty.id)).title, "Ty", "nothing stored");
      gate.open();
      assert.equal((await hiding).statusCode, 200);
      assert.equal((await written(t.codm, t.campaign, ty.id, { alias: "Someone" })).values?.alias, "Someone", "once the first is done, the next goes");
    } finally {
      gate.open();
      await held.close();
    }
  });

  test("a Player's alias spends no slot and never asks for the campaign's lock alone, and an actor made a DM while their write waited runs it again as a hide (M4C3-ASTRA-03)", async () => {
    const t = await table();
    const mine = await made(t.bree, t.campaign, "My note");
    const slots = async (who: Who) => (await owner.query("select 1 from rate_events where key = $1", [`names:hide:${who.id}`])).rowCount;
    // Another transaction holds the campaign's lock shared, as any write does: an exclusive ask would wait on it.
    const blocker = await owner.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select pg_advisory_xact_lock_shared(hoard_campaign_lock($1::uuid))", [t.campaign]);
      const answer = await Promise.race([properties(t.bree, t.campaign, mine.id, { alias: "x" }), delay(3_000).then(() => null)]);
      assert.ok(answer !== null, "the Player's write waited on the campaign's lock");
      assert.equal(answer.statusCode, 400, answer.body);
    } finally {
      await blocker.query("rollback");
      blocker.release();
    }
    assert.equal(await slots(t.bree), 0, "no slot spent");
    // Corin reads as a Player when the slot would be spent, and is a DM when the write reads the role under the lock.
    const party = await made(t.dm, t.campaign, "Ty");
    await share(t.dm, t.campaign, party.id);
    const gate = heldAt(/^select pg_advisory_xact_lock_shared\(hoard_campaign_lock/);
    const held = await buildApp({ config: config(), pool: gate.pool, log, dist: null });
    try {
      const write = properties(t.corin, t.campaign, party.id, { alias: ALIAS }, held);
      await Promise.race([gate.reached, write.then((res) => assert.fail(`answered ${res.statusCode} before its lock: ${res.body}`))]);
      assert.equal(await slots(t.corin), 0, "a Player spent nothing");
      await owner.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [t.campaign, t.corin.id]);
      gate.open();
      const res = await write;
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json<{ properties: PageProperties }>().properties.values?.alias, ALIAS);
      assert.equal(await slots(t.corin), 1, "the hide path spent its slot");
      assert.equal((await stored(party.id)).title, ALIAS);
    } finally {
      gate.open();
      await held.close();
    }
  });

  test("a page-wide Other names write while a list only the DMs read stands is a hide, which moves a label off a name it took away, and an empty true list deletes it like null and hides nothing (M4C3-OPUS-3, B3-FABLE-13)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    const slots = async () => (await owner.query("select 1 from rate_events where key = $1", [`names:hide:${t.dm.id}`])).rowCount;
    // With no list only the DMs read, a page-wide names write hides nothing.
    await written(t.dm, t.campaign, mira.id, { otherNames: ["Harbormaster"], otherNamesBase: [] });
    await written(t.dm, t.campaign, mira.id, { otherNames: ["Harbormaster", "Old Mira"], otherNamesBase: ["Harbormaster"] });
    assert.equal(await slots(), 0);
    // The DMs' list holds Harbormaster too, and a mention picked by the page-wide name stores it.
    const hidden = canary("Nightjar");
    await written(t.dm, t.campaign, mira.id, { trueValues: { other_names: ["Harbormaster", hidden] }, trueNamesBase: [] });
    assert.equal(await slots(), 1);
    const notes = await made(t.dm, t.campaign, "Notes", "lore");
    await share(t.dm, t.campaign, notes.id);
    const h = randomUUID();
    await saved(t.dm, t.campaign, notes.id, newSave(0, doc(paragraph(text("Ask the "), mention(h, "Harbormaster"))), { [h]: mira.id }));
    assert.deepEqual((await rows(notes.id)).map((r) => r.label), ["Harbormaster"]);
    // The page-wide list lets it go, so only the DMs read that name now.
    await written(t.dm, t.campaign, mira.id, { otherNames: ["Old Mira"], otherNamesBase: ["Harbormaster", "Old Mira"] });
    assert.equal(await slots(), 2, "the page-wide write was a hide");
    assert.deepEqual((await rows(notes.id)).map((r) => r.label), ["Mira Vell"], "the label moved to the title");
    assert.deepEqual(names((await stored(notes.id)).body), [["mention", "Mira Vell"]]);
    assert.ok(!JSON.stringify(await read(t.bree, t.campaign, notes.id)).includes("Harbormaster"));
    // An empty true list deletes it as null does, and spends nothing.
    await written(t.dm, t.campaign, mira.id, { trueValues: { other_names: [] }, trueNamesBase: ["Harbormaster", hidden] });
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1 and part = 'other_names'", [mira.id])).rowCount, 0);
    assert.equal(await slots(), 2);
  });

  test("a page with an owner takes no alias or value only some read, and a Player writes neither", async () => {
    const t = await table();
    const mine = await made(t.bree, t.campaign, "My note");
    for (const body of [{ alias: "x" }, { trueValues: { status: "dead" } }]) {
      const res = await properties(t.bree, t.campaign, mine.id, body);
      assert.equal(res.statusCode, 400, res.body);
    }
    const party = await made(t.dm, t.campaign, "Ty");
    await share(t.dm, t.campaign, party.id);
    for (const body of [{ alias: "x" }, { trueValues: { status: "dead" } }]) assert.equal((await properties(t.bree, t.campaign, party.id, body)).statusCode, 403);
    assert.equal((await stored(party.id)).title, "Ty");
    assert.equal((await stored(mine.id)).title, "My note");
  });
});

/** A value's own time, by which a DM's answer says which value it is, read as the owner past the policies. */
async function valueAt(pageId: string, part: string): Promise<string | undefined> {
  const { rows } = await owner.query<{ at: Date; micros: number }>("select date_trunc('second', updated_at) as at, extract(microseconds from updated_at)::int % 1000000 as micros from page_true_values where page_id = $1 and part = $2", [pageId, part]);
  return rows[0] && `${rows[0].at.getTime() / 1_000}.${String(rows[0].micros).padStart(6, "0")}`;
}

describe("a value only the DMs see", () => {
  test("Status Alive for the party and Dead for the DMs marks each reader's Status, in the page, the list, the link map, the menu and the preview", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { fields: { status: "alive" } });
    const answer = await written(t.dm, t.campaign, t.mira.id, { trueValues: { status: "dead" } });
    assert.equal(answer.fields.status, "dead");
    assert.deepEqual(answer.values, { alias: null, fields: { status: "alive" }, parts: [{ part: "status", audience: "dms", readers: [], valueAt: await valueAt(t.mira.id, "status") }], linkedFrom: 1 });
    for (const [who, status] of [
      [t.dm, "dead"],
      [t.bree, "alive"],
      [t.vale, "alive"],
    ] as const) {
      assert.equal((await read(who, t.campaign, t.mira.id)).fields.status, status);
      assert.equal((await listed(who, t.campaign)).find((r) => r.id === t.mira.id)?.status, status);
      assert.equal((await read(who, t.campaign, t.docks.id)).links[t.a]?.status, status);
      assert.equal((await match(who, t.campaign, "mira")).find((p) => p.id === t.mira.id)?.status, status);
      assert.equal((await preview(who, t.campaign, t.mira.id)).status, status);
    }
    assert.ok(!JSON.stringify(await read(t.bree, t.campaign, t.mira.id)).includes("dead"));
    await bytesHold(t.campaign);
  });

  test("a DM's list says who sees a page that isn't the party's and a Status that only some see, and no Player's, no Viewer's and no preview's list says either", async () => {
    const t = await aliased();
    const [hidden, chosen] = [await made(t.dm, t.campaign, "Ty"), await made(t.dm, t.campaign, "Una")];
    const audience = async (page: string, body: object) => call("POST", `/api/campaigns/${t.campaign}/pages/${page}/audience`, t.dm, asShown(await read(t.dm, t.campaign, page), body));
    assert.equal((await audience(chosen.id, { audience: "chosen", readers: [t.bree.id] })).statusCode, 200);
    for (const page of [t.mira, hidden, chosen]) await written(t.dm, t.campaign, page.id, { fields: { status: "alive" }, trueValues: { status: "dead" } });
    const own = await made(t.bree, t.campaign, "Bree's own");
    const byId = (of: PageListRow["audience"]) => of && { kind: of.kind, readers: ("readers" in of ? of.readers : undefined)?.map((r) => r.id) };
    const facts = (row: PageListRow | undefined) => (row === undefined ? "no row" : { audience: byId(row.audience), status: byId(row.statusAudience) });
    const dms = { kind: "dms", readers: [] };
    for (const dm of [t.dm, t.codm]) {
      const rows = await rowsOf(dm, t.campaign);
      assert.deepEqual(facts(rows.get(t.mira.id)), { audience: undefined, status: dms }, "the party's page says nothing of who sees it");
      assert.deepEqual(facts(rows.get(hidden.id)), { audience: dms, status: dms });
      assert.deepEqual(facts(rows.get(chosen.id)), { audience: { kind: "chosen", readers: [t.bree.id] }, status: dms });
    }
    // Read as anyone else, no row has either fact, in its keys or in its values.
    const others: Array<[string, Map<string, PageListRow>, string[]]> = [
      ["Bree", await rowsOf(t.bree, t.campaign), [t.mira.id, chosen.id, own.id]],
      ["Corin", await rowsOf(t.corin, t.campaign), [t.mira.id]],
      ["the Viewer", await rowsOf(t.vale, t.campaign), [t.mira.id]],
      ["a preview as Bree", await rowsOf(t.dm, t.campaign, t.bree.id), [t.mira.id, chosen.id]],
      ["a preview as the party", await rowsOf(t.dm, t.campaign, PREVIEW_PARTY), [t.mira.id]],
    ];
    for (const [whose, rows, ids] of others) {
      assert.deepEqual([...rows.keys()].filter((id) => [t.mira.id, hidden.id, chosen.id, own.id].includes(id)).sort(), [...ids].sort(), whose);
      for (const row of rows.values()) assert.deepEqual(Object.keys(row).sort(), ["cover", "id", "otherName", "status", "title", "type", "updatedAt"], whose);
    }
    // A Status shared with a player names them, to a DM alone, one shared with the party is everybody's, and one taken away is none.
    assert.equal((await audience(t.mira.id, { audience: "chosen", readers: [t.bree.id], item: { kind: "field", key: "status" } })).statusCode, 200);
    await written(t.dm, t.campaign, hidden.id, { trueValues: { status: null } });
    const after = await rowsOf(t.dm, t.campaign);
    assert.deepEqual(facts(after.get(t.mira.id)), { audience: undefined, status: { kind: "chosen", readers: [t.bree.id] } });
    assert.deepEqual(facts(after.get(hidden.id)), { audience: dms, status: undefined });
    const brees = (await rowsOf(t.bree, t.campaign)).get(t.mira.id)!;
    assert.equal(brees.status, "dead");
    assert.ok(!("statusAudience" in brees));
    assert.equal((await audience(t.mira.id, { audience: "party", item: { kind: "field", key: "status" } })).statusCode, 200);
    assert.deepEqual(facts((await rowsOf(t.dm, t.campaign)).get(t.mira.id)), { audience: undefined, status: undefined });
  });

  test("a field with only a value the DMs see shows to them alone, and its change moves only their time", async () => {
    const t = await table();
    const hero = await made(t.dm, t.campaign, "Hero", "character");
    await share(t.dm, t.campaign, hero.id);
    const before = await read(t.bree, t.campaign, hero.id);
    await delay(5);
    const spy = canary("Spy");
    const answer = await written(t.dm, t.campaign, hero.id, { trueValues: { class: spy } });
    assert.equal(answer.fields.class, spy);
    assert.deepEqual(answer.values?.fields, {}, "no page-wide value");
    const bree = await read(t.bree, t.campaign, hero.id);
    assert.equal(bree.fields.class, undefined);
    assert.equal(bree.updatedAt, before.updatedAt, "Bree's time stays");
    assert.ok(new Date((await read(t.dm, t.campaign, hero.id)).updatedAt) > new Date(before.updatedAt));
    assert.ok(!JSON.stringify(bree).includes(spy));
    const gone = await written(t.dm, t.campaign, hero.id, { trueValues: { class: null } });
    assert.equal(gone.fields.class, undefined);
    assert.equal((await owner.query("select 1 from page_true_values where page_id = $1", [hero.id])).rowCount, 0);
    await bytesHold(t.campaign);
  });

  test("a Location only the DMs read is a pages field's value with link rows of its own, which no reader of the page-wide value reads, and each write and delete of either keeps to its own rows (section 5.10, M4C3-OPUS-9)", async () => {
    const t = await aliased();
    const salt = await made(t.dm, t.campaign, "Saltmere", "place");
    await share(t.dm, t.campaign, salt.id);
    const location = (page: Page | PageProperties) => (page.fields.location ?? []) as Array<{ link: string; text: string }>;
    // The party reads Mira at the Docks, and the DMs at Saltmere.
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: [{ pageId: t.docks.id }] } });
    const answer = await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ pageId: salt.id }] } });
    assert.deepEqual(location(answer).map((e) => e.text), ["Saltmere"], "the DM reads the value only they see");
    assert.deepEqual((answer.values?.fields.location as Array<{ text: string }>).map((e) => e.text), ["The Docks"], "beside the page-wide one");
    const wide = (await rows(t.mira.id)).filter((r) => r.source_part === "location");
    const { rows: scoped } = await owner.query<{ id: string; source_value: string | null; target_page_id: string; label: string; sentence: string }>(
      "select id, source_value, target_page_id, label, sentence from page_links where source_page_id = $1 and source_part = 'location' order by source_value nulls first",
      [t.mira.id],
    );
    assert.equal(wide.length, 2);
    const { rows: truth } = await owner.query<{ id: string }>("select id from page_true_values where page_id = $1 and part = 'location'", [t.mira.id]);
    assert.deepEqual(
      scoped.map((r) => [r.source_value, r.target_page_id, r.label, r.sentence]),
      [
        [null, t.docks.id, "The Docks", "Location: The Docks"],
        [truth[0]!.id, salt.id, "Saltmere", "Location: Saltmere"],
      ],
      "each value has its own row, the narrower one carrying its ID",
    );
    const dm = await read(t.dm, t.campaign, t.mira.id);
    assert.deepEqual(Object.values(dm.links).map((l) => l.title).sort(), ["Saltmere", "The Docks"]);
    for (const reader of [t.bree, t.vale]) {
      const page = await read(reader, t.campaign, t.mira.id);
      assert.deepEqual(location(page).map((e) => e.text), ["The Docks"]);
      assert.deepEqual(Object.values(page.links).map((l) => l.title), ["The Docks"]);
      assert.deepEqual((await linkedFrom(reader, t.campaign, salt.id)).map((l) => l.sentence), [], "no reader of the page-wide value reads the DMs' sentence");
      assert.deepEqual((await linkedFrom(reader, t.campaign, t.docks.id)).filter((l) => l.pageId === t.mira.id).map((l) => l.sentence), ["Location: The Docks"]);
    }
    assert.deepEqual((await linkedFrom(t.dm, t.campaign, salt.id)).map((l) => l.sentence), ["Location: Saltmere"]);
    // The page-wide value names Saltmere too: a row of its own, never the DMs' value's, which keeps its handle.
    const narrowHandle = scoped[1]!.id;
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: [{ pageId: salt.id }] } });
    const both = await owner.query<{ id: string; source_value: string | null }>("select id, source_value from page_links where source_page_id = $1 and source_part = 'location' and target_page_id = $2 order by source_value nulls first", [t.mira.id, salt.id]);
    assert.equal(both.rows.length, 2);
    assert.equal(both.rows[1]!.id, narrowHandle);
    assert.deepEqual((await linkedFrom(t.bree, t.campaign, salt.id)).map((l) => l.sentence), ["Location: Saltmere"], "Bree reads the page-wide sentence alone");
    // A kept handle of the other value is no handle of this one.
    const crossed = await properties(t.dm, t.campaign, t.mira.id, { fields: { location: [{ link: narrowHandle }] } });
    assert.deepEqual([crossed.statusCode, crossed.json<{ error: string }>().error], [400, "link_refused"]);
    const back = await properties(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ link: both.rows[0]!.id }] } });
    assert.deepEqual([back.statusCode, back.json<{ error: string }>().error], [400, "link_refused"]);
    // Deleting the page-wide value leaves the DMs' value and its row, and deleting theirs leaves no row of it.
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: null } });
    assert.deepEqual((await owner.query("select id from page_links where source_page_id = $1 and source_part = 'location'", [t.mira.id])).rows, [{ id: narrowHandle }]);
    assert.deepEqual(location(await read(t.dm, t.campaign, t.mira.id)).map((e) => e.link), [narrowHandle]);
    await bytesHold(t.campaign);
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: null } });
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1 and source_part = 'location'", [t.mira.id])).rowCount, 0);
    await bytesHold(t.campaign);
  });

  test("a writer's labels hold each pages field entry's stored label beside each mention's, in a read and in a body save's and a properties write's answers, and the label of a Location only the DMs read reaches a DM alone, never a Player, a Viewer or a preview, whose policies leave its row out (M4C3-SOL-07)", async () => {
    const t = await aliased();
    const salt = await made(t.dm, t.campaign, canary("Saltmere"), "place");
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: [{ pageId: t.docks.id }] } });
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ pageId: salt.id }] } });
    const { rows: located } = await owner.query<{ id: string; source_value: string | null; label: string }>(
      "select id, source_value, label from page_links where source_page_id = $1 and source_part = 'location' order by source_value nulls first",
      [t.mira.id],
    );
    const [wide, narrow] = located;
    assert.ok(wide && narrow && wide.source_value === null && narrow.source_value !== null);
    const all = { [wide.id]: "The Docks", [narrow.id]: salt.title };
    assert.deepEqual([wide.label, narrow.label], ["The Docks", salt.title], "each entry's row holds the text its value stores");
    // The Docks mentions Mira in its public text and in a secret, and Mira's Location names it: one map of every row.
    assert.deepEqual((await read(t.dm, t.campaign, t.mira.id)).labels, all);
    assert.deepEqual((await read(t.dm, t.campaign, t.docks.id)).labels, Object.fromEntries([t.a, t.b].sort().map((h) => [h, t.real])));
    const saved = await save(t.codm, t.campaign, t.mira.id, newSave((await stored(t.mira.id)).body_rev, doc(paragraph(text("A note.")))));
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json<{ labels: Record<string, string> }>().labels, all, "a body save's answer, which holds no fields");
    const wrote = await properties(t.codm, t.campaign, t.mira.id, { fields: { status: "dead" } });
    assert.equal(wrote.statusCode, 200, wrote.body);
    assert.deepEqual(wrote.json<{ labels?: Record<string, string> }>().labels, all);
    // Bree and Vale read the page, and no answer to either carries labels, nor any preview's.
    for (const reader of [t.bree, t.vale]) assert.equal((await read(reader, t.campaign, t.mira.id)).labels, undefined);
    for (const preview of [PREVIEW_PARTY, t.bree.id]) {
      const headers = { "sec-fetch-site": "same-origin", cookie: `hoard=${t.dm.cookie}`, [PAGE_SESSION_HEADER]: t.dm.session, [PREVIEW_HEADER]: preview };
      const res = await app.inject({ method: "GET", url: `/api/campaigns/${t.campaign}/pages/${t.mira.id}`, remoteAddress: freshIp(), headers });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.json<{ page: Page }>().page.labels, undefined, `a preview as ${preview}`);
    }
    // Under their own policies, the row of the value only the DMs read is none of theirs, should anything read it.
    const labelsAs = (account: string, preview: string | null) =>
      preview === null
        ? withScope(pool, { account, campaign: t.campaign }, (tx) => projectLabels(tx, t.campaign, t.mira.id))
        : withReadOnlyScope(pool, { account, campaign: t.campaign }, async (tx) => {
            await setPreview(tx, preview);
            return projectLabels(tx, t.campaign, t.mira.id);
          });
    assert.deepEqual(await labelsAs(t.codm.id, null), all, "a co-DM reads every row");
    for (const [who, labels] of [
      ["Bree", await labelsAs(t.bree.id, null)],
      ["Vale", await labelsAs(t.vale.id, null)],
      ["a preview as the party", await labelsAs(t.dm.id, PREVIEW_PARTY)],
      ["a preview as Bree", await labelsAs(t.dm.id, t.bree.id)],
    ] as const) {
      assert.deepEqual(labels, { [wide.id]: "The Docks" }, who);
    }
  });

  test("a Location only the DMs read takes the alias of the page it names, raising no time, is copied by Duplicate with new handles and rows of its own, and goes with its field on Change type (D-261206-43, M4C3-OPUS-6, M4C3-OPUS-9)", async () => {
    const t = await aliased();
    const salt = await made(t.dm, t.campaign, canary("Saltmere"), "place");
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ pageId: salt.id }] } });
    const before = await owner.query<{ updated_at: Date }>("select updated_at from page_true_values where page_id = $1 and part = 'location'", [t.mira.id]);
    await written(t.dm, t.campaign, salt.id, { alias: "The Salt Cellar" });
    const { rows: truth } = await owner.query<{ id: string; value: Array<{ link: string; text: string }>; updated_at: Date }>("select id, value, updated_at from page_true_values where page_id = $1 and part = 'location'", [t.mira.id]);
    assert.deepEqual(truth[0]!.value.map((e) => e.text), ["The Salt Cellar"], "the rewrite sets the DMs' entry to the alias");
    assert.equal(truth[0]!.updated_at.getTime(), before.rows[0]!.updated_at.getTime(), "and raises no time");
    const { rows: row } = await owner.query<{ label: string; sentence: string }>("select label, sentence from page_links where source_page_id = $1 and source_value = $2", [t.mira.id, truth[0]!.id]);
    assert.deepEqual(row.map((r) => [r.label, r.sentence]), [["The Salt Cellar", "Location: The Salt Cellar"]]);
    await bytesHold(t.campaign);
    // Duplicate: the copy's value only the DMs read has a new ID and new handles, each with a row of the copy carrying it.
    const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/duplicate`, t.dm);
    assert.equal(res.statusCode, 201, res.body);
    const copy = res.json<{ page: Page }>().page;
    const { rows: copied } = await owner.query<{ id: string; value: Array<{ link: string; text: string }> }>("select id, value from page_true_values where page_id = $1 and part = 'location'", [copy.id]);
    assert.notEqual(copied[0]!.id, truth[0]!.id);
    assert.notEqual(copied[0]!.value[0]!.link, truth[0]!.value[0]!.link);
    const { rows: copyRows } = await owner.query<{ id: string; source_value: string; target_page_id: string; label: string }>("select id, source_value, target_page_id, label from page_links where source_page_id = $1 and source_part = 'location'", [copy.id]);
    assert.deepEqual(copyRows.map((r) => [r.id, r.source_value, r.target_page_id, r.label]), [[copied[0]!.value[0]!.link, copied[0]!.id, salt.id, "The Salt Cellar"]]);
    assert.equal(copy.links[copied[0]!.value[0]!.link]?.pageId, salt.id);
    await bytesHold(t.campaign);
    // Change type drops the value with its rows.
    const changed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/type`, t.dm, { type: "lore" });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1 and source_part = 'location'", [t.mira.id])).rowCount, 0);
    await bytesHold(t.campaign);
  });

  test("each pages value keeps a sentence of its own beside body rows that hold 128 KiB, the page-wide one's and the DMs' alike, written in either order, and none moves when another is written, deleted, dropped by Change type or saved around, or when the page is copied (M4C3-OPUS-9, M4C3-OPUS-11, M4C3-SOL-06)", async () => {
    const t = await aliased();
    const salt = await made(t.dm, t.campaign, "Saltmere", "place");
    const tide = await made(t.dm, t.campaign, "The Tide", "faction");
    // Body rows whose sentences hold 128 KiB, seeded as the owner, more than any save stores now.
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
       select $1, gen_random_uuid(), $2, 'body', $3, repeat('s', 1024), 0, 1 from generate_series(1, 128) g`,
      [t.mira.id, t.campaign, t.docks.id],
    );
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [t.mira.id]);
    const sentences = async (page: string) => {
      const { rows: found } = await owner.query<{ part: string; sentence: string }>(
        `select case when source_value is not null then source_part || ' only' else source_part end as part, sentence
           from page_links where source_page_id = $1 and source_part <> 'body' order by 1`,
        [page],
      );
      return Object.fromEntries(found.map((r) => [r.part, r.sentence]));
    };
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ pageId: salt.id }] } });
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: [{ pageId: t.docks.id }] } });
    const both = { location: "Location: The Docks", "location only": "Location: Saltmere" };
    assert.deepEqual(await sentences(t.mira.id), both);
    // Written in one request, in either order, each is the same.
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: null }, trueValues: { location: null } });
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { location: [{ pageId: salt.id }] }, fields: { location: [{ pageId: t.docks.id }] } });
    assert.deepEqual(await sentences(t.mira.id), both);
    await written(t.dm, t.campaign, t.mira.id, { trueValues: { factions: [{ pageId: tide.id }] } });
    assert.deepEqual(await sentences(t.mira.id), { ...both, "factions only": "Factions: The Tide" });
    await written(t.dm, t.campaign, t.mira.id, { fields: { location: null } });
    assert.deepEqual(await sentences(t.mira.id), { "factions only": "Factions: The Tide", "location only": "Location: Saltmere" });
    await written(t.dm, t.campaign, t.mira.id, { fields: { factions: [{ pageId: tide.id }], location: [{ pageId: t.docks.id }] } });
    await saved(t.dm, t.campaign, t.mira.id, newSave((await stored(t.mira.id)).body_rev, doc(paragraph(text("Saved again.")))));
    const all = { ...both, factions: "Factions: The Tide", "factions only": "Factions: The Tide" };
    assert.deepEqual(await sentences(t.mira.id), all);
    const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/duplicate`, t.dm);
    assert.equal(res.statusCode, 201, res.body);
    assert.deepEqual(await sentences(res.json<{ page: Page }>().page.id), all, "the copy stores what a write of each value would");
    // An Item keeps the Location, both values of it as they were, and drops the Factions.
    const changed = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/type`, t.dm, { type: "item" });
    assert.equal(changed.statusCode, 200, changed.body);
    assert.deepEqual(await sentences(t.mira.id), both);
    await bytesHold(t.campaign);
  });

  test("a value the field's kind does not take and a key the type lacks are refused, and Change type drops a value with the field it belonged to", async () => {
    const t = await aliased();
    for (const trueValues of [{ status: "sleeping" }, { nope: "x" }, { location: ["Saltmere"] }, { location: [{ pageId: t.mira.id }] }]) {
      const res = await properties(t.dm, t.campaign, t.mira.id, { trueValues });
      assert.equal(res.statusCode, 400, res.body);
    }
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS, trueValues: { status: "dead" } });
    const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/type`, t.dm, { type: "lore" });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(res.json<{ dropped: string[] }>().dropped.includes("status"));
    const parts = (await owner.query<{ part: string }>("select part from page_true_values where page_id = $1 order by part", [t.mira.id])).rows.map((r) => r.part);
    assert.deepEqual(parts, ["title"], "the real name stays, as the title is no field");
  });

  test("Other names only the DMs read take their base, never match for a reader, and move every label to the title (D-261206-43, M4-NAMES-BASE)", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { otherNames: ["Harbormaster"], otherNamesBase: [] });
    const notes = await made(t.dm, t.campaign, "Notes", "lore");
    const h = randomUUID();
    await saved(t.dm, t.campaign, notes.id, newSave(0, doc(paragraph(text("Ask the "), mention(h, "Harbormaster"))), { [h]: t.mira.id }));
    assert.deepEqual((await rows(notes.id)).map((r) => r.label), ["Harbormaster"]);
    const hidden = canary("Nightjar");
    const answer = await written(t.dm, t.campaign, t.mira.id, { otherNames: [], otherNamesBase: ["Harbormaster"], trueValues: { other_names: ["Harbormaster", hidden] }, trueNamesBase: [] });
    assert.deepEqual(answer.fields.other_names, ["Harbormaster", hidden]);
    assert.deepEqual((await rows(notes.id)).map((r) => r.label), [t.real], "the label moved to the title");
    assert.deepEqual(names((await stored(notes.id)).body), [["mention", t.real]]);
    for (const q of ["nightjar", "harbormaster"]) {
      assert.deepEqual(await match(t.bree, t.campaign, q), [], `${q} matches nothing for Bree`);
      assert.deepEqual((await match(t.dm, t.campaign, q)).map((p) => [p.id, p.text]), [[t.mira.id, t.real]], "the DM finds it, and a mention picked from it stores the title");
    }
    assert.equal((await read(t.bree, t.campaign, t.mira.id)).fields.other_names, undefined);
    assert.deepEqual((await preview(t.bree, t.campaign, t.mira.id)).otherNames, []);
    const stale = await properties(t.dm, t.campaign, t.mira.id, { trueValues: { other_names: ["Other"] }, trueNamesBase: [] });
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "names_changed", names: ["Harbormaster", hidden] }]);
    assert.ok(!JSON.stringify(await read(t.bree, t.campaign, t.mira.id)).includes(hidden));
  });
});

describe("Other names only the DMs read, revealed and hidden", () => {
  test("reveal to a chosen Player and hide again through the audience route, a Player's @ menu matching a true name only while it reaches them, and every label unchanged throughout", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    await share(t.dm, t.campaign, mira.id);
    await written(t.dm, t.campaign, mira.id, { otherNames: ["Harbormaster"], otherNamesBase: [] });
    const hidden = canary("Nightjar");
    await written(t.dm, t.campaign, mira.id, { trueValues: { other_names: ["Harbormaster", hidden] }, trueNamesBase: [] });
    const notes = await made(t.dm, t.campaign, "Notes", "lore");
    await share(t.dm, t.campaign, notes.id);
    const [byName, byTitle] = [randomUUID(), randomUUID()];
    await saved(t.dm, t.campaign, notes.id, newSave(0, doc(paragraph(mention(byName, "Harbormaster"), text(" and "), mention(byTitle, "Mira Vell"))), { [byName]: mira.id, [byTitle]: mira.id }));
    const labels = async () => [(await rows(notes.id)).map((r) => [r.id, r.label]), names((await stored(notes.id)).body)];
    const before = await labels();
    const finds = async (who: Who) => (await match(who, t.campaign, hidden.toLowerCase())).map((p) => p.id);
    assert.deepEqual([await finds(t.bree), await finds(t.corin)], [[], []], "only the DMs read the name");
    const item = { kind: "field", key: "other_names" };
    const reveal = async (body: object) => {
      const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${mira.id}/audience`, t.dm, asShown(await read(t.dm, t.campaign, mira.id), body));
      assert.equal(res.statusCode, 200, res.body);
      return res.json<{ audience: { kind: string; readers?: Array<{ id: string }> } }>().audience;
    };
    const shown = await reveal({ audience: "chosen", readers: [t.bree.id], item });
    assert.deepEqual([shown.kind, shown.readers?.map((r) => r.id)], ["chosen", [t.bree.id]]);
    assert.deepEqual(await finds(t.bree), [mira.id], "Bree finds the page by the name revealed to her");
    assert.deepEqual(await finds(t.corin), [], "Corin does not");
    assert.deepEqual((await read(t.bree, t.campaign, mira.id)).fields.other_names, ["Harbormaster", hidden], "Bree reads the list in place of the page-wide one");
    assert.deepEqual((await read(t.corin, t.campaign, mira.id)).fields.other_names, ["Harbormaster"]);
    assert.deepEqual(await labels(), before, "a reveal moves no label");
    const history = (await call("GET", `/api/campaigns/${t.campaign}/pages/${mira.id}/history`, t.dm)).json<{ changes: Array<{ item: string; key?: string }> }>().changes;
    assert.deepEqual(history.filter((c) => c.item === "field").map((c) => c.key), ["other_names"]);
    const back = await reveal({ audience: "dms", item });
    assert.equal(back.kind, "dms");
    assert.deepEqual(await finds(t.bree), [], "hidden again, the name finds nothing for her");
    assert.equal(JSON.stringify(await read(t.bree, t.campaign, mira.id)).includes(hidden), false);
    assert.deepEqual(await labels(), before, "a hide moves no label");
    // Revealed to the party, every Player and the Viewer finds it.
    await reveal({ audience: "party", item });
    for (const who of [t.bree, t.corin, t.vale]) assert.deepEqual(await finds(who), [mira.id]);
    assert.deepEqual(await labels(), before);
  });
});

describe("labels a save sets", () => {
  test("a kept mention whose label outgrows the text the save sent meets the body's bound after the label is set, and one that fits to the byte is stored (B3-FABLE-4)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    const page = await made(t.dm, t.campaign, "Notes", "lore");
    const h = randomUUID();
    await saved(t.dm, t.campaign, page.id, newSave(0, doc(paragraph(mention(h, "Mira Vell"))), { [h]: mira.id }));
    // The editor sends "Mira" for the handle, which takes its row's label, 5 bytes longer, before the bound is checked.
    const filled = (pad: number) => doc(paragraph(text("See "), mention(h, "Mira"), text(".")), ...[0, 1, 2].map(() => paragraph(text("x".repeat(80_000)))), paragraph(text("y".repeat(pad))));
    const size = byteLength(JSON.stringify(filled(1_000)));
    const over = await save(t.dm, t.campaign, page.id, newSave(1, filled(1_000 + BODY_MAX_BYTES - 4 - size)));
    assert.equal(over.statusCode, 400, over.body);
    assert.equal(over.json<{ error: string }>().error, "page_too_big");
    await saved(t.dm, t.campaign, page.id, newSave(1, filled(1_000 + BODY_MAX_BYTES - 5 - size)));
    assert.equal(byteLength(JSON.stringify((await stored(page.id)).body)), BODY_MAX_BYTES);
  });

  test("a handle a page link and a mention both name is refused, in the document sent and against a kept secret, and so is a page link under a mention's row, so Linked from keeps a typed link's words before and after a hide (M4C3-ASTRA-11, M4C3-ASTRA-05)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    const page = await made(t.dm, t.campaign, "Notes", "lore");
    for (const p of [mira, page]) await share(t.dm, t.campaign, p.id);
    const refusedAs = async (input: Save, error: string) => {
      const res = await save(t.dm, t.campaign, page.id, input);
      assert.equal(res.statusCode, 400, res.body);
      assert.equal(res.json<{ error: string }>().error, error);
    };
    // One document naming a handle as a public page link and as a secret's mention.
    const [h, s] = [randomUUID(), randomUUID()];
    await refusedAs(newSave(0, doc(paragraph(text("Ask "), text("her", pageLink(h)), text(".")), secret(s, paragraph(text("Only "), mention(h, "Mira Vell"), text(" knows.")))), { [h]: mira.id }), "invalid_body");
    assert.deepEqual(await rows(page.id), [], "nothing is stored");
    // A typed link and a mention under handles of their own are stored, the link's row with no label.
    const [l, m] = [randomUUID(), randomUUID()];
    const body = doc(paragraph(text("Ask "), text("her", pageLink(l)), text(".")), secret(s, paragraph(text("Only "), mention(m, "Mira Vell"), text(" knows."))));
    await saved(t.dm, t.campaign, page.id, newSave(0, body, { [l]: mira.id, [m]: mira.id }));
    assert.deepEqual(new Map((await rows(page.id)).map((r) => [r.id, r.label])), new Map([[l, null], [m, "Mira Vell"]]));
    // The secret kept from its stored body, and its mention's handle sent as a public page link.
    await refusedAs(newSave(1, doc(paragraph(text("Ask "), text("her", pageLink(m)), text(".")))), "invalid_body");
    // A page link under the row of a mention the save leaves out, whose label says it is a mention's.
    const [p2, q] = [randomUUID(), randomUUID()];
    const other = await made(t.dm, t.campaign, "Ledger", "lore");
    await saved(t.dm, t.campaign, other.id, newSave(0, doc(paragraph(text("Ask "), mention(q, "Mira Vell"), text("."))), { [q]: mira.id }));
    const reused = await save(t.dm, t.campaign, other.id, newSave(1, doc(paragraph(text("Ask "), text("her", pageLink(q)), text(" "), mention(p2, "Mira Vell"))), { [p2]: mira.id }));
    assert.equal(reused.statusCode, 400, reused.body);
    assert.deepEqual(reused.json<{ error: string; links: string[] }>().links, [q]);
    // Linked from keeps the typed words of the page link, before and after a hide, for every reader.
    const words = async (who: Who) => (await linkedFrom(who, t.campaign, mira.id)).filter((x) => x.pageId === page.id).map((x) => [x.sentence, x.sentence.slice(x.at, x.at + x.length)]);
    assert.deepEqual(await words(t.bree), [["Ask her.", "her"]]);
    await written(t.dm, t.campaign, mira.id, { alias: ALIAS });
    assert.deepEqual(await words(t.bree), [["Ask her.", "her"]]);
    assert.ok((await words(t.dm)).some(([sentence, own]) => sentence === "Ask her." && own === "her"), JSON.stringify(await words(t.dm)));
  });

  test("Linked from marks a page link's words whole over a name and a line break in them, the name as each reader reads it, and a row stored with half of them is whole again after its page's next save (D-261225-27)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    const corvin = await made(t.dm, t.campaign, "Corvin");
    const page = await made(t.dm, t.campaign, "Notes", "lore");
    for (const p of [mira, corvin, page]) await share(t.dm, t.campaign, p.id);
    await written(t.dm, t.campaign, mira.id, { alias: ALIAS });
    const [l, m] = [randomUUID(), randomUUID()];
    const body = doc(paragraph(text("At "), text("the old ", pageLink(l)), mention(m, "Mira Vell"), text(" gate", pageLink(l)), { type: "hardBreak" }, text("by the sea", pageLink(l)), { type: "hardBreak" }, text("at dusk.")));
    await saved(t.dm, t.campaign, page.id, newSave(0, body, { [l]: corvin.id, [m]: mira.id }));
    const words = async (who: Who) => (await linkedFrom(who, t.campaign, corvin.id)).map((x) => [x.sentence, x.sentence.slice(x.at, x.at + x.length)]);
    const whole = (title: string) => [[`At the old ${title} gate by the sea at dusk.`, `the old ${title} gate by the sea`]];
    assert.deepEqual(await words(t.dm), whole("Mira Vell"), "a DM reads the real name");
    assert.deepEqual(await words(t.bree), whole(ALIAS), "a Player reads the alias");
    await owner.query("update page_links set sentence_len = 8 where source_page_id = $1 and id = $2", [page.id, l]);
    assert.equal((await words(t.bree))[0]?.[1], "the old ", "a row stored with half of them reads as it was stored");
    await saved(t.dm, t.campaign, page.id, newSave(1, body));
    assert.deepEqual(await words(t.bree), whole(ALIAS));
    await bytesHold(t.campaign);
  });

  test("a forged label stores the server's, a new mention picked by a page-wide Other name stores that name, and one whose text matches none stores the title (D-261206-46, D-261206-49)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira Vell");
    await written(t.dm, t.campaign, mira.id, { otherNames: ["Harbormaster"], otherNamesBase: [] });
    await written(t.dm, t.campaign, mira.id, { trueValues: { other_names: ["Nightjar"] }, trueNamesBase: [] });
    const page = await made(t.dm, t.campaign, "Notes", "lore");
    const [byName, forged, hidden] = [randomUUID(), randomUUID(), randomUUID()];
    const sent = doc(paragraph(mention(byName, "harbormaster"), text(" and "), mention(forged, "Anything at all"), text(" and "), mention(hidden, "Nightjar")));
    await saved(t.dm, t.campaign, page.id, newSave(0, sent, { [byName]: mira.id, [forged]: mira.id, [hidden]: mira.id }));
    const labels = new Map((await rows(page.id)).map((r) => [r.id, r.label]));
    assert.equal(labels.get(byName), "Harbormaster", "a page-wide Other name picked stays as stored");
    assert.equal(labels.get(forged), "Mira Vell", "other text takes the title");
    assert.equal(labels.get(hidden), "Mira Vell", "a hidden Other name is never a label");
    assert.deepEqual(names((await stored(page.id)).body), [
      ["mention", "Harbormaster"],
      ["mention", "Mira Vell"],
      ["mention", "Mira Vell"],
    ]);
    // Each row's sentence marks the other mentions it holds.
    for (const row of await rows(page.id)) {
      assert.deepEqual(
        (row.sentence_marks ?? []).map(([handle]) => handle).sort(),
        [byName, forged, hidden].filter((handle) => handle !== row.id).sort(),
      );
    }
    // A kept handle's forged text stores its row's label.
    await saved(t.dm, t.campaign, page.id, newSave(1, doc(paragraph(mention(byName, "Forged again"), text(" and "), mention(forged, "Nightjar"), text(" and "), mention(hidden, "x")))));
    assert.deepEqual(names((await stored(page.id)).body), [
      ["mention", "Harbormaster"],
      ["mention", "Mira Vell"],
      ["mention", "Mira Vell"],
    ]);
    await bytesHold(t.campaign);
  });

  test("a mention whose handle has no row, or a detached row with no label, answers link_refused, and a page link with no row stays the dead link it was (M4C1-OPUS-8)", async () => {
    const t = await table();
    const mira = await made(t.dm, t.campaign, "Mira");
    const page = await made(t.dm, t.campaign, "Notes", "lore");
    const rowless = randomUUID();
    const refused = await save(t.dm, t.campaign, page.id, newSave(0, doc(paragraph(mention(rowless, "Mira")))));
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: "link_refused", links: [rowless] }]);
    // A detached row from before milestone 4c, its label null.
    const old = randomUUID();
    await owner.query(
      "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at) values ($1, $2, $3, 'body', $4, '', 0, 0, now())",
      [page.id, old, t.campaign, mira.id],
    );
    const back = await save(t.dm, t.campaign, page.id, newSave(0, doc(paragraph(mention(old, "Mira")))));
    assert.deepEqual([back.statusCode, back.json()], [400, { error: "link_refused", links: [old] }]);
    // The same handles as page links: one reattaches and the other stays dead, as milestone 3's do.
    await saved(t.dm, t.campaign, page.id, newSave(0, doc(paragraph(text("Mira", pageLink(old)), text(" and "), text("lost", pageLink(rowless))))));
    assert.deepEqual((await rows(page.id)).map((r) => [r.id, r.detached, r.label]), [[old, false, null]]);
  });

  test("a sentence stored before milestone 4c reads its own words as the viewer's title, and an alias gives it its marks without a save of its source (OPUS-28, M4-SEC-10)", async () => {
    const t = await aliased();
    const corvin = await made(t.dm, t.campaign, "Corvin", "person");
    await share(t.dm, t.campaign, corvin.id);
    const rev = (await stored(t.docks.id)).body_rev;
    const c = randomUUID();
    await saved(t.dm, t.campaign, t.docks.id, newSave(rev, doc(paragraph(text("Ask "), mention(t.a, t.real), text(" and "), mention(c, "Corvin"), text(" at dawn.")), secret(t.s, paragraph(text("Only "), mention(t.b, t.real), text(" knows.")))), { [c]: corvin.id }));
    // The source's rows as milestone 4b stored them: no marks.
    await owner.query("update page_links set sentence_marks = null where source_page_id = $1", [t.docks.id]);
    assert.deepEqual(ownWords(await linkedFrom(t.bree, t.campaign, t.mira.id)), [t.real]);
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS });
    assert.ok((await rows(t.docks.id)).every((r) => Array.isArray(r.sentence_marks)), "the rewrite gave every attached row its marks");
    assert.deepEqual((await linkedFrom(t.bree, t.campaign, corvin.id)).map((l) => l.sentence), [`Ask ${ALIAS} and Corvin at dawn.`], "a neighbor's sentence reads the alias too");
    assert.deepEqual(ownWords(await linkedFrom(t.bree, t.campaign, t.mira.id)), [ALIAS]);
    assert.equal((await linkedFrom(t.dm, t.campaign, corvin.id))[0]?.sentence, `Ask ${t.real} and Corvin at dawn.`);
  });
});

describe("Duplicate", () => {
  test("copies each value only some read as only the DMs, the real name with (copy) and the alias as it stands, and each row's label", async () => {
    const t = await aliased();
    await written(t.dm, t.campaign, t.mira.id, { alias: ALIAS, trueValues: { status: "dead" } });
    await owner.query("update page_true_values set audience = 'party' where page_id = $1 and part = 'status'", [t.mira.id]);
    const res = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.mira.id}/duplicate`, t.dm);
    assert.equal(res.statusCode, 201, res.body);
    const copy = res.json<{ page: Page }>().page;
    assert.equal(copy.title, `${t.real} (copy)`);
    assert.deepEqual(copy.values, {
      alias: ALIAS,
      fields: {},
      parts: [
        { part: "status", audience: "dms", readers: [], valueAt: await valueAt(copy.id, "status") },
        { part: "title", audience: "dms", readers: [], valueAt: await valueAt(copy.id, "title") },
      ],
      linkedFrom: 0,
    });
    assert.equal(copy.fields.status, "dead");
    const docks = await call("POST", `/api/campaigns/${t.campaign}/pages/${t.docks.id}/duplicate`, t.dm);
    assert.equal(docks.statusCode, 201, docks.body);
    const copied = docks.json<{ page: Page }>().page;
    assert.deepEqual((await rows(copied.id)).map((r) => r.label), [ALIAS, ALIAS]);
    assert.deepEqual(names(copied.body), [["mention", ALIAS]], "the copy's mentions hold their stored labels");
    assert.equal(Object.values(copied.links)[0]?.title, t.real, "and the DM's map draws the real name");
    await bytesHold(t.campaign);
  });
});

describe("canaries", () => {
  test("no real name or hidden value reaches a log line", () => {
    const logged = log.lines.join("");
    for (const name of canaries) assert.ok(!logged.includes(name), `a log line holds ${name}`);
  });
});
