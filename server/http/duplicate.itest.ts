import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, insertPage, ownerPool, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { PAGE_WRITES_PER_MINUTE } from "../pages/writes.ts";
import { LogCapture } from "../testing.ts";

/**
 * **Duplicate** through its route (docs/design/m4-audiences.md, sections
 * 4, 5.6, 6 and 7, Appendices C to E and J, and section 12's Duplicate
 * row, with Read only, Every route every role, Logs and CSRF for the
 * route). Every request runs as the app's own role. The campaigns,
 * members, pages and links a test starts from are made as the owner.
 * server/pages/duplicate.prop.itest.ts checks the copy's handles and rows
 * over random bodies and fields, and the twins of
 * server/http/twins.prop.itest.ts run the route for every viewer.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** Small caps and budgets, for the tests that reach them. */
let tight: FastifyInstance;
/** A disk with 1 GiB free, under the 2 GiB floor. */
let lowDisk: FastifyInstance;
let lowDiskStatements: string[];
const log = new LogCapture();
/** Display names, titles, text and cookies, none of which may reach the log. */
const canaries: string[] = [];

const TIGHT = { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 2, NEW_PAGES_PER_DAY: 3, PAGE_BYTES_DMS: 1_048_576, PAGE_BYTES_PER_PLAYER: 1_048_576 };

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 12 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  tight = await buildApp({ config: config(Object.fromEntries(Object.entries(TIGHT).map(([k, v]) => [k, String(v)]))), pool, log, dist: null });
  lowDiskStatements = [];
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(), pool: recordingPool(pool, lowDiskStatements), log, dist: null, measureDisk: async () => short });
});

after(async () => {
  await app?.close();
  await tight?.close();
  await lowDisk?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string; name: string };
type Role = "dm" | "player" | "viewer";

/** A text no other test uses, planted in the log check. */
function canary(prefix = "Canary"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

/** An account with a canary name, and a signed-in device of it. */
async function member(name = canary()): Promise<Who> {
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName: name });
  return device({ id, cookie: "", session: "", name });
}

/** Another signed-in device of the same account. */
async function device(who: Who): Promise<Who> {
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, who.id));
  assert.ok(row);
  canaries.push(row.token);
  return { ...who, cookie: row.token, session: row.id };
}

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, canary("Campaign"), members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** A campaign with two DMs, Wren once a Player who kept an only-me place, two Players and a Viewer. */
async function table(opts: { archived?: boolean } = {}) {
  const [ash, wren, bree, corin, vale] = [await member("Ash"), await member("Wren"), await member("Bree"), await member("Corin"), await member("Vale")];
  const campaign = await seeded(
    [
      [ash, "dm"],
      [wren, "dm"],
      [bree, "player"],
      [corin, "player"],
      [vale, "viewer"],
    ],
    opts,
  );
  const hideout = await page(campaign, { owner: wren.id, type: "place", title: canary("Hideout") });
  return { ash, wren, bree, corin, vale, campaign, hideout };
}

/** A page made as the owner, its counted bytes stored as a write would store them. */
async function page(campaign: string, opts: Parameters<typeof insertPage>[1] extends infer O ? Omit<O & object, "campaign"> : never): Promise<string> {
  const id = await insertPage(owner, { campaign, ...opts });
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [id]);
  return id;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  return on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

const duplicate = (who: Who | null, campaign: string, id: string, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${id}/duplicate`, who, undefined, on);

/** A copy the route must make, answering 201 with the copy as its maker reads it. */
async function copied(who: Who, campaign: string, id: string, on: FastifyInstance = app): Promise<Page> {
  const res = await duplicate(who, campaign, id, on);
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

const text = (t: string, marks?: unknown[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });
const mention = (link: string, label: string) => ({ type: "pageMention", attrs: { link, text: label } });
const pageLink = (link: string) => ({ type: "pageLink", attrs: { link } });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });

/**
 * A link row of a page as the owner writes it: its part, its handle and its
 * target, with a sentence a save would replace, and the label its mention
 * or field entry holds, as every save and milestone 4c's run store one, or
 * none for a page link's (docs/design/m4-audiences.md, section 5.11).
 */
async function linkRow(campaign: string, source: string, part: string, target: string | null, label: string | null = null, handle = randomUUID()): Promise<string> {
  await owner.query(
    "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) values ($1, $2, $3, $4, $5, 'a sentence', 0, 1, $6)",
    [source, handle, campaign, part, target, label],
  );
  return handle;
}

/** Everything of a page a write could change, read as the owner past the policies: the row, its fields, its links and its history. */
async function stored(id: string): Promise<{ row: Record<string, unknown>; fields: Array<Record<string, unknown>>; links: Array<{ id: string; source_part: string; target_page_id: string | null; sentence: string; sentence_at: number; sentence_len: number; detached_at: Date | null }>; reveals: unknown[] }> {
  const row = (await owner.query("select audience, readers, owner_id, created_by, title, title_keys, type, body, body_rev, body_save, trashed_at, text_bytes, hoard_page_bytes(id) as counted from pages where id = $1", [id])).rows[0];
  const fields = (await owner.query("select key, value, match_keys from page_fields where page_id = $1 order by key", [id])).rows;
  const links = (await owner.query("select id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at from page_links where source_page_id = $1 order by source_part, id", [id])).rows;
  const reveals = (await owner.query("select * from reveals where page_id = $1 order by seq", [id])).rows;
  return { row, fields, links, reveals };
}

/** Every page of a campaign, as the owner reads it. */
async function pagesOf(campaign: string): Promise<string[]> {
  return (await owner.query<{ id: string }>("select id from pages where campaign_id = $1 order by id", [campaign])).rows.map((r) => r.id);
}

/** Each handle a body holds, in the order the walk meets it, mentions and page links alike. */
function handlesOf(body: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) {
      const o = v as { attrs?: { link?: unknown } };
      if (typeof o.attrs?.link === "string" && !out.includes(o.attrs.link)) out.push(o.attrs.link);
      for (const [k, x] of Object.entries(o)) if (k !== "attrs") walk(x);
    }
  };
  walk(body);
  return out;
}

/** A body with each handle mapped, for comparing a copy's with its source's. */
function mapped(body: unknown, map: ReadonlyMap<string, string>): unknown {
  return JSON.parse(JSON.stringify(body), (key, value: unknown) => (key === "link" && typeof value === "string" ? (map.get(value) ?? value) : value));
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** The rate_events rows of the daily budgets, as the owner reads them. */
async function budgetSpent(): Promise<number> {
  const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from rate_events where key like 'pages:new:%'");
  return rows[0]!.n;
}

/**
 * A DM page with every kind of link a copy meets, as Ash reads it: a
 * mention of a DM page, of a DM page in the trash, of Wren's only-me
 * place, which Ash never reads, of a page deleted for good, one with no
 * row at all as milestone 3 kept a dead link, one whose handle is a
 * field's row, and a page link over two text nodes, one bold. Its fields
 * are a Status, Other names and a Location naming Wren's place, and it
 * has history.
 */
async function richPage(t: Awaited<ReturnType<typeof table>>) {
  const { ash, campaign, hideout } = t;
  const kept = await page(campaign, { title: canary("Kept") });
  const binned = await page(campaign, { title: canary("Binned"), trashedAt: new Date() });
  const gone = await page(campaign, { title: canary("Gone") });
  const source = await page(campaign, { title: canary("Mira Vell") });
  const h = {
    kept: await linkRow(campaign, source, "body", kept, "Kept"),
    binned: await linkRow(campaign, source, "body", binned, "Binned"),
    hidden: await linkRow(campaign, source, "body", hideout, "the hideout"),
    gone: await linkRow(campaign, source, "body", gone, "Gone"),
    rowless: randomUUID(),
    linked: await linkRow(campaign, source, "body", kept),
    place: await linkRow(campaign, source, "location", hideout, "The hideout"),
  };
  // Deleted for good, which leaves the row dead (target null).
  await owner.query("delete from pages where id = $1", [gone]);
  const body = doc(
    paragraph(text("Met "), mention(h.kept, "Kept"), text(" by "), mention(h.binned, "Binned"), text(". Then "), mention(h.hidden, "the hideout"), text(" and "), mention(h.gone, "Gone"), text(".")),
    paragraph(text("Old "), mention(h.rowless, "Lost"), text(", a field's "), mention(h.place, "Place"), text(", and "), text("the ", [pageLink(h.linked)]), text("keeper", [{ type: "bold" }, pageLink(h.linked)]), text(" once.")),
  );
  await owner.query("update pages set body = $2 where id = $1", [source, JSON.stringify(body)]);
  const names = [canary("Harbormaster")];
  await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, 'status', '\"dead\"', null), ($1, $2, 'other_names', $3, $4), ($1, $2, 'location', $5, null)", [
    campaign,
    source,
    JSON.stringify(names),
    [names[0]!.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")],
    JSON.stringify([{ link: h.place, text: "The hideout" }]),
  ]);
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
  // History, which the copy must not take.
  const share = await call("POST", `/api/campaigns/${campaign}/pages/${source}/audience`, ash, { audience: "chosen", readers: [t.bree.id] });
  assert.equal(share.statusCode, 200, share.body);
  return { source, body, h, kept, binned, gone };
}

describe("a copy", () => {
  test("a DM's copy is the DMs' with ' (copy)', the type, body and fields, every link under a new handle with a row of its own, a target Ash reads kept and every other dead, no readers or history, logged by IDs", async () => {
    const t = await table();
    const { ash, campaign, hideout } = t;
    const { source, body, h, kept, binned } = await richPage(t);
    const before = await stored(source);
    const from = log.lines.length;
    const copy = await copied(ash, campaign, source);
    const title = (before.row.title as string) + " (copy)";
    assert.equal(copy.title, title);
    assert.equal(copy.type, "person");
    assert.deepEqual(copy.audience, { kind: "dms", readers: [] });
    assert.equal(copy.canEdit, true);
    assert.equal(copy.bodyRev, 0);
    assert.equal(copy.trashed, false);
    // The source is as it was.
    assert.deepEqual(await stored(source), before);

    const after = await stored(copy.id);
    assert.equal(after.row.audience, "dms");
    assert.deepEqual(after.row.readers, []);
    assert.equal(after.row.owner_id, null);
    assert.equal(after.row.created_by, ash.id);
    assert.equal(after.row.body_save, null);
    assert.equal(after.row.text_bytes, after.row.counted, "the copy counts its bytes");
    assert.deepEqual(after.reveals, [], "no history");
    // A new handle for each, the same handle always the same new one, every one with a row of its part.
    const old = handlesOf(body);
    const renewed = handlesOf(after.row.body);
    assert.equal(renewed.length, old.length);
    for (const handle of renewed) assert.ok(!Object.values(h).includes(handle), "a new handle");
    const map = new Map(old.map((o, i) => [o, renewed[i]!]));
    assert.deepEqual(after.row.body, mapped(body, map));
    const location = after.fields.find((f) => f.key === "location")!.value as Array<{ link: string; text: string }>;
    assert.equal(location.length, 1);
    assert.equal(location[0]!.text, "The hideout");
    assert.ok(!Object.values(h).includes(location[0]!.link) && !renewed.includes(location[0]!.link));
    assert.deepEqual(
      after.fields.map((f) => ({ ...f, value: f.key === "location" ? "renewed" : f.value })),
      before.fields.map((f) => ({ ...f, value: f.key === "location" ? "renewed" : f.value })),
      "Status and Other names with their keys as stored",
    );
    const rows = new Map(after.links.map((l) => [`${l.source_part} ${l.id}`, l]));
    assert.equal(after.links.length, renewed.length + 1, "a row for every handle and no other");
    const target = (part: string, handle: string) => rows.get(`${part} ${handle}`)?.target_page_id;
    assert.equal(target("body", map.get(h.kept)!), kept);
    assert.equal(target("body", map.get(h.linked)!), kept);
    assert.equal(target("body", map.get(h.binned)!), binned, "a page in the trash its writer reads");
    for (const dead of [h.hidden, h.gone, h.rowless, h.place]) assert.equal(target("body", map.get(dead)!), null, "hidden, deleted, rowless and a field's handle alike");
    assert.equal(target("location", location[0]!.link), null, "Wren's place, which Ash never reads");
    assert.ok(after.links.every((l) => l.detached_at === null));
    // The link map holds the targets Ash reads outside the trash, under their new handles.
    assert.deepEqual(Object.keys(copy.links).sort(), [map.get(h.kept)!, map.get(h.linked)!].sort());
    assert.ok(!JSON.stringify(copy).includes(hideout), "no ID of a page Ash cannot read");
    // One line, with IDs alone.
    const lines = linesSince(from).filter((l) => l.msg === "page duplicated");
    assert.deepEqual(
      lines.map(({ msg, campaignId, pageId, fromPageId, accountId }) => ({ msg, campaignId, pageId, fromPageId, accountId })),
      [{ msg: "page duplicated", campaignId: campaign, pageId: copy.id, fromPageId: source, accountId: ash.id }],
    );
    assert.deepEqual(Object.keys(lines[0]!).filter((k) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(k)).sort(), ["accountId", "campaignId", "fromPageId", "pageId"]);
    // Wren, who reads her own place, keeps it as the Location's target and the mention's.
    const wrens = await stored((await copied(t.wren, campaign, source)).id);
    const wrenLocation = wrens.fields.find((f) => f.key === "location")!.value as Array<{ link: string }>;
    assert.equal(wrens.links.find((l) => l.id === wrenLocation[0]!.link)!.target_page_id, hideout);
    assert.ok(wrens.links.some((l) => l.source_part === "body" && l.target_page_id === hideout));
  });

  test("its sentences are a save's, so a save of its body and a write of its pages field pass with every row kept (OPUS-35)", async () => {
    const t = await table();
    const { ash, campaign } = t;
    const { source } = await richPage(t);
    const copy = await copied(ash, campaign, source);
    const first = await stored(copy.id);
    const save = await call("POST", `/api/campaigns/${campaign}/pages/${copy.id}/body`, ash, { baseRev: 0, saveId: randomUUID(), doc: copy.body, newLinks: {} });
    assert.equal(save.statusCode, 200, save.body);
    const saved = await stored(copy.id);
    assert.deepEqual(saved.links, first.links, "the save keeps every row, its target and its sentence");
    assert.equal(saved.row.text_bytes, first.row.text_bytes);
    const location = (first.fields.find((f) => f.key === "location")!.value as Array<{ link: string }>)[0]!.link;
    const write = await call("POST", `/api/campaigns/${campaign}/pages/${copy.id}/properties`, ash, { fields: { location: [{ link: location }] } });
    assert.equal(write.statusCode, 200, write.body);
    const written = await stored(copy.id);
    assert.deepEqual(
      written.links.find((l) => l.id === location),
      saved.links.find((l) => l.id === location),
      "the kept dead link stays dead",
    );
    // A new link in the copy's body is the copy's own, as in any page.
    const place = await page(campaign, { type: "place", title: canary("Saltmere") });
    const handle = randomUUID();
    const grown = { ...(copy.body as { content: unknown[] }), content: [...(copy.body as { content: unknown[] }).content, paragraph(mention(handle, "Saltmere"))] };
    const again = await call("POST", `/api/campaigns/${campaign}/pages/${copy.id}/body`, ash, { baseRev: 1, saveId: randomUUID(), doc: grown, newLinks: { [handle]: place } });
    assert.equal(again.statusCode, 200, again.body);
    assert.equal((await stored(copy.id)).links.find((l) => l.id === handle)?.target_page_id, place);
  });

  test("a target deleted for good and one the copier cannot read leave the same copy", async () => {
    const t = await table();
    const { ash, bree, campaign, hideout } = t;
    // Ash's two pages, alike but for their one link's target: Wren's place, which Ash never reads, and a page deleted for good.
    const gone = await page(campaign, { type: "place", title: canary("Gone") });
    const copies: unknown[] = [];
    for (const target of [hideout, gone]) {
      const source = await page(campaign, { title: "Twin page" });
      const handle = await linkRow(campaign, source, "body", target);
      const place = await linkRow(campaign, source, "location", target);
      await owner.query("update pages set body = $2 where id = $1", [source, JSON.stringify(doc(paragraph(text("See "), mention(handle, "the place"), text("."))))]);
      await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', $3)", [campaign, source, JSON.stringify([{ link: place, text: "The place" }])]);
      if (target === gone) await owner.query("delete from pages where id = $1", [gone]);
      await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
      const copy = await copied(ash, campaign, source);
      const rows = await stored(copy.id);
      // Each fresh ID read by the order it first shows, as the twins compare them, and the time it was made by none.
      const ids: string[] = [];
      // The labels a writer's read carries are keyed by handle, which the reviver below cannot rename, so they compare as pairs.
      const read = (await call("GET", `/api/campaigns/${campaign}/pages/${copy.id}`, ash)).json<{ page: Page }>();
      const labelled = { ...read, page: { ...read.page, labels: Object.entries(read.page.labels ?? {}) } };
      const canon = JSON.parse(JSON.stringify({ copy: { ...copy, labels: Object.entries(copy.labels ?? {}) }, rows: rows.links, fields: rows.fields, read: labelled }), (key, value: unknown) => {
        if (key === "updatedAt") return "time";
        if (typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) {
          if (!ids.includes(value)) ids.push(value);
          return `id ${ids.indexOf(value)}`;
        }
        return value;
      });
      copies.push(canon);
    }
    assert.deepEqual(copies[1], copies[0]);
    // A Player's copy of her own page treats a party page since moved to the trash, which she no longer reads, the same way.
    const party = await page(campaign, { audience: "party", title: canary("Party page") });
    const mine = await page(campaign, { owner: bree.id, title: canary("Bree's notes") });
    const handle = await linkRow(campaign, mine, "body", party);
    await owner.query("update pages set body = $2, text_bytes = 0 where id = $1", [mine, JSON.stringify(doc(paragraph(mention(handle, "Party page"))))]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [mine]);
    await owner.query("update pages set trashed_at = now() where id = $1", [party]);
    const copy = await copied(bree, campaign, mine);
    assert.deepEqual((await stored(copy.id)).links.map((l) => l.target_page_id), [null]);
  });

  test("an only-me page's copy stays only me with the same owner, a Player's and a promoted DM's alike, and no other DM copies it", async () => {
    const { ash, wren, bree, campaign, hideout } = await table();
    const mine = await page(campaign, { owner: bree.id, title: canary("Notes") });
    const breeCopy = await copied(bree, campaign, mine);
    assert.deepEqual(breeCopy.audience, { kind: "author" });
    const wrenCopy = await copied(wren, campaign, hideout);
    // A DM reads every audience in a DM's shape, their own only-me pages' included.
    assert.deepEqual(wrenCopy.audience, { kind: "author", readers: [] });
    for (const [copy, who] of [
      [breeCopy, bree],
      [wrenCopy, wren],
    ] as const) {
      const row = (await stored(copy.id)).row;
      assert.equal(row.audience, "author");
      assert.equal(row.owner_id, who.id);
      assert.equal(row.created_by, who.id);
    }
    // Ash reads neither, so each is missing to him.
    for (const id of [mine, hideout]) assert.deepEqual((await duplicate(ash, campaign, id)).json(), { error: "not_found" });
    // A DM page's copy by the promoted DM is the DMs', as any DM's is.
    const dmPage = await page(campaign, { title: canary("DM page") });
    assert.deepEqual((await copied(wren, campaign, dmPage)).audience, { kind: "dms", readers: [] });
  });

  test("the title is cut to fit 80 code points before ' (copy)', never splitting a character, and trimmed", async () => {
    const { ash, campaign } = await table();
    const cases: Array<[string, string]> = [
      ["A".repeat(80), `${"A".repeat(73)} (copy)`],
      [`${"B".repeat(72)} tail`, `${"B".repeat(72)} (copy)`],
      [`${"🦝".repeat(75)}`, `${"🦝".repeat(73)} (copy)`],
      ["Mira Vell (copy)", "Mira Vell (copy) (copy)"],
    ];
    for (const [title, expected] of cases) {
      const source = await page(campaign, { title });
      const copy = await copied(ash, campaign, source);
      assert.equal(copy.title, expected);
      assert.ok([...copy.title].length <= 80);
      // Its keys are the copy's own title's, so the menu finds it by them.
      const match = await call("POST", `/api/campaigns/${campaign}/pages/match`, ash, { q: expected });
      assert.ok(match.json<{ pages: Array<{ id: string }> }>().pages.some((p) => p.id === copy.id), expected);
    }
  });
});

describe("refusals", () => {
  test("a copy whose mentions take labels longer than the text its source stored, 1,800 of one handle, answers 400 page_too_big with nothing made, and a short label copies (M4C3-ASTRA-04)", async () => {
    const { ash, campaign } = await table();
    const mira = await page(campaign, { title: "Mira" });
    const h = randomUUID();
    // A body stored before milestone 4c's labels, each mention's text one letter, its row's label 200.
    const source = await page(campaign, { type: "lore", title: "Old notes", body: doc(paragraph(...Array.from({ length: 1_800 }, (_, i) => (i === 0 ? [mention(h, "M")] : [text(" "), mention(h, "M")])).flat())) });
    await owner.query(
      "insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) values ($1, $2, $3, 'body', $4, 'M', 0, 1, $5)",
      [source, h, campaign, mira, "L".repeat(200)],
    );
    const pages = async () => (await owner.query("select 1 from pages where campaign_id = $1", [campaign])).rowCount;
    const before = await pages();
    const refused = await duplicate(ash, campaign, source);
    assert.equal(refused.statusCode, 400, refused.body);
    assert.equal(refused.json<{ error: string }>().error, "page_too_big");
    assert.equal(await pages(), before, "nothing made");
    await owner.query("update page_links set label = 'M' where id = $1", [h]);
    assert.equal((await copied(ash, campaign, source)).type, "lore");
  });

  test("a Player meets 403 read_only at a page shared with them, a Viewer at any page, and 404 at a page they cannot read, with nothing made or spent", async () => {
    const { ash, bree, corin, vale, campaign } = await table();
    const party = await page(campaign, { audience: "party" });
    const theirs = await page(campaign, { audience: "chosen", readers: [bree.id] });
    const dmOnly = await page(campaign, {});
    const before = await pagesOf(campaign);
    const spent = await budgetSpent();
    for (const [who, id, status, code] of [
      [bree, party, 403, "read_only"],
      [bree, theirs, 403, "read_only"],
      [corin, party, 403, "read_only"],
      [corin, theirs, 404, "not_found"],
      [bree, dmOnly, 404, "not_found"],
      [vale, party, 403, "read_only"],
      [vale, dmOnly, 403, "read_only"],
      [vale, randomUUID(), 403, "read_only"],
    ] as const) {
      const res = await duplicate(who, campaign, id);
      assert.equal(res.statusCode, status, `${who.name}: ${res.body}`);
      assert.deepEqual(res.json(), { error: code });
    }
    assert.deepEqual(await pagesOf(campaign), before);
    assert.equal(await budgetSpent(), spent, "no daily budget spent");
    assert.equal((await copied(ash, campaign, party)).audience.kind, "dms", "a DM's copy of a party page starts as only you");
  });

  test("every route, every role: another campaign's member, a made-up page and a path that is no page 404, signed out 401, an archived campaign 409, and a page in the trash 409 page_in_trash to its writers and 404 to a reader", async () => {
    const { ash, bree, campaign } = await table();
    const other = await member();
    await seeded([[other, "dm"]]);
    const dmPage = await page(campaign, {});
    const party = await page(campaign, { audience: "party", trashedAt: new Date() });
    const mine = await page(campaign, { owner: bree.id, trashedAt: new Date() });
    for (const [who, id, status, body] of [
      [other, dmPage, 404, { error: "not_found" }],
      [ash, randomUUID(), 404, { error: "not_found" }],
      [ash, "not-a-page", 404, { error: "not_found" }],
      [null, dmPage, 401, { error: "no_session" }],
      [ash, party, 409, { error: "page_in_trash" }],
      [bree, mine, 409, { error: "page_in_trash" }],
      [bree, party, 404, { error: "not_found" }],
    ] as const) {
      const res = await duplicate(who, campaign, id);
      assert.equal(res.statusCode, status, res.body);
      assert.deepEqual(res.json(), body);
    }
    const t = await table({ archived: true });
    const archived = await page(t.campaign, {});
    const spent = await budgetSpent();
    assert.deepEqual((await duplicate(t.ash, t.campaign, archived)).json(), { error: "campaign_archived" });
    assert.equal(await budgetSpent(), spent, "an archived campaign spends no daily budget");
  });

  test("each cap, the daily budget and the byte budget are New page's, on the copy's own audience alone, and the cap's refusal rolls its slot back", async () => {
    const answers: unknown[] = [];
    for (const crowded of [false, true]) {
      const { ash, bree, corin, campaign } = await table();
      const mine = await page(campaign, { owner: bree.id });
      if (crowded) {
        for (let i = 0; i < 100; i++) await insertPage(owner, { campaign, title: `DM page ${i}` });
        for (let i = 0; i < 2; i++) await insertPage(owner, { campaign, owner: corin.id, title: `Corin's ${i}` });
        await insertPage(owner, { campaign, title: "Big", textBytes: TIGHT.PAGE_BYTES_DMS });
      }
      await copied(bree, campaign, mine, tight);
      const limited = await duplicate(bree, campaign, mine, tight);
      assert.equal(limited.statusCode, 409);
      // The cap's refusal rolled its slot back, so the next copy is the second of the day, then the third, then refused.
      for (let i = 0; i < 2; i++) {
        await owner.query("delete from pages where campaign_id = $1 and owner_id = $2 and id <> $3", [campaign, bree.id, mine]);
        await copied(bree, campaign, mine, tight);
      }
      await owner.query("delete from pages where campaign_id = $1 and owner_id = $2 and id <> $3", [campaign, bree.id, mine]);
      const daily = await duplicate(bree, campaign, mine, tight);
      assert.equal(daily.statusCode, 429, daily.body);
      answers.push({ limit: limited.json(), daily: daily.json() });
      void ash;
    }
    assert.deepEqual(answers[1], answers[0], "a Player's refusals answer the same whatever DM pages and other owners' pages exist");
    assert.deepEqual(answers[0], { limit: { error: "page_limit", max: 2, cap: "player" }, daily: { error: "rate_limited", limit: "pages:new", max: 3 } });

    // The DMs' cap counts every DM page, shared ones and the trash included, and their budget their bytes.
    const { ash, wren, bree, campaign, hideout } = await table();
    const source = await page(campaign, {});
    for (let i = 0; i < 98; i++) await insertPage(owner, { campaign, title: `DM page ${i}`, audience: i % 2 ? "party" : "chosen", ...(i % 2 ? {} : { readers: [bree.id] }), trashedAt: i === 0 ? new Date() : null });
    await copied(ash, campaign, source, tight);
    assert.deepEqual((await duplicate(ash, campaign, source, tight)).json(), { error: "page_limit", max: 100, cap: "campaign" });
    // Wren's own place is hers, so her copy of it counts against her own cap, not the DMs' full one.
    assert.deepEqual((await copied(wren, campaign, hideout, tight)).audience, { kind: "author", readers: [] });
    await owner.query("delete from pages where campaign_id = $1 and title like 'DM page %'", [campaign]);
    await insertPage(owner, { campaign, title: "Big", textBytes: TIGHT.PAGE_BYTES_DMS });
    assert.deepEqual((await duplicate(wren, campaign, source, tight)).json(), { error: "page_space", max: TIGHT.PAGE_BYTES_DMS, cap: "campaign" });
  });

  test("the daily budget is the copy's audience's, shared with New page, so a promoted DM's only-me copy spends her own and not the DMs'", async () => {
    const { ash, wren, bree, campaign, hideout } = await table();
    const mine = await page(campaign, { owner: bree.id });
    const clear = () => owner.query("delete from pages where campaign_id = $1 and owner_id = $2 and id <> $3", [campaign, bree.id, mine]);
    // Two New pages and one copy fill a Player's day of only-me pages, and the next copy is refused.
    for (let i = 0; i < 2; i++) {
      assert.equal((await call("POST", `/api/campaigns/${campaign}/pages`, bree, { type: "person", title: canary() }, tight)).statusCode, 201);
      await clear();
    }
    await copied(bree, campaign, mine, tight);
    await clear();
    assert.deepEqual((await duplicate(bree, campaign, mine, tight)).json(), { error: "rate_limited", limit: "pages:new", max: 3 });
    // Wren fills the DMs' day with copies of a DM page, then still copies her own place from her own day, and New page meets the DMs' day.
    const dmPage = await page(campaign, {});
    for (let i = 0; i < 3; i++) await copied(wren, campaign, dmPage, tight);
    assert.deepEqual((await duplicate(wren, campaign, dmPage, tight)).json(), { error: "rate_limited", limit: "pages:new", max: 3 });
    assert.equal((await copied(wren, campaign, hideout, tight)).audience.kind, "author");
    assert.equal((await call("POST", `/api/campaigns/${campaign}/pages`, wren, { type: "person", title: canary() }, tight)).statusCode, 429);
    void ash;
  });

  test("a copy waits on its own cap's lock, a Player's own or the DMs', as New page takes it", async () => {
    const { ash, bree, campaign } = await table();
    for (const [who, id, ownerId] of [
      [bree, await page(campaign, { owner: bree.id }), bree.id],
      [ash, await page(campaign, {}), null],
    ] as const) {
      const client = await owner.connect();
      try {
        await client.query("begin");
        await client.query("select pg_advisory_xact_lock(hoard_page_cap_lock($1::uuid, $2::uuid))", [campaign, ownerId]);
        let done = false;
        const copying = duplicate(who, campaign, id).then((res) => {
          done = true;
          return res;
        });
        await delay(300);
        assert.equal(done, false, "the copy waits on the cap's lock");
        await client.query("commit");
        assert.equal((await copying).statusCode, 201);
      } finally {
        await client.query("rollback").catch(() => undefined);
        client.release();
      }
    }
  });

  test("under 2 GiB free, a copy answers 507 storage_full before any write or budget slot, and a page its asker only reads 403 read_only first", async () => {
    const { ash, bree, campaign } = await table();
    const party = await page(campaign, { audience: "party" });
    assert.deepEqual((await duplicate(bree, campaign, party, lowDisk)).json(), { error: "read_only" });
    for (const [who, id] of [
      [ash, await page(campaign, {})],
      [bree, await page(campaign, { owner: bree.id })],
    ] as const) {
      const from = lowDiskStatements.length;
      const before = await pagesOf(campaign);
      const res = await duplicate(who, campaign, id, lowDisk);
      assert.equal(res.statusCode, 507);
      assert.deepEqual(res.json(), { error: "storage_full" });
      assert.deepEqual(lowDiskStatements.slice(from).filter((s) => /^\s*(insert|update|delete)\b/i.test(s)), []);
      assert.deepEqual(await pagesOf(campaign), before);
    }
  });
});

describe("races", () => {
  test("a save holding the page while it is copied makes the copy wait, and the copy takes the one state the save leaves of its body, fields and links", async () => {
    const t = await table();
    const { ash, campaign } = t;
    const { source } = await richPage(t);
    const place = await page(campaign, { type: "place", title: canary("Saltmere") });
    const words = canary("Saved while copying");
    const handle = randomUUID();
    const client = await owner.connect();
    try {
      await client.query("begin");
      // A save as the body route makes one, under the page's row lock: its body, a new link and a field.
      await client.query("select 1 from pages where id = $1 for no key update", [source]);
      await client.query("update pages set body = $2, body_rev = body_rev + 1 where id = $1", [source, JSON.stringify(doc(paragraph(text(`${words} `), mention(handle, "Saltmere"))))]);
      await client.query("delete from page_links where source_page_id = $1 and source_part = 'body'", [source]);
      await client.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'body', $4, 's', 0, 1)", [source, handle, campaign, place]);
      await client.query("update page_fields set value = '\"alive\"' where page_id = $1 and key = 'status'", [source]);
      let done = false;
      const copying = duplicate(ash, campaign, source).then((res) => {
        done = true;
        return res;
      });
      await delay(300);
      assert.equal(done, false, "the copy waits for the save's lock");
      await client.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
      await client.query("commit");
      const res = await copying;
      assert.equal(res.statusCode, 201, res.body);
      const copy = await stored(res.json<{ page: Page }>().page.id);
      assert.ok(JSON.stringify(copy.row.body).includes(words));
      assert.deepEqual(copy.fields.find((f) => f.key === "status")?.value, "alive");
      assert.deepEqual(
        copy.links.filter((l) => l.source_part === "body").map((l) => l.target_page_id),
        [place],
      );
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });

  test("a DM made a Player while the copy waits for the campaign's lock meets 403 read_only at a party page and 404 at a DMs' page, with nothing made or spent", async () => {
    for (const [audience, status, error] of [
      ["party", 403, "read_only"],
      ["dms", 404, "not_found"],
    ] as const) {
      const { ash, campaign } = await table();
      const source = await page(campaign, { audience });
      const before = await pagesOf(campaign);
      const spent = await budgetSpent();
      const client = await owner.connect();
      try {
        await client.query("begin");
        // A role change, which holds the campaign's lock exclusively until it commits.
        await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
        let done = false;
        const copying = duplicate(ash, campaign, source).then((res) => {
          done = true;
          return res;
        });
        await delay(300);
        assert.equal(done, false, "the copy waits for the campaign's lock, its owner read and budget slot taken");
        await client.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaign, ash.id]);
        await client.query("commit");
        const res = await copying;
        assert.equal(res.statusCode, status, `${audience}: ${res.body}`);
        assert.deepEqual(res.json(), { error });
      } finally {
        await client.query("rollback").catch(() => undefined);
        client.release();
      }
      assert.deepEqual(await pagesOf(campaign), before, `${audience}: no page made`);
      assert.equal(await budgetSpent(), spent, `${audience}: the budget slot rolled back`);
      assert.equal((await owner.query("select 1 from rate_events where key = $1", [`pages:new:dms:${ash.id}`])).rowCount, 0);
    }
  });

  test("a Player made a Viewer while her copy waits for the campaign's lock meets 403 read_only, with nothing made or spent", async () => {
    const { bree, campaign } = await table();
    const source = await page(campaign, { owner: bree.id });
    const before = await pagesOf(campaign);
    const spent = await budgetSpent();
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
      let done = false;
      const copying = duplicate(bree, campaign, source).then((res) => {
        done = true;
        return res;
      });
      await delay(300);
      assert.equal(done, false, "the copy waits for the campaign's lock");
      await client.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [campaign, bree.id]);
      await client.query("commit");
      const res = await copying;
      assert.equal(res.statusCode, 403, res.body);
      assert.deepEqual(res.json(), { error: "read_only" });
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
    assert.deepEqual(await pagesOf(campaign), before);
    assert.equal(await budgetSpent(), spent);
    assert.equal((await owner.query("select 1 from rate_events where key = $1", [`pages:new:only-me:${bree.id}`])).rowCount, 0);
  });

  test("a target deleted for good while its row goes in runs the copy once more, which leaves its row dead", async () => {
    const t = await table();
    const { ash, campaign } = t;
    const target = await page(campaign, { type: "place", title: canary("Doomed") });
    const source = await page(campaign, {});
    const handle = await linkRow(campaign, source, "body", target);
    await owner.query("update pages set body = $2 where id = $1", [source, JSON.stringify(doc(paragraph(mention(handle, "Doomed"))))]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [source]);
    const client = await owner.connect();
    try {
      await client.query("begin");
      // **Delete now**'s delete, holding the target's row until it commits.
      await client.query("delete from pages where id = $1", [target]);
      const copying = duplicate(ash, campaign, source);
      await delay(300);
      await client.query("commit");
      const res = await copying;
      assert.equal(res.statusCode, 201, res.body);
      const copy = await stored(res.json<{ page: Page }>().page.id);
      assert.deepEqual(
        copy.links.map((l) => l.target_page_id),
        [null],
      );
    } finally {
      await client.query("rollback").catch(() => undefined);
      client.release();
    }
  });
});

describe("CSRF, limits and logs", () => {
  test("the route refuses a cross-site request and text/plain, making nothing", async () => {
    const { ash, campaign } = await table();
    const source = await page(campaign, {});
    const url = `/api/campaigns/${campaign}/pages/${source}/duplicate`;
    const before = await pagesOf(campaign);
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      const res = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { cookie: `hoard=${ash.cookie}`, [PAGE_SESSION_HEADER]: ash.session, ...headers } });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "cross_origin" });
    }
    const plain = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${ash.cookie}`, [PAGE_SESSION_HEADER]: ash.session }, payload: "{}" });
    assert.equal(plain.statusCode, 415);
    assert.deepEqual(await pagesOf(campaign), before);
  });

  test("the route counts against page:writes and names the session it was sent under", async () => {
    const { ash, campaign } = await table();
    const source = await page(campaign, {});
    const other = await device(ash);
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${source}/duplicate`, ash, undefined, app, { [PAGE_SESSION_HEADER]: other.session });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "session_changed" });
    let n = 0;
    for (; n < PAGE_WRITES_PER_MINUTE + 10; n++) {
      const sent = await duplicate(ash, campaign, source);
      if (sent.statusCode === 429) {
        assert.deepEqual(sent.json(), { error: "rate_limited" });
        break;
      }
      assert.equal(sent.statusCode, 201, sent.body);
    }
    assert.equal(n, PAGE_WRITES_PER_MINUTE);
  });

  test("no log line holds a title, a display name, a body's text or a cookie", () => {
    const text = log.text;
    assert.ok(text.includes("page duplicated"));
    for (const canary of canaries) assert.ok(!text.includes(canary), canary);
  });
});
