import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, type Page, type PageCounts, type PageListRow, type PageProperties } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, PAGE_TYPES } from "#shared/pageTypes.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, insertPage, ownerPool, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { PAGE_WRITES_PER_MINUTE } from "../pages/writes.ts";
import { LogCapture } from "../testing.ts";

/**
 * Pages through their routes (docs/design/m3-pages.md, sections 4, 5.1 to
 * 5.3, 5.9, 6 and 7, and section 12's rows as far as commit 2 reaches:
 * Every route every role, Personal data, Caps and departures for the caps,
 * budgets, byte budgets and the free-disk stop, Saves for the properties
 * route as a Viewer and archived, Types and fields, Counts and lists,
 * Limits, Logs and CSRF). Every request runs as the app's own role. The
 * campaigns, members and pages a test starts from are made as the owner.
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
/** Addresses, display names, titles, Other names, field text and cookies, none of which may reach the log. */
const canaries: string[] = [];
const addresses: string[] = [];
/** Every answer a route gave, for the personal data check. */
const answers: string[] = [];

const TIGHT = { PAGES_PER_CAMPAIGN: 100, PAGES_PER_PLAYER: 2, NEW_PAGES_PER_DAY: 3, PAGE_BYTES_DMS: 1_048_576, PAGE_BYTES_PER_PLAYER: 1_048_576 };

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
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

/** An account, its session's cookie, and that session's ID, which every page request names (D-261202-34). */
type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

/** An account with a canary address and name, and a signed-in device of it. */
async function member(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, displayName, row.token);
  addresses.push(email);
  return { id, cookie: row.token, session: row.id };
}

/** A campaign made as the owner, with its members and their roles. */
async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, name, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** A title no other test uses, planted in the log check. */
function canary(prefix = "Canary page"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const create = (who: Who | null, campaign: string, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages`, who, body, on);
const read = (who: Who | null, campaign: string, page: string, on: FastifyInstance = app) => call("GET", `/api/campaigns/${campaign}/pages/${page}`, who, undefined, on);
const properties = (who: Who | null, campaign: string, page: string, body: unknown, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/properties`, who, body, on);
const retype = (who: Who | null, campaign: string, page: string, type: string, on: FastifyInstance = app) => call("POST", `/api/campaigns/${campaign}/pages/${page}/type`, who, { type }, on);
const list = (who: Who | null, campaign: string, query: string, on: FastifyInstance = app) => call("GET", `/api/campaigns/${campaign}/pages?${query}`, who, undefined, on);

/** A page made through the route, which must answer 201. */
async function made(who: Who, campaign: string, type = "person", title = canary(), on: FastifyInstance = app): Promise<Page> {
  const res = await create(who, campaign, { type, title }, on);
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

/** The counts the campaign's answer carries for `who`. */
async function counts(who: Who, campaign: string): Promise<PageCounts> {
  const res = await call("GET", `/api/campaigns/${campaign}`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ pageCounts: PageCounts }>().pageCounts;
}

/** Every page row of the campaign as the owner reads it, past the policies. */
async function pageRows(campaign: string): Promise<Array<{ id: string; title: string; type: string; audience: string; owner_id: string | null; text_bytes: number; counted: number }>> {
  return (
    await owner.query(
      `select p.id, p.title, p.type, p.audience, p.owner_id, p.text_bytes,
              (octet_length(p.body::text) + coalesce((select sum(octet_length(f.value::text)) from page_fields f where f.page_id = p.id), 0)
               + coalesce((select sum(octet_length(l.sentence) + 256) from page_links l where l.source_page_id = p.id), 0))::int as counted
         from pages p where p.campaign_id = $1 order by p.created_at, p.id`,
      [campaign],
    )
  ).rows;
}

/** That every page of the campaign counts what `hoard_page_bytes()` gives it, and each `page_bytes` row the sum of its audience's. */
async function bytesHold(campaign: string): Promise<void> {
  for (const row of await pageRows(campaign)) assert.equal(row.text_bytes, row.counted, `page ${row.id}`);
  const { rows } = await owner.query<{ owner_id: string | null; bytes: string; sum: string }>(
    `select b.owner_id, b.bytes::text, coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0)::text as sum
       from page_bytes b where b.campaign_id = $1`,
    [campaign],
  );
  for (const row of rows) assert.equal(row.bytes, row.sum, `page_bytes of ${row.owner_id ?? "the DMs"}`);
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** The page lines written since `from`, with only the fields Appendix J gives them. */
function pageLines(from: number): Array<Record<string, unknown>> {
  return linesSince(from)
    .filter((l) => typeof l.msg === "string" && (l.msg.startsWith("page ") || l.msg === "rate limited"))
    .map(({ msg, campaignId, pageId, accountId, type, from: was, limit }) => ({ msg, campaignId, pageId, accountId, type, from: was, limit }));
}

describe("making a page", () => {
  test("a DM's page is every DM's (dms), a Player's their own (author), each opening with an empty body and logged by IDs alone", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    const from = log.lines.length;
    const tag = randomUUID().slice(0, 8);
    const title = `  Cafe\u0301 Noir ${tag}`;
    canaries.push(title, `Caf\u00e9 Noir ${tag}`);
    const res = await create(dm, campaign, { type: "place", title });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.headers["cache-control"], "no-store");
    const { page } = res.json<{ page: Page }>();
    // A DM reads what every reader reads beside the page's own values, none yet (docs/design/m4-audiences.md, section 5.10).
    assert.deepEqual(Object.keys(page).sort(), ["audience", "body", "bodyRev", "canEdit", "cover", "fields", "id", "images", "labels", "links", "secrets", "title", "trash", "trashed", "type", "updatedAt", "values"]);
    assert.deepEqual(
      { ...page, id: "", updatedAt: "" },
      {
        id: "",
        type: "place",
        title: `Caf\u00e9 Noir ${tag}`,
        audience: { kind: "dms", readers: [] },
        fields: {},
        body: { type: "doc", content: [{ type: "paragraph" }] },
        bodyRev: 0,
        links: {},
        images: [],
        cover: null,
        updatedAt: "",
        canEdit: true,
        trashed: false,
        trash: null,
        secrets: [],
        values: { alias: null, fields: {}, parts: [], linkedFrom: 0 },
        labels: {},
      },
    );
    const mine = await made(player, campaign, "character");
    assert.deepEqual(mine.audience, { kind: "author" });
    const rows = await pageRows(campaign);
    assert.deepEqual(
      rows.map((r) => [r.audience, r.owner_id]),
      [
        ["dms", null],
        ["author", player.id],
      ],
    );
    const keys = (await owner.query<{ title_keys: string[]; created_by: string }>("select title_keys, created_by from pages where id = $1", [page.id])).rows[0];
    assert.deepEqual(keys, { title_keys: [`cafenoir${tag}`, `noir${tag}`, tag], created_by: dm.id });
    await bytesHold(campaign);
    assert.deepEqual(pageLines(from), [
      { msg: "page created", campaignId: campaign, pageId: page.id, accountId: dm.id, type: "place", from: undefined, limit: undefined },
      { msg: "page created", campaignId: campaign, pageId: mine.id, accountId: player.id, type: "character", from: undefined, limit: undefined },
    ]);
  });

  test("refuses a title the rule refuses as the title field, and a type that is none, making nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    for (const title of ["", "   ", "\u3164\u2800", "x".repeat(81), "Vel\u200bNoir", "Vel\ud800", "Vel\u0000"]) {
      const res = await create(dm, campaign, { type: "person", title });
      assert.equal(res.statusCode, 400, JSON.stringify(title));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "title" });
    }
    assert.deepEqual((await create(dm, campaign, { type: "note", title: "Mira" })).json(), { error: "invalid_body", field: "type" });
    assert.deepEqual(await pageRows(campaign), []);
  });

  test("a Viewer makes nothing (403 read_only), an archived campaign answers 409 campaign_archived, and neither spends the daily budget", async () => {
    const [dm, viewer] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [viewer, "viewer"],
    ]);
    assert.deepEqual((await create(viewer, campaign, { type: "person", title: "Mira" })).json(), { error: "read_only" });
    const archived = await seeded([[dm, "dm"]], { archived: true });
    const res = await create(dm, archived, { type: "person", title: "Mira" });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_archived" });
    assert.deepEqual(await pageRows(archived), []);
    const { rows } = await owner.query("select 1 from rate_events where key like $1", [`pages:new:%:${viewer.id}`]);
    assert.equal(rows.length, 0);
    assert.equal((await owner.query("select 1 from rate_events where key = $1", [`pages:new:dms:${dm.id}`])).rowCount, 0);
  });

  test("a Player made a DM while the creation waited on the campaign's lock makes a DM page, from the DMs' budget", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
      const pending = create(player, campaign, { type: "person", title: canary() });
      await waitForSharedWaiter();
      await holder.query("update campaign_members set role = 'dm' where campaign_id = $1 and account_id = $2", [campaign, player.id]);
      await holder.query("commit");
      const res = await pending;
      assert.equal(res.statusCode, 201, res.body);
      assert.deepEqual(res.json<{ page: Page }>().page.audience, { kind: "dms", readers: [] });
    } finally {
      holder.release();
    }
    assert.equal((await owner.query("select 1 from rate_events where key = $1", [`pages:new:only-me:${player.id}`])).rowCount, 0);
    assert.equal((await owner.query("select 1 from rate_events where key = $1", [`pages:new:dms:${player.id}`])).rowCount, 1);
  });
});

/** Waits until a request waits for the campaign's lock in shared mode, as the owner sees it, the only such wait in this test database. */
async function waitForSharedWaiter(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const { rows } = await owner.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory' and query like '%pg_advisory_xact_lock_shared%'",
    );
    if ((rows[0]?.n ?? 0) > 0) return;
    await delay(10);
  }
  throw new Error("no request waited for the campaign's lock");
}

describe("every route, every role", () => {
  test("a page answers one 404 not_found to another campaign's member, a made-up or malformed ID and a Player naming a DM's page, 401 signed out, and 403 read_only to a Viewer's write", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const other = await seeded([[outsider, "dm"]]);
    const dmPage = await made(dm, campaign);
    const playerPage = await made(player, campaign);
    const outsidePage = await made(outsider, other);
    const before = await pageRows(campaign);
    type Attempt = { what: string; who: Who | null; campaign: string; page: string };
    const missing: Attempt[] = [
      { what: "a member of another campaign", who: outsider, campaign, page: dmPage.id },
      { what: "a made-up ID", who: dm, campaign, page: randomUUID() },
      { what: "a malformed ID", who: dm, campaign, page: "not-a-page" },
      { what: "a Player naming a DM's page", who: player, campaign, page: dmPage.id },
      { what: "a DM naming a Player's page", who: dm, campaign, page: playerPage.id },
      { what: "a Viewer reading a Player's page", who: viewer, campaign, page: playerPage.id },
      { what: "another campaign's page by this campaign's path", who: dm, campaign, page: outsidePage.id },
      { what: "a made-up campaign", who: dm, campaign: randomUUID(), page: dmPage.id },
    ];
    const notFound = (await read(dm, campaign, randomUUID())).json();
    const headersOf = (res: LightMyRequestResponse) => Object.fromEntries(Object.entries(res.headers).filter(([k]) => !["date", "content-length", "connection"].includes(k)));
    const reference = headersOf(await read(dm, campaign, randomUUID()));
    for (const a of missing) {
      for (const [method, res] of [
        ["GET", await read(a.who, a.campaign, a.page)],
        ["POST", await properties(a.who, a.campaign, a.page, { title: "Mira" })],
        ["POST", await retype(a.who, a.campaign, a.page, "place")],
      ] as const) {
        if (a.who === viewer && method === "POST") {
          assert.deepEqual(res.json(), { error: "read_only" }, a.what);
          continue;
        }
        assert.equal(res.statusCode, 404, `${a.what}: ${res.body}`);
        assert.deepEqual(res.json(), notFound, a.what);
        assert.deepEqual(headersOf(res), reference, a.what);
      }
    }
    for (const res of [await list(outsider, campaign, "type=person"), await create(outsider, campaign, { type: "person", title: "Mira" }), await call("GET", `/api/campaigns/${campaign}`, outsider)]) {
      assert.equal(res.statusCode, 404, res.body);
      assert.deepEqual(res.json(), notFound);
    }
    for (const res of [await read(null, campaign, dmPage.id), await list(null, campaign, "type=person"), await create(null, campaign, { type: "person", title: "Mira" }), await properties(null, campaign, dmPage.id, {}), await retype(null, campaign, dmPage.id, "place")]) {
      assert.equal(res.statusCode, 401, res.body);
      assert.deepEqual(res.json(), { error: "no_session" });
    }
    for (const res of [await create(viewer, campaign, { type: "person", title: "Mira" }), await properties(viewer, campaign, dmPage.id, { title: "Mira" }), await retype(viewer, campaign, randomUUID(), "place")]) {
      assert.equal(res.statusCode, 403, res.body);
      assert.deepEqual(res.json(), { error: "read_only" });
    }
    assert.deepEqual(await pageRows(campaign), before);
  });

  test("each reader reads their own pages, canEdit says who writes, and a Viewer reads only the only-me pages it made as a Player, read only", async () => {
    const [dm, codm, player] = [await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
      [player, "player"],
    ]);
    const dmPage = await made(dm, campaign);
    const playerPage = await made(player, campaign);
    const res = await read(codm, campaign, dmPage.id);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json<{ page: Page }>().page.canEdit, true);
    assert.equal((await read(player, campaign, playerPage.id)).json<{ page: Page }>().page.canEdit, true);
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [campaign, player.id]);
    const narrowed = await read(player, campaign, playerPage.id);
    assert.equal(narrowed.statusCode, 200);
    assert.equal(narrowed.json<{ page: Page }>().page.canEdit, false);
    assert.deepEqual((await properties(player, campaign, playerPage.id, { title: "Mira" })).json(), { error: "read_only" });
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    assert.equal((await read(dm, campaign, dmPage.id)).json<{ page: Page }>().page.canEdit, false);
  });
});

describe("properties", () => {
  test("a writer sets the title, Other names and each field kind, which the page answers back with updated_at raised and no body", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    const page = await made(dm, campaign, "character");
    await delay(5);
    const from = log.lines.length;
    const title = canary("Ser Aldric");
    const names = [canary("Mira Vell"), canary("Harbormaster")];
    const played = canary("Played by");
    const res = await properties(dm, campaign, page.id, { title, otherNames: names, otherNamesBase: [], fields: { status: "dead", class: `  ${canary("Fighter")}  `, played_by: played } });
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json<{ properties: PageProperties; links: Record<string, unknown> }>();
    // A writer's answer carries the labels its link map goes with (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-13).
    assert.deepEqual(Object.keys(answer).sort(), ["labels", "links", "properties"]);
    assert.deepEqual(Object.keys(answer.properties).sort(), ["fields", "id", "title", "type", "updatedAt", "values"]);
    assert.deepEqual(answer.properties.values, { alias: null, fields: {}, parts: [], linkedFrom: 0 });
    assert.equal(answer.properties.title, title);
    assert.deepEqual(answer.properties.fields.other_names, names);
    assert.equal(answer.properties.fields.status, "dead");
    assert.equal((answer.properties.fields.class as string).startsWith("Fighter"), true);
    assert.ok(answer.properties.updatedAt > page.updatedAt);
    const keys = (await owner.query<{ match_keys: string[] }>("select match_keys from page_fields where page_id = $1 and key = 'other_names'", [page.id])).rows[0]?.match_keys ?? [];
    assert.ok(keys.includes("harbormaster" + names[1]!.slice(-8)) && keys.some((k) => k.startsWith("miravell")));
    await bytesHold(campaign);
    // A session's number and date, and a field deleted by null.
    const session = await made(player, campaign, "session");
    const numbered = await properties(player, campaign, session.id, { fields: { number: 12, date: "2024-02-29" } });
    assert.equal(numbered.statusCode, 200, numbered.body);
    assert.deepEqual(numbered.json<{ properties: PageProperties }>().properties.fields, { number: 12, date: "2024-02-29" });
    const cleared = await properties(player, campaign, session.id, { fields: { date: null } });
    assert.deepEqual(cleared.json<{ properties: PageProperties }>().properties.fields, { number: 12 });
    const unnamed = await properties(dm, campaign, page.id, { otherNames: [], otherNamesBase: names });
    assert.equal(unnamed.json<{ properties: PageProperties }>().properties.fields.other_names, undefined);
    await bytesHold(campaign);
    assert.deepEqual(
      pageLines(from).filter((l) => l.msg !== "page created"),
      [],
      "a properties change writes no line",
    );
  });

  test("each kind refuses what it does not take, naming the field, and a field the type does not have, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const person = await made(dm, campaign, "person");
    const session = await made(dm, campaign, "session");
    const item = await made(dm, campaign, "item");
    const refused: Array<[string, unknown, string]> = [
      [person.id, { fields: { status: "destroyed" } }, "fields.status"],
      [person.id, { fields: { status: "Dead" } }, "fields.status"],
      [person.id, { fields: { rarity: "rare" } }, "fields.rarity"],
      [person.id, { fields: { location: "Saltmere" } }, "fields.location"],
      [person.id, { fields: { number: 1 } }, "fields.number"],
      [person.id, { otherNames: ["Mira", ""], otherNamesBase: [] }, "otherNames"],
      [person.id, { otherNames: ["x".repeat(81)], otherNamesBase: [] }, "otherNames"],
      [person.id, { otherNames: Array.from({ length: 11 }, (_, i) => `Name ${i}`), otherNamesBase: [] }, "otherNames"],
      [session.id, { fields: { number: -1 } }, "fields.number"],
      [session.id, { fields: { number: 10_001 } }, "fields.number"],
      [session.id, { fields: { number: 1.5 } }, "fields.number"],
      [session.id, { fields: { date: "2023-02-29" } }, "fields.date"],
      [session.id, { fields: { date: "0000-01-01" } }, "fields.date"],
      [session.id, { fields: { date: "2024-13-01" } }, "fields.date"],
      [session.id, { fields: { date: "24-01-01" } }, "fields.date"],
      [item.id, { fields: { rarity: "mythic" } }, "fields.rarity"],
      [item.id, { fields: { other_names: ["Mira"] } }, "fields.other_names"],
    ];
    for (const [page, body, field] of refused) {
      const res = await properties(dm, campaign, page, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(res.json(), { error: "invalid_body", field }, JSON.stringify(body));
    }
    const character = await made(dm, campaign, "character");
    for (const text of ["", "   ", "x".repeat(201), "two\nlines", "Vel\u0000"]) {
      const res = await properties(dm, campaign, character.id, { fields: { class: text } });
      assert.equal(res.statusCode, 400, JSON.stringify(text));
    }
    assert.equal((await owner.query("select 1 from page_fields f join pages p on p.id = f.page_id where p.campaign_id = $1", [campaign])).rowCount, 0);
    // The longest values each kind takes.
    const longest = await properties(dm, campaign, character.id, { fields: { class: "\u{1F409}".repeat(200) }, otherNames: Array.from({ length: 10 }, (_, i) => `${"x".repeat(78)}${i}`), otherNamesBase: [] });
    assert.equal(longest.statusCode, 200, longest.body);
    assert.equal((await properties(dm, campaign, session.id, { fields: { number: 10_000, date: "9999-12-31" } })).statusCode, 200);
    assert.equal((await properties(dm, campaign, session.id, { fields: { number: 0, date: "0001-01-01" } })).statusCode, 200);
  });

  test("an archived campaign answers 409 campaign_archived and a page in the trash 409 page_in_trash, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const trashed = await insertPage(owner, { campaign, title: "Trashed", trashedAt: new Date() });
    const res = await properties(dm, campaign, trashed, { title: "Mira" });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "page_in_trash" });
    assert.deepEqual((await retype(dm, campaign, trashed, "place")).json(), { error: "page_in_trash" });
    const page = await made(dm, campaign);
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    assert.deepEqual((await properties(dm, campaign, page.id, { title: "Mira" })).json(), { error: "campaign_archived" });
    assert.deepEqual((await retype(dm, campaign, page.id, "place")).json(), { error: "campaign_archived" });
    assert.equal((await pageRows(campaign)).find((r) => r.id === page.id)?.type, "person");
  });

  test("a DM made a Viewer while a properties change or Change type waited on the campaign's lock is refused with 403 read_only, and one removed with 404", async () => {
    for (const write of ["properties", "type"] as const) {
      for (const [change, answer] of [
        ["update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", { error: "read_only" }],
        ["delete from campaign_members where campaign_id = $1 and account_id = $2", { error: "not_found" }],
      ] as const) {
        const [dm, codm] = [await member(), await member()];
        const campaign = await seeded([
          [dm, "dm"],
          [codm, "dm"],
        ]);
        const page = await made(dm, campaign);
        const holder = await owner.connect();
        try {
          await holder.query("begin");
          await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
          const pending = write === "properties" ? properties(dm, campaign, page.id, { title: canary() }) : retype(dm, campaign, page.id, "place");
          await waitForSharedWaiter();
          await holder.query(change, [campaign, dm.id]);
          await holder.query("commit");
          assert.deepEqual((await pending).json(), answer, `${write}: ${change}`);
        } finally {
          holder.release();
        }
        const [row] = await pageRows(campaign);
        assert.deepEqual([row?.title, row?.type], [page.title, "person"], write);
      }
    }
  });
});

/** Waits until `n` requests wait on a page's row lock, held by another connection. */
async function waitForRowWaiters(n: number): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const { rows } = await owner.query<{ n: number }>(
      "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%for no key update%'",
    );
    if ((rows[0]?.n ?? 0) >= n) return;
    await delay(10);
  }
  throw new Error(`fewer than ${n} requests waited for the page's row`);
}

describe("Other names across writers", () => {
  // docs/design/m4-audiences.md, section 5.8, section 6, rule 5, and section 12's Names base row (M4-NAMES-BASE).
  const storedNames = async (page: string) => (await owner.query<{ value: unknown }>("select value from page_fields where page_id = $1 and key = 'other_names'", [page])).rows[0]?.value ?? null;
  const updatedAt = async (page: string) => (await owner.query<{ at: Date }>("select updated_at as at from pages where id = $1", [page])).rows[0]?.at.toISOString();

  test("a stored list equal to the base is written, one equal to the sent list writes nothing, and any other answers 409 names_changed with the stored list", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const [mira, ash, vell] = [canary("Mira"), canary("Ash"), canary("Vell")];
    // Equal to the base: written.
    const first = await properties(dm, campaign, page.id, { otherNames: [mira], otherNamesBase: [] });
    assert.equal(first.statusCode, 200, first.body);
    assert.deepEqual(await storedNames(page.id), [mira]);
    // Equal to the sent list, as a write sent again after its answer was lost: 200, and nothing written.
    const at = await updatedAt(page.id);
    await delay(5);
    const again = await properties(dm, campaign, page.id, { otherNames: [mira], otherNamesBase: [] });
    assert.equal(again.statusCode, 200, again.body);
    assert.deepEqual(again.json<{ properties: PageProperties }>().properties.fields.other_names, [mira]);
    assert.equal(await updatedAt(page.id), at, "no write");
    // Another DM's write from the list they read.
    assert.equal((await properties(codm, campaign, page.id, { otherNames: [mira, ash], otherNamesBase: [mira] })).statusCode, 200);
    // Anything else: refused whole, with the stored list, the title sent with it unwritten.
    const title = canary("Renamed");
    const stale = await properties(dm, campaign, page.id, { title, otherNames: [vell], otherNamesBase: [mira, vell] });
    assert.equal(stale.statusCode, 409, stale.body);
    assert.deepEqual(stale.json(), { error: "names_changed", names: [mira, ash] });
    assert.deepEqual(await storedNames(page.id), [mira, ash]);
    assert.equal((await pageRows(campaign)).find((r) => r.id === page.id)?.title, page.title);
    // The client's one merge, built on the stored list, is written.
    const merged = await properties(dm, campaign, page.id, { title, otherNames: [ash, vell], otherNamesBase: [mira, ash] });
    assert.equal(merged.statusCode, 200, merged.body);
    assert.deepEqual(await storedNames(page.id), [ash, vell]);
    // A list emptied since reads as no list: a write from a stale base is refused with none, and one from none is written.
    assert.equal((await properties(codm, campaign, page.id, { otherNames: [], otherNamesBase: [ash, vell] })).statusCode, 200);
    assert.equal(await storedNames(page.id), null);
    assert.deepEqual((await properties(dm, campaign, page.id, { otherNames: [ash], otherNamesBase: [ash, vell] })).json(), { error: "names_changed", names: [] });
    assert.equal((await properties(dm, campaign, page.id, { otherNames: [mira], otherNamesBase: [] })).statusCode, 200);
    await bytesHold(campaign);
  });

  test("Other names without a base, or a base without names, answer 400 invalid_body naming otherNamesBase, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    for (const body of [{ otherNames: ["Mira"] }, { otherNamesBase: [] }, { title: "Mira", otherNamesBase: ["Ash"] }]) {
      const res = await properties(dm, campaign, page.id, body);
      assert.equal(res.statusCode, 400, JSON.stringify(body));
      assert.deepEqual(res.json(), { error: "invalid_body", field: "otherNamesBase" }, JSON.stringify(body));
    }
    assert.deepEqual([(await pageRows(campaign))[0]?.title, await storedNames(page.id)], [page.title, null]);
  });

  test("a title sent with the titles its device knows of is written over one of them, is done when the page holds it, and over any other answers 409 title_changed with nothing of the write stored, while one sent with none is the last and wins (D-261223-47)", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const titleNow = async () => (await pageRows(campaign)).find((r) => r.id === page.id)?.title;
    const [mine, theirs, name] = [canary("Mine"), canary("Theirs"), canary("Mira")];
    const copy = { title: mine, base: { title: [page.title] }, otherNames: [name], otherNamesBase: [] };
    // Renamed since: refused whole, so the rest goes again without the title.
    assert.equal((await properties(codm, campaign, page.id, { title: theirs })).statusCode, 200);
    const stale = await properties(dm, campaign, page.id, copy);
    assert.deepEqual([stale.statusCode, stale.json()], [409, { error: "title_changed" }]);
    assert.deepEqual([await titleNow(), await storedNames(page.id)], [theirs, null]);
    // Renamed back to a title the device knows of is no change.
    assert.equal((await properties(codm, campaign, page.id, { title: page.title })).statusCode, 200);
    assert.equal((await properties(dm, campaign, page.id, copy)).statusCode, 200);
    assert.deepEqual([await titleNow(), await storedNames(page.id)], [mine, [name]]);
    // Sent again after a lost answer, the page holds it already.
    assert.equal((await properties(dm, campaign, page.id, { title: mine, base: { title: [page.title] } })).statusCode, 200);
    // Over any of the titles named, as one this device sent whose answer was lost.
    const last = canary("Last");
    assert.equal((await properties(dm, campaign, page.id, { title: last, base: { title: [page.title, mine] } })).statusCode, 200);
    assert.equal(await titleNow(), last);
    // An open page sends no base: its title is the last one, and wins.
    assert.equal((await properties(codm, campaign, page.id, { title: theirs })).statusCode, 200);
    assert.equal(await titleNow(), theirs);
    // A base without its title says nothing, and one past its bound is refused.
    assert.equal((await properties(dm, campaign, page.id, { otherNames: [], otherNamesBase: [name], base: { title: [mine] } })).statusCode, 200);
    for (const title of [[], Array.from({ length: 11 }, (_, i) => `Name ${i}`)]) assert.equal((await properties(dm, campaign, page.id, { title: mine, base: { title } })).statusCode, 400);
    await bytesHold(campaign);
  });

  test("a title sent with the titles its device knows of, waiting on the page's row behind another DM's rename, answers 409 title_changed (D-261223-47)", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const theirs = canary("Theirs");
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("update pages set title = $2 where id = $1", [page.id, theirs]);
      const waiting = properties(dm, campaign, page.id, { title: canary("Mine"), base: { title: [page.title] } });
      await waitForRowWaiters(1);
      await holder.query("commit");
      const res = await waiting;
      assert.deepEqual([res.statusCode, res.json()], [409, { error: "title_changed" }]);
    } finally {
      holder.release();
    }
    assert.equal((await pageRows(campaign)).find((r) => r.id === page.id)?.title, theirs);
  });

  test("two writes from one base, waiting on the page's row together, make one write and one 409 names_changed", async () => {
    for (let round = 0; round < 3; round++) {
      const [dm, codm] = [await member(), await member()];
      const campaign = await seeded([
        [dm, "dm"],
        [codm, "dm"],
      ]);
      const page = await made(dm, campaign);
      const base = [canary("Mira")];
      assert.equal((await properties(dm, campaign, page.id, { otherNames: base, otherNamesBase: [] })).statusCode, 200);
      const [ash, vell] = [canary("Ash"), canary("Vell")];
      const holder = await owner.connect();
      let answers: LightMyRequestResponse[];
      try {
        await holder.query("begin");
        await holder.query("select 1 from pages where id = $1 for update", [page.id]);
        const both = Promise.all([properties(dm, campaign, page.id, { otherNames: [...base, ash], otherNamesBase: base }), properties(codm, campaign, page.id, { otherNames: [...base, vell], otherNamesBase: base })]);
        await waitForRowWaiters(2);
        await holder.query("commit");
        answers = await both;
      } finally {
        holder.release();
      }
      const statuses = answers.map((a) => a.statusCode).sort();
      assert.deepEqual(statuses, [200, 409], answers.map((a) => a.body).join(" "));
      const won = answers.find((a) => a.statusCode === 200)!.json<{ properties: PageProperties }>().properties.fields.other_names;
      assert.deepEqual(answers.find((a) => a.statusCode === 409)!.json(), { error: "names_changed", names: won });
      assert.deepEqual(await storedNames(page.id), won);
    }
  });

  test("a Player meets their own pages' base alone, and a Viewer is refused read_only before any base is read", async () => {
    const [dm, player, viewer] = [await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const dmPage = await made(dm, campaign);
    const mira = canary("Mira");
    assert.equal((await properties(dm, campaign, dmPage.id, { otherNames: [mira], otherNamesBase: [] })).statusCode, 200);
    // A page the asker cannot read answers 404 whatever the base, so the refusal tells nothing of its names.
    for (const base of [[], [mira], ["Other"]]) {
      assert.deepEqual((await properties(player, campaign, dmPage.id, { otherNames: ["Ash"], otherNamesBase: base })).json(), { error: "not_found" }, JSON.stringify(base));
      assert.deepEqual((await properties(viewer, campaign, dmPage.id, { otherNames: ["Ash"], otherNamesBase: base })).json(), { error: "read_only" }, JSON.stringify(base));
    }
    const mine = await made(player, campaign);
    assert.equal((await properties(player, campaign, mine.id, { otherNames: ["Ash"], otherNamesBase: [] })).statusCode, 200);
    assert.deepEqual((await properties(player, campaign, mine.id, { otherNames: ["Vell"], otherNamesBase: [] })).json(), { error: "names_changed", names: ["Ash"] });
  });
});

describe("change type", () => {
  test("keeps each field the new type has with a value that fits, drops the rest with their links, and logs the type it had", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign, "faction");
    const names = [canary("Old name")];
    assert.equal((await properties(dm, campaign, page.id, { otherNames: names, otherNamesBase: [], fields: { status: "destroyed" } })).statusCode, 200);
    // A pages field and its link, seeded as the owner.
    const target = await made(dm, campaign, "place");
    const handle = randomUUID();
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'based_in', $3)", [campaign, page.id, JSON.stringify([{ link: handle, text: "Saltmere" }])]);
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'based_in', $4, 'Based in: Saltmere', 10, 8)", [page.id, handle, campaign, target.id]);
    await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [page.id]);
    const from = log.lines.length;
    const res = await retype(dm, campaign, page.id, "place");
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json<{ properties: PageProperties; links: Record<string, unknown>; dropped: string[] }>();
    assert.deepEqual(answer.dropped, ["based_in"]);
    assert.deepEqual(answer.properties.fields, { other_names: names, status: "destroyed" });
    assert.equal(answer.properties.type, "place");
    assert.equal((await owner.query("select 1 from page_links where source_page_id = $1", [page.id])).rowCount, 0);
    await bytesHold(campaign);
    assert.deepEqual(pageLines(from), [{ msg: "page type changed", campaignId: campaign, pageId: page.id, accountId: dm.id, type: "place", from: "faction", limit: undefined }]);
    // A Status the new type lacks goes, and the same type changes nothing and logs nothing.
    const again = await retype(dm, campaign, page.id, "person");
    assert.deepEqual(again.json<{ dropped: string[] }>().dropped, ["status"]);
    const same = log.lines.length;
    const unchanged = await retype(dm, campaign, page.id, "person");
    assert.deepEqual(unchanged.json<{ dropped: string[] }>().dropped, []);
    assert.deepEqual(pageLines(same), []);
    // A field the type no longer has, sent from an older screen, is refused by name.
    assert.deepEqual((await properties(dm, campaign, page.id, { fields: { rarity: "rare" } })).json(), { error: "invalid_body", field: "fields.rarity" });
  });

  test("another page's link to the changed page stays, though its field does not take the new type", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const place = await made(dm, campaign, "place");
    const person = await made(dm, campaign, "person");
    const handle = randomUUID();
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'location', $3)", [campaign, person.id, JSON.stringify([{ link: handle, text: place.title }])]);
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len) values ($1, $2, $3, 'location', $4, 'Location', 0, 8)", [person.id, handle, campaign, place.id]);
    assert.equal((await retype(dm, campaign, place.id, "faction")).statusCode, 200);
    const links = (await read(dm, campaign, person.id)).json<{ page: Page }>().page.links;
    assert.deepEqual(links, { [handle]: { pageId: place.id, title: place.title, type: "faction", status: null, part: "location", cover: null } });
  });
});

describe("counts and lists", () => {
  test("each role counts and lists the readable pages outside the trash, by name or last change, 100 at a time after a page ID", async () => {
    const [dm, codm, player, viewer] = [await member(), await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    // 105 DM people with titles out of order, 2 of the Player's own, one DM place, and a trashed DM person.
    const ids: string[] = [];
    for (let i = 0; i < 105; i++) ids.push(await insertPage(owner, { campaign, title: `Person ${String((i * 37) % 105).padStart(3, "0")}` }));
    await owner.query("update pages set updated_at = now() - make_interval(secs => position) from unnest($1::uuid[]) with ordinality as o(id, position) where pages.id = o.id", [ids]);
    const mine = [await insertPage(owner, { campaign, owner: player.id, title: "Mine b" }), await insertPage(owner, { campaign, owner: player.id, title: "Mine a" })];
    await insertPage(owner, { campaign, type: "place", title: "Saltmere" });
    await insertPage(owner, { campaign, title: "Person trashed", trashedAt: new Date() });
    await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"dead\"'), ($1, $2, 'other_names', '[\"Harbormaster\", \"Mira\"]')", [campaign, ids[0]]);
    const zero = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0]));
    assert.deepEqual(await counts(dm, campaign), { ...zero, person: 105, place: 1 });
    assert.deepEqual(await counts(codm, campaign), { ...zero, person: 105, place: 1 });
    assert.deepEqual(await counts(player, campaign), { ...zero, person: 2 });
    assert.deepEqual(await counts(viewer, campaign), zero);
    const answer = (await call("GET", `/api/campaigns/${campaign}`, dm)).json<{ dmCount: number }>();
    assert.equal(answer.dmCount, 2);

    const first = await list(dm, campaign, "type=person");
    assert.equal(first.statusCode, 200, first.body);
    const page1 = first.json<{ pages: PageListRow[]; after: string | null }>();
    assert.equal(page1.pages.length, 100);
    assert.deepEqual(
      page1.pages.slice(0, 3).map((p) => p.title),
      ["Person 000", "Person 001", "Person 002"],
    );
    assert.equal(page1.after, page1.pages[99]?.id);
    const row0 = page1.pages[0]!;
    assert.deepEqual(Object.keys(row0).sort(), ["audience", "cover", "id", "otherName", "status", "title", "type", "updatedAt"]);
    assert.deepEqual({ status: row0.status, otherName: row0.otherName, id: row0.id }, { status: "dead", otherName: "Harbormaster", id: ids[0] });
    const page2 = (await list(dm, campaign, `type=person&after=${page1.after}`)).json<{ pages: PageListRow[]; after: string | null }>();
    assert.deepEqual(
      page2.pages.map((p) => p.title),
      ["Person 100", "Person 101", "Person 102", "Person 103", "Person 104"],
    );
    assert.equal(page2.after, null);
    const changed = (await list(dm, campaign, "type=person&sort=changed")).json<{ pages: PageListRow[]; after: string | null }>();
    assert.deepEqual(
      changed.pages.slice(0, 3).map((p) => p.id),
      ids.slice(0, 3),
    );
    const changed2 = (await list(dm, campaign, `type=person&sort=changed&after=${changed.after}`)).json<{ pages: PageListRow[] }>();
    assert.deepEqual(
      changed2.pages.map((p) => p.id),
      ids.slice(100),
    );
    assert.deepEqual(
      (await list(player, campaign, "type=person")).json<{ pages: PageListRow[] }>().pages.map((p) => p.id),
      [mine[1], mine[0]],
    );
    assert.deepEqual((await list(viewer, campaign, "type=person")).json(), { pages: [], after: null });
    // A cursor the asker cannot read answers as a missing one does.
    for (const after of [ids[0]!, randomUUID(), "nope"]) {
      const res = await list(player, campaign, `type=person&after=${after}`);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "after" });
    }
    assert.deepEqual((await list(dm, campaign, "type=note")).json(), { error: "invalid_body", field: "type" });
    assert.deepEqual((await list(dm, campaign, "type=person&sort=size")).json(), { error: "invalid_body", field: "sort" });
  });
});

describe("caps and daily budgets", () => {
  test("a Player's 409 page_limit and daily 429 answer the same whatever DM pages and other owners' pages exist", async () => {
    const answers: Array<{ limit: unknown; daily: unknown }> = [];
    for (const crowded of [false, true]) {
      const [dm, player, other] = [await member(), await member(), await member()];
      const campaign = await seeded([
        [dm, "dm"],
        [player, "player"],
        [other, "player"],
      ]);
      if (crowded) {
        for (let i = 0; i < 100; i++) await insertPage(owner, { campaign, title: `DM page ${i}` });
        for (let i = 0; i < 2; i++) await insertPage(owner, { campaign, owner: other.id, title: `Other ${i}` });
      }
      await made(player, campaign, "person", canary(), tight);
      await made(player, campaign, "person", canary(), tight);
      const limited = await create(player, campaign, { type: "person", title: canary() }, tight);
      assert.equal(limited.statusCode, 409);
      // The cap's refusal rolled its slot of the daily budget back, so the next page is the third of the day.
      await owner.query("delete from pages where campaign_id = $1 and owner_id = $2", [campaign, player.id]);
      await made(player, campaign, "person", canary(), tight);
      const daily = await create(player, campaign, { type: "person", title: canary() }, tight);
      assert.equal(daily.statusCode, 429, daily.body);
      answers.push({ limit: limited.json(), daily: { body: daily.json(), retry: typeof daily.headers["retry-after"] } });
    }
    assert.deepEqual(answers[0], answers[1]);
    assert.deepEqual(answers[0]?.limit, { error: "page_limit", max: 2, cap: "player" });
    assert.deepEqual(answers[0]?.daily, { body: { error: "rate_limited", limit: "pages:new", max: 3 }, retry: "string" });
  });

  test("a DM counts the campaign's DM pages, the trash included, never a Player's, and each audience has its own daily budget", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    for (let i = 0; i < 99; i++) await insertPage(owner, { campaign, title: `DM page ${i}`, trashedAt: i === 0 ? new Date() : null });
    await insertPage(owner, { campaign, owner: player.id, title: "Mine" });
    await made(dm, campaign, "person", canary(), tight);
    assert.deepEqual((await create(dm, campaign, { type: "person", title: canary() }, tight)).json(), { error: "page_limit", max: 100, cap: "campaign" });
    // A removed Player's pages never block the DM: the DM's own count holds them out.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, player.id]);
    assert.deepEqual((await create(dm, campaign, { type: "person", title: canary() }, tight)).json(), { error: "page_limit", max: 100, cap: "campaign" });
    // The same account as a Player elsewhere still has its only-me budget.
    const elsewhere = await seeded([
      [player, "dm"],
      [dm, "player"],
    ]);
    await made(dm, elsewhere, "person", canary(), tight);
    await made(dm, elsewhere, "person", canary(), tight);
    const other = await seeded([[dm, "dm"]]);
    await made(dm, other, "person", canary(), tight);
    await made(dm, other, "person", canary(), tight);
    assert.deepEqual((await create(dm, other, { type: "person", title: canary() }, tight)).json(), { error: "rate_limited", limit: "pages:new", max: 3 });
  });

  test("parallel creations at each cap set to its least make exactly one more page, by four DMs at once or by one Player", async () => {
    for (const audience of ["dms", "author"] as const) {
      const [dms, player] = [[await member(), await member(), await member(), await member()], await member()];
      const campaign = await seeded([...dms.map((d): [Who, Role] => [d, "dm"]), [player, "player"]]);
      // Four DMs, since one account's creations already wait on each other at its daily budget's lock.
      const makers = audience === "dms" ? dms : [player, player, player, player];
      const room = audience === "dms" ? 99 : 1;
      for (let i = 0; i < room; i++) await insertPage(owner, { campaign, title: `Seed ${i}`, ...(audience === "author" ? { owner: player.id } : {}) });
      const results = await Promise.all(makers.map((maker) => create(maker, campaign, { type: "person", title: canary() }, tight)));
      assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409, 409, 409], audience);
      assert.equal((await pageRows(campaign)).length, room + 1);
    }
  });
});

describe("byte budgets", () => {
  test("each audience's budget refuses a write that grows past it on its own bytes alone, and never one that shrinks or keeps a page", async () => {
    const [dm, player, other] = [await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
      [other, "player"],
    ]);
    const dmPage = await made(dm, campaign, "person", canary(), tight);
    const mine = await made(player, campaign, "person", canary(), tight);
    const mira = [canary("Mira")];
    assert.equal((await properties(player, campaign, mine.id, { otherNames: mira, otherNamesBase: [] }, tight)).statusCode, 200);
    // The DMs' bytes fill their budget: the DM's next page is refused, the Players' are not.
    await insertPage(owner, { campaign, title: "Big", textBytes: TIGHT.PAGE_BYTES_DMS - 10 });
    const full = await create(dm, campaign, { type: "person", title: canary() }, tight);
    assert.equal(full.statusCode, 409);
    assert.deepEqual(full.json(), { error: "page_space", max: TIGHT.PAGE_BYTES_DMS, cap: "campaign" });
    assert.deepEqual((await properties(dm, campaign, dmPage.id, { fields: { status: "dead" } }, tight)).json(), { error: "page_space", max: TIGHT.PAGE_BYTES_DMS, cap: "campaign" });
    assert.equal((await properties(dm, campaign, dmPage.id, { title: canary() }, tight)).statusCode, 200, "a title counts no bytes");
    assert.deepEqual((await made(other, campaign, "person", canary(), tight)).audience, { kind: "author" });
    // The Player's own bytes over theirs: a growth is refused, a shrink and a change of the same size pass.
    await insertPage(owner, { campaign, owner: player.id, title: "Big", textBytes: TIGHT.PAGE_BYTES_PER_PLAYER });
    assert.deepEqual((await properties(player, campaign, mine.id, { fields: { status: "dead" } }, tight)).json(), { error: "page_space", max: TIGHT.PAGE_BYTES_PER_PLAYER, cap: "player" });
    const vell = [canary("Vell")];
    assert.equal((await properties(player, campaign, mine.id, { otherNames: vell, otherNamesBase: mira }, tight)).statusCode, 200, "the same size");
    assert.equal((await properties(player, campaign, mine.id, { otherNames: [], otherNamesBase: vell }, tight)).statusCode, 200, "a shrink");
    assert.equal((await retype(player, campaign, mine.id, "place", tight)).statusCode, 200);
    assert.deepEqual((await made(other, campaign, "person", canary(), tight)).audience, { kind: "author" });
    for (const row of await pageRows(campaign)) if (row.title !== "Big") assert.equal(row.text_bytes, row.counted, row.id);
  });
});

describe("the free-disk stop", () => {
  test("under 2 GiB free, a new page and a growing change answer 507 storage_full before any write, while a change that keeps or shrinks a page runs", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    const mira = [canary("Mira")];
    assert.equal((await properties(dm, campaign, page.id, { otherNames: mira, otherNamesBase: [] })).statusCode, 200);
    const writes = (from: number) => lowDiskStatements.slice(from).filter((s) => /^\s*(insert|update|delete)\b/i.test(s) && !/rate_events/.test(s));
    let from = lowDiskStatements.length;
    const refused = await create(dm, campaign, { type: "person", title: canary() }, lowDisk);
    assert.equal(refused.statusCode, 507);
    assert.deepEqual(refused.json(), { error: "storage_full" });
    assert.deepEqual(writes(from), []);
    assert.equal(lowDiskStatements.slice(from).some((s) => /rate_events/.test(s)), false, "no budget slot taken");
    from = lowDiskStatements.length;
    assert.deepEqual((await properties(dm, campaign, page.id, { fields: { status: "dead" } }, lowDisk)).json(), { error: "storage_full" });
    assert.deepEqual(writes(from), []);
    assert.equal((await properties(dm, campaign, page.id, { title: canary() }, lowDisk)).statusCode, 200, "a title counts no bytes");
    const vell = [canary("Vell")];
    assert.equal((await properties(dm, campaign, page.id, { otherNames: vell, otherNamesBase: mira }, lowDisk)).statusCode, 200, "the same size");
    assert.equal((await properties(dm, campaign, page.id, { otherNames: [], otherNamesBase: vell }, lowDisk)).statusCode, 200, "a shrink");
    assert.equal((await retype(dm, campaign, page.id, "place", lowDisk)).statusCode, 200);
    await bytesHold(campaign);
  });
});

describe("page:writes", () => {
  test("a session writes pages 120 times a minute, then answers 429 with Retry-After and one line naming the family, while another session writes on", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const from = log.lines.length;
    for (let i = 0; i < PAGE_WRITES_PER_MINUTE; i++) {
      const res = i % 2 === 0 ? await properties(dm, campaign, page.id, {}) : await retype(dm, campaign, page.id, "person");
      assert.equal(res.statusCode, 200, `${i}: ${res.body}`);
    }
    const limited = await properties(dm, campaign, page.id, {});
    assert.equal(limited.statusCode, 429);
    assert.deepEqual(limited.json(), { error: "rate_limited" });
    assert.ok(Number(limited.headers["retry-after"]) >= 1);
    assert.equal((await retype(dm, campaign, page.id, "place")).statusCode, 429);
    assert.equal((await properties(codm, campaign, page.id, {})).statusCode, 200);
    assert.deepEqual(
      pageLines(from).filter((l) => l.msg === "rate limited"),
      [
        { msg: "rate limited", campaignId: undefined, pageId: undefined, accountId: undefined, type: undefined, from: undefined, limit: "page:writes" },
        { msg: "rate limited", campaignId: undefined, pageId: undefined, accountId: undefined, type: undefined, from: undefined, limit: "page:writes" },
      ],
    );
    // Reads are not page writes.
    assert.equal((await read(dm, campaign, page.id)).statusCode, 200);
  });
});

describe("the session binding", () => {
  test("every page route answers 409 session_changed, writing nothing, to a request that names no session, another session of the same account, or another account's", async () => {
    const dm = await member();
    const codm = await member();
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const store = new SessionStore(pool, { name: "hoard", secure: false });
    const second = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, dm.id));
    assert.ok(second);
    canaries.push(second.token);
    const before = await pageRows(campaign);
    const routes: Array<[InjectOptions["method"], string, unknown]> = [
      ["GET", `/api/campaigns/${campaign}/pages?type=person&sort=name`, undefined],
      ["POST", `/api/campaigns/${campaign}/pages`, { type: "person", title: canary() }],
      ["GET", `/api/campaigns/${campaign}/pages/${page.id}`, undefined],
      ["POST", `/api/campaigns/${campaign}/pages/${page.id}/properties`, { title: canary() }],
      ["POST", `/api/campaigns/${campaign}/pages/${page.id}/type`, { type: "place" }],
    ];
    for (const [method, url, body] of routes) {
      for (const named of [{ [PAGE_SESSION_HEADER]: "" }, { [PAGE_SESSION_HEADER]: second.id }, { [PAGE_SESSION_HEADER]: codm.session }, { [PAGE_SESSION_HEADER]: randomUUID() }]) {
        const res = await call(method, url, dm, body, app, named);
        assert.equal(res.statusCode, 409, `${method} ${url}`);
        assert.deepEqual(res.json(), { error: "session_changed" });
      }
      // Signed out still answers 401 first, as every route does.
      assert.equal((await call(method, url, null, body)).statusCode, 401);
    }
    assert.deepEqual(await pageRows(campaign), before);
    // The account's answer names the session the cookie is, which the page then names.
    const account = await app.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${second.token}` } });
    assert.equal(account.json<{ sessionId: string }>().sessionId, second.id);
    assert.equal((await call("GET", `/api/campaigns/${campaign}/pages/${page.id}`, dm, undefined, app, { [PAGE_SESSION_HEADER]: dm.session })).statusCode, 200);
  });
});

describe("CSRF", () => {
  test("every page route that changes anything refuses a cross-site request and text/plain, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    const routes: Array<[string, unknown]> = [
      [`/api/campaigns/${campaign}/pages`, { type: "person", title: "Cross Site" }],
      [`/api/campaigns/${campaign}/pages/${page.id}/properties`, { title: "Cross Site" }],
      [`/api/campaigns/${campaign}/pages/${page.id}/type`, { type: "place" }],
    ];
    const before = await pageRows(campaign);
    for (const [url, body] of routes) {
      for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
        const res = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", cookie: `hoard=${dm.cookie}`, ...headers }, payload: JSON.stringify(body) });
        assert.equal(res.statusCode, 403, url);
        assert.deepEqual(res.json(), { error: "cross_origin" });
      }
      const plain = await app.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "sec-fetch-site": "same-origin", "content-type": "text/plain", cookie: `hoard=${dm.cookie}` }, payload: JSON.stringify(body) });
      assert.equal(plain.statusCode, 415, url);
    }
    assert.deepEqual(await pageRows(campaign), before);
  });
});

describe("personal data and logs", () => {
  test("no page route's answer holds an email address, and no log line a title, name, field, address or cookie", () => {
    assert.ok(answers.length > 100, "the routes answered through the other tests");
    for (const answer of answers) for (const address of addresses) assert.equal(answer.includes(address), false, address);
    const text = log.text;
    assert.ok(text.includes("page created"));
    for (const word of canaries) assert.equal(text.includes(word), false, word);
  });
});
