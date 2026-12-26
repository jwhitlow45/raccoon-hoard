import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { checkBody } from "#shared/editor/check.ts";
import type { SaveBodyAnswer } from "#shared/editor/save.ts";
import { PAGE_SESSION_HEADER, type Page } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import type { DiskStats } from "../disk.ts";
import { freshIp, insertAccount, insertPage, ownerPool, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The body save through its route (docs/design/m3-pages.md, sections 4,
 * 5.5, 6 and 7, and section 12's Saves row as far as commit 3 reaches):
 * revisions, two saves from one base, a retry whose answer was lost
 * answered by its save ID before the trash and the archive are read, with
 * a link map projected now, the trash, an archive, a role change and a
 * removal mid-edit, the bounds, a data error answered as a refusal, the
 * byte budgets and the free-disk stop, `page:writes`, CSRF, every role,
 * and no page text in the log. Every request runs as the app's own role.
 * The campaigns, members and seeded pages are made as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let tight: FastifyInstance;
let lowDisk: FastifyInstance;
let lowDiskStatements: string[];
let broken: FastifyInstance;
const log = new LogCapture();
const canaries: string[] = [];
const addresses: string[] = [];
const answers: string[] = [];

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

/** A pool whose body update fails as Postgres fails a value `jsonb` cannot store, past every check, for the data error's answer. */
function dataErrorPool(base: pg.Pool): pg.Pool {
  const fail = (text: string) => /update pages set body/.test(text);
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
  tight = await buildApp({ config: config({ PAGE_BYTES_DMS: "1048576", PAGE_BYTES_PER_PLAYER: "1048576" }), pool, log, dist: null });
  lowDiskStatements = [];
  const short: DiskStats = { bavail: 1_048_576, bsize: 1_024 };
  lowDisk = await buildApp({ config: config(), pool: recordingPool(pool, lowDiskStatements), log, dist: null, measureDisk: async () => short });
  broken = await buildApp({ config: config(), pool: dataErrorPool(pool), log, dist: null });
});

after(async () => {
  for (const a of [app, tight, lowDisk, broken]) await a?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };
type Role = "dm" | "player" | "viewer";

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

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, `Campaign ${id.slice(0, 8)}`, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** Text no other test uses, planted in the log check. */
function canary(prefix = "Canary text"): string {
  const text = `${prefix} ${randomUUID().slice(0, 8)}`;
  canaries.push(text);
  return text;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}), ...headers };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: typeof body === "string" ? body : JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

async function made(who: Who, campaign: string): Promise<Page> {
  const res = await call("POST", `/api/campaigns/${campaign}/pages`, who, { type: "person", title: canary("Canary page") });
  assert.equal(res.statusCode, 201, res.body);
  return res.json<{ page: Page }>().page;
}

/** A body of paragraphs of canary text, the last one bold. */
function body(...texts: string[]): { type: "doc"; content: unknown[] } {
  return { type: "doc", content: texts.map((text, i) => ({ type: "paragraph", content: [i === texts.length - 1 ? { type: "text", text, marks: [{ type: "bold" }] } : { type: "text", text }] })) };
}

type Save = { baseRev: number; saveId: string; doc: unknown; newLinks?: Record<string, string> };

function save(who: Who | null, campaign: string, page: string, input: Save | string, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  return call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, input, on, headers);
}

function newSave(baseRev: number, doc: unknown): Save {
  return { baseRev, saveId: randomUUID(), doc, newLinks: {} };
}

/** The page's stored body, revision and save as the owner reads them. */
async function stored(page: string): Promise<{ body: unknown; body_rev: number; body_save: string | null; updated_at: Date }> {
  const { rows } = await owner.query("select body, body_rev, body_save, updated_at from pages where id = $1", [page]);
  assert.ok(rows[0], "the page is there");
  return rows[0];
}

/** That every page of the campaign counts what `hoard_page_bytes()` gives it, and each `page_bytes` row the sum of its audience's. */
async function bytesHold(campaign: string): Promise<void> {
  const pages = await owner.query<{ id: string; text_bytes: number; counted: number }>("select id, text_bytes, hoard_page_bytes(id) as counted from pages where campaign_id = $1", [campaign]);
  for (const row of pages.rows) assert.equal(row.text_bytes, row.counted, `page ${row.id}`);
  const { rows } = await owner.query<{ owner_id: string | null; bytes: string; sum: string }>(
    `select b.owner_id, b.bytes::text, coalesce((select sum(p.text_bytes) from pages p where p.campaign_id = b.campaign_id and p.owner_id is not distinct from b.owner_id), 0)::text as sum
       from page_bytes b where b.campaign_id = $1`,
    [campaign],
  );
  for (const row of rows) assert.equal(row.bytes, row.sum, `page_bytes of ${row.owner_id ?? "the DMs"}`);
}

/** Waits until a request waits for the campaign's lock in shared mode. */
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

describe("saving a body", () => {
  test("a writer's save raises the revision by one, stores the canonical body, raises updated_at and the counted bytes, and the page reads it back", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    for (const who of [dm, player]) {
      const page = await made(who, campaign);
      const before = await stored(page.id);
      const doc = body(canary(), canary());
      const first = newSave(0, doc);
      const res = await save(who, campaign, page.id, first);
      assert.equal(res.statusCode, 200, res.body);
      assert.equal(res.headers["cache-control"], "no-store");
      assert.deepEqual(res.json<SaveBodyAnswer>(), { bodyRev: 1, links: {}, images: [], labels: {}, kept: [] });
      const after = await stored(page.id);
      const canonical = checkBody(doc);
      assert.ok(canonical.ok);
      assert.deepEqual(after.body, canonical.doc);
      assert.equal(after.body_rev, 1);
      assert.equal(after.body_save, first.saveId);
      assert.ok(after.updated_at > before.updated_at, "updated_at rose");
      const read = await call("GET", `/api/campaigns/${campaign}/pages/${page.id}`, who);
      assert.deepEqual({ body: read.json<{ page: Page }>().page.body, bodyRev: read.json<{ page: Page }>().page.bodyRev }, { body: canonical.doc, bodyRev: 1 });
      const second = await save(who, campaign, page.id, newSave(1, body(canary())));
      assert.deepEqual(second.json(), { bodyRev: 2, links: {}, images: [], labels: {}, kept: [] });
      await bytesHold(campaign);
    }
  });

  test("two saves from one base make one 200 and one 409 page_changed with the current revision and no secret, and the first's body stays", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const [a, b] = [newSave(0, body(canary())), newSave(0, body(canary()))];
    const answers = await Promise.all([save(dm, campaign, page.id, a), save(codm, campaign, page.id, b)]);
    const codes = answers.map((r) => r.statusCode).sort();
    assert.deepEqual(codes, [200, 409]);
    const won = answers[0]?.statusCode === 200 ? a : b;
    const lost = answers.find((r) => r.statusCode === 409);
    assert.deepEqual(lost?.json(), { error: "page_changed", bodyRev: 1, secrets: [] });
    const after = await stored(page.id);
    assert.equal(after.body_save, won.saveId);
    assert.equal(after.body_rev, 1);
    // Keep my version: the loser saves from the newer revision, still by compare-and-set.
    const kept = newSave(1, b.doc);
    assert.deepEqual((await save(codm, campaign, page.id, kept)).json(), { bodyRev: 2, links: {}, images: [], labels: {}, kept: [] });
    assert.equal((await save(dm, campaign, page.id, newSave(1, body(canary())))).statusCode, 409, "a save that landed meanwhile conflicts again");
    await bytesHold(campaign);
  });

  test("a retry whose answer was lost answers 200 by its save ID, sent once or twice at once, and after a trash, an archive and its target's deletion, with a link map projected now, but 409 once another device's save followed it", async () => {
    const [dm, codm] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [codm, "dm"],
    ]);
    const page = await made(dm, campaign);
    const target = await made(dm, campaign);
    const handle = randomUUID();
    // A mention's row as milestone 4c stores it, with its label (D-261206-46).
    await owner.query("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) values ($1, $2, $3, 'body', $4, '', 0, 0, 'Mira')", [page.id, handle, campaign, target.id]);
    // Every save holds the link's mention, so the sync keeps its row attached.
    const linked = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${text} ` }, { type: "pageMention", attrs: { link: handle, text: "Mira" } }] }] });
    const first = newSave(0, linked(canary()));
    const both = await Promise.all([save(dm, campaign, page.id, first), save(dm, campaign, page.id, first)]);
    for (const res of both) assert.deepEqual(res.json<SaveBodyAnswer>().bodyRev, 1, res.body);
    assert.equal((await stored(page.id)).body_rev, 1, "the pair raised the revision once");
    const map = (await save(dm, campaign, page.id, first)).json<SaveBodyAnswer>().links;
    assert.deepEqual(Object.keys(map), [handle]);
    // Another device saves on top: a retry of the older save is no longer the page's last, so it conflicts, and writes nothing.
    assert.equal((await save(codm, campaign, page.id, newSave(1, linked(canary())))).statusCode, 200);
    assert.equal((await save(dm, campaign, page.id, first)).statusCode, 409, "a retry of an older save is no longer this page's last");
    const later = newSave(2, linked(canary()));
    assert.equal((await save(dm, campaign, page.id, later)).statusCode, 200);
    // Its target in the trash, then the page in the trash, then the campaign archived.
    await owner.query("update pages set trashed_at = now() where id = $1", [target.id]);
    assert.deepEqual((await save(dm, campaign, page.id, later)).json(), { bodyRev: 3, links: {}, images: [], labels: { [handle]: "Mira" }, kept: [] }, "the link map is projected now");
    await owner.query("update pages set trashed_at = now() where id = $1", [page.id]);
    assert.deepEqual((await save(dm, campaign, page.id, later)).json(), { bodyRev: 3, links: {}, images: [], labels: { [handle]: "Mira" }, kept: [] });
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    assert.deepEqual((await save(dm, campaign, page.id, later)).json(), { bodyRev: 3, links: {}, images: [], labels: { [handle]: "Mira" }, kept: [] });
    // Its target deleted for good, as Delete now and the purge do.
    await owner.query("update campaigns set archived_at = null where id = $1", [campaign]);
    await owner.query("update pages set trashed_at = null where id = $1", [target.id]);
    assert.deepEqual(Object.keys((await save(dm, campaign, page.id, later)).json<SaveBodyAnswer>().links), [handle]);
    await owner.query("delete from pages where id = $1", [target.id]);
    assert.deepEqual((await save(dm, campaign, page.id, later)).json(), { bodyRev: 3, links: {}, images: [], labels: { [handle]: "Mira" }, kept: [] });
    const after = await stored(page.id);
    assert.deepEqual([after.body_rev, after.body_save], [3, later.saveId]);
  });

  test("a page in the trash answers 409 page_in_trash and an archived campaign 409 campaign_archived to a new save, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    await owner.query("update pages set trashed_at = now() where id = $1", [page.id]);
    assert.deepEqual((await save(dm, campaign, page.id, newSave(0, body(canary())))).json(), { error: "page_in_trash" });
    await owner.query("update pages set trashed_at = null where id = $1", [page.id]);
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    assert.deepEqual((await save(dm, campaign, page.id, newSave(0, body(canary())))).json(), { error: "campaign_archived" });
    assert.equal((await stored(page.id)).body_rev, 0);
  });

  test("every role: one 404 not_found for another campaign's member, a made-up or malformed ID and a Player naming a DM's page, 401 signed out, 403 read_only for a Viewer, even on its own only-me page", async () => {
    const [dm, player, viewer, outsider] = [await member(), await member(), await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "player"],
    ]);
    await seeded([[outsider, "dm"]]);
    const dmPage = await made(dm, campaign);
    const viewerPage = await made(viewer, campaign);
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [campaign, viewer.id]);
    const missing = [
      await save(outsider, campaign, dmPage.id, newSave(0, body(canary()))),
      await save(dm, campaign, randomUUID(), newSave(0, body(canary()))),
      await save(dm, campaign, "not-a-uuid", newSave(0, body(canary()))),
      await save(player, campaign, dmPage.id, newSave(0, body(canary()))),
      await save(dm, campaign, viewerPage.id, newSave(0, body(canary()))),
    ];
    for (const res of missing) {
      assert.equal(res.statusCode, 404, res.body);
      assert.equal(res.body, missing[0]?.body);
    }
    assert.equal((await save(null, campaign, dmPage.id, newSave(0, body(canary())))).statusCode, 401);
    assert.deepEqual((await save(viewer, campaign, viewerPage.id, newSave(0, body(canary())))).json(), { error: "read_only" });
    assert.deepEqual([(await stored(dmPage.id)).body_rev, (await stored(viewerPage.id)).body_rev], [0, 0]);
  });

  test("a DM made a Player loses the DMs' page, a Player made a Viewer is refused, and a removed member reads nothing, each mid-edit", async () => {
    const [keeper, dm, codm, player] = [await member(), await member(), await member(), await member()];
    const campaign = await seeded([
      [keeper, "dm"],
      [dm, "dm"],
      [codm, "dm"],
      [player, "player"],
    ]);
    const page = await made(dm, campaign);
    const own = await made(player, campaign);
    assert.equal((await save(dm, campaign, page.id, newSave(0, body(canary())))).statusCode, 200);
    await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [campaign, dm.id]);
    assert.deepEqual((await save(dm, campaign, page.id, newSave(1, body(canary())))).json(), { error: "not_found" });
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [campaign, player.id]);
    assert.deepEqual((await save(player, campaign, own.id, newSave(0, body(canary())))).json(), { error: "read_only" });
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, codm.id]);
    assert.deepEqual((await save(codm, campaign, page.id, newSave(1, body(canary())))).json(), { error: "not_found" });
    assert.deepEqual([(await stored(page.id)).body_rev, (await stored(own.id)).body_rev], [1, 0]);
  });

  test("a DM made a Viewer while a save waited on the campaign's lock is refused with 403 read_only, one removed with 404, and an archive with 409 campaign_archived", async () => {
    for (const [change, answer] of [
      ["update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", { error: "read_only" }],
      ["delete from campaign_members where campaign_id = $1 and account_id = $2", { error: "not_found" }],
      ["update campaigns set archived_at = now() where id = $1 and $2::uuid is not null", { error: "campaign_archived" }],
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
        const pending = save(dm, campaign, page.id, newSave(0, body(canary())));
        await waitForSharedWaiter();
        await holder.query(change, [campaign, dm.id]);
        await holder.query("commit");
        assert.deepEqual((await pending).json(), answer);
      } finally {
        holder.release();
      }
      assert.equal((await stored(page.id)).body_rev, 0);
    }
  });

  test("a save paused between its body update and its link sync holds the campaign's lock, so a demotion, a removal and an archive wait for its commit", async () => {
    for (const change of [
      { path: (c: string, a: string) => `/api/campaigns/${c}/members/${a}/role`, method: "POST", body: { role: "viewer" } },
      { path: (c: string, a: string) => `/api/campaigns/${c}/members/${a}`, method: "DELETE", body: { endSharedInvites: false } },
      { path: (c: string) => `/api/campaigns/${c}/archive`, method: "POST", body: undefined },
    ] as const) {
      const [dm, codm] = [await member(), await member()];
      const campaign = await seeded([
        [dm, "dm"],
        [codm, "dm"],
      ]);
      const page = await made(codm, campaign);
      const target = await made(codm, campaign);
      const handle = randomUUID();
      const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `${canary()} ` }, { type: "pageMention", attrs: { link: handle, text: "Mira" } }] }] };
      // The sync's new link row checks its target's key, which this transaction holds, so the save pauses after its body
      // update and before its link sync.
      const holder = await owner.connect();
      let changed = false;
      try {
        await holder.query("begin");
        await holder.query("select 1 from pages where id = $1 for update", [target.id]);
        const pending = save(codm, campaign, page.id, { ...newSave(0, doc), newLinks: { [handle]: target.id } });
        let paused = false;
        for (let i = 0; i < 300 && !paused; i++) {
          const { rows } = await owner.query<{ n: number }>("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like 'insert into page_links%'");
          paused = (rows[0]?.n ?? 0) > 0;
          if (!paused) await delay(10);
        }
        assert.ok(paused, "the save waits in its link sync");
        assert.equal((await stored(page.id)).body_rev, 0, "the save has not committed");
        const pendingChange = call(change.method, change.path(campaign, dm.id), codm, change.body).then((res) => {
          changed = true;
          return res;
        });
        await delay(300);
        assert.equal(changed, false, "the change waits for the save");
        await holder.query("commit");
        assert.equal((await pending).statusCode, 200);
        assert.ok([200, 204].includes((await pendingChange).statusCode));
      } finally {
        holder.release();
      }
      assert.equal((await stored(page.id)).body_rev, 1);
      assert.equal((await owner.query("select 1 from page_links where source_page_id = $1 and id = $2 and target_page_id = $3", [page.id, handle, target.id])).rowCount, 1, "the link is stored with the body");
      await bytesHold(campaign);
    }
  });

  test("a body past 256 KiB answers 400 page_too_big with its size and the bound, a request past 768 KiB 413 bad_request, and a body outside the schema 400 invalid_body, a table past 20 columns by its row spans included, each changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    const big = { type: "doc", content: Array.from({ length: 300 }, () => ({ type: "paragraph", content: [{ type: "text", text: "x".repeat(900) }] })) };
    const tooBig = await save(dm, campaign, page.id, newSave(0, big));
    assert.equal(tooBig.statusCode, 400);
    const answer = tooBig.json<{ error: string; bytes: number; max: number }>();
    assert.deepEqual([answer.error, answer.max], ["page_too_big", 262_144]);
    assert.ok(answer.bytes > 262_144);
    // A DM's document with its secrets may be 512 KiB, so the route takes 768 KiB (docs/design/m4-audiences.md, section 7).
    const huge = { ...newSave(0, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x".repeat(800 * 1024) }] }] }) };
    const over = await save(dm, campaign, page.id, huge);
    assert.deepEqual([over.statusCode, over.json()], [413, { error: "bad_request" }]);
    // A live edit's JSON can hold one link's attributes for 400 texts while its update holds them once (EDIT-OPUS-27).
    // Here a body comes written out, each text's copy of the link in the request, so the request's limit holds its JSON.
    const href = `https://example.com/${"a".repeat(1_980)}`;
    const amplified = { type: "doc", content: [{ type: "paragraph", content: Array.from({ length: 400 }, (_, i) => ({ type: "text", text: "a", marks: [...(i % 2 === 0 ? [{ type: "bold" }] : []), { type: "link", attrs: { href } }] })) }] };
    const shape = await save(dm, campaign, page.id, newSave(0, amplified));
    assert.deepEqual([shape.statusCode, shape.json()], [413, { error: "bad_request" }], "past the request's limit");
    for (const doc of [
      { type: "doc", content: [{ type: "paragraph", attrs: { style: "color:red" } }] },
      { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }] },
      { type: "doc", content: [{ type: "image", attrs: { src: "https://example.com/a.png" } }] },
      { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "a\u0000b" }] }] },
      // A row span carries its 20 columns into a row of 20 more, 40 in all (M3C-ASTRA-07).
      { type: "doc", content: [{ type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 20, rowspan: 2 }, content: [{ type: "paragraph" }] }] }, { type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 20 }, content: [{ type: "paragraph" }] }] }] }] },
      // One mark of a type at most on a text, as pasted Markdown with the same emphasis nested once made (M3C-ASTRA-04).
      { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "c", marks: [{ type: "bold" }, { type: "italic" }, { type: "bold" }] }] }] },
      "not a document",
    ]) {
      assert.deepEqual((await save(dm, campaign, page.id, newSave(0, doc))).json(), { error: "invalid_body", field: "doc" }, JSON.stringify(doc));
    }
    // A document 5,000 levels deep, past where ProseMirror's recursion gives out, written out by hand since JSON.stringify recurses.
    const deepJson = `{"baseRev":0,"saveId":"${randomUUID()}","newLinks":{},"doc":{"type":"doc","content":[${'{"type":"blockquote","content":['.repeat(5_000)}{"type":"paragraph"}${"]}".repeat(5_000)}]}}`;
    assert.deepEqual((await save(dm, campaign, page.id, deepJson)).json(), { error: "invalid_body", field: "doc" });
    for (const bad of [{ baseRev: -1 }, { saveId: "nope" }, { newLinks: { x: "y" } }]) {
      assert.equal((await save(dm, campaign, page.id, { ...newSave(0, body(canary())), ...bad })).statusCode, 400);
    }
    assert.equal((await stored(page.id)).body_rev, 0);
  });

  test("a data error from the database answers 400 invalid_body, a refusal the editor never sends again, and never a 500", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    const res = await save(dm, campaign, page.id, newSave(0, body(canary())), broken);
    assert.deepEqual([res.statusCode, res.json()], [400, { error: "invalid_body", field: "doc" }]);
    assert.equal((await stored(page.id)).body_rev, 0);
  });

  test("each audience's byte budget refuses a save that grows past it with 409 page_space, and never one that shrinks a page", async () => {
    const [dm, player] = [await member(), await member()];
    const campaign = await seeded([
      [dm, "dm"],
      [player, "player"],
    ]);
    const big = (n: number) => ({ type: "doc", content: Array.from({ length: n }, () => ({ type: "paragraph", content: [{ type: "text", text: "y".repeat(1000) }] })) });
    for (const [who, cap] of [
      [dm, "campaign"],
      [player, "player"],
    ] as const) {
      const pages = [await made(who, campaign), await made(who, campaign), await made(who, campaign), await made(who, campaign), await made(who, campaign)];
      let refused: LightMyRequestResponse | null = null;
      for (const page of pages) {
        const res = await save(who, campaign, page.id, newSave(0, big(240)), tight);
        if (res.statusCode !== 200) {
          refused = res;
          break;
        }
      }
      assert.deepEqual(refused?.json(), { error: "page_space", max: 1_048_576, cap });
      const first = pages[0];
      assert.ok(first);
      assert.equal((await save(who, campaign, first.id, newSave(1, big(10)), tight)).statusCode, 200, "a shrink passes");
      await bytesHold(campaign);
    }
  });

  test("under 2 GiB free, a growing save answers 507 storage_full before any write, while one that keeps or shrinks the body runs", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    assert.equal((await save(dm, campaign, page.id, newSave(0, body("a".repeat(100))))).statusCode, 200);
    const from = lowDiskStatements.length;
    const grown = await save(dm, campaign, page.id, newSave(1, body("a".repeat(200))), lowDisk);
    assert.deepEqual([grown.statusCode, grown.json()], [507, { error: "storage_full" }]);
    assert.equal(lowDiskStatements.slice(from).some((s) => /^\s*(insert|update|delete)\b/i.test(s) && !/rate_events/.test(s)), false, "no write ran");
    assert.equal((await save(dm, campaign, page.id, newSave(1, body("b".repeat(100))), lowDisk)).statusCode, 200, "the same size");
    assert.equal((await save(dm, campaign, page.id, newSave(2, body("c")), lowDisk)).statusCode, 200, "a shrink");
    await bytesHold(campaign);
  });

  test("a save counts toward page:writes", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    for (let i = 0; i < 120; i++) {
      const res = await call("POST", `/api/campaigns/${campaign}/pages/${page.id}/type`, dm, { type: i % 2 === 0 ? "place" : "person" });
      assert.equal(res.statusCode, 200, res.body);
    }
    const limited = await save(dm, campaign, page.id, newSave(0, body(canary())));
    assert.equal(limited.statusCode, 429);
    assert.ok(Number(limited.headers["retry-after"]) > 0);
  });

  test("refuses a cross-site request and text/plain, changing nothing", async () => {
    const dm = await member();
    const campaign = await seeded([[dm, "dm"]]);
    const page = await made(dm, campaign);
    for (const site of ["cross-site", "same-site"]) {
      const cross = await save(dm, campaign, page.id, newSave(0, body(canary())), app, { "sec-fetch-site": site });
      assert.deepEqual([cross.statusCode, cross.json()], [403, { error: "cross_origin" }]);
    }
    const foreign = await app.inject({ method: "POST", url: `/api/campaigns/${campaign}/pages/${page.id}/body`, remoteAddress: freshIp(), headers: { "content-type": "application/json", cookie: `hoard=${dm.cookie}`, origin: "https://evil.example" }, payload: JSON.stringify(newSave(0, body(canary()))) });
    assert.deepEqual([foreign.statusCode, foreign.json()], [403, { error: "cross_origin" }]);
    const plain = await save(dm, campaign, page.id, JSON.stringify(newSave(0, body(canary()))), app, { "content-type": "text/plain" });
    assert.equal(plain.statusCode, 415);
    assert.equal((await stored(page.id)).body_rev, 0);
  });
});

describe("the session binding (D-261202-34)", () => {
  test("a save naming no session, another session of the same account, a co-DM's or a made-up one answers 409 session_changed before anything else and writes nothing, and signed out still answers 401", async () => {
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
    const before = await stored(page.id);
    for (const named of [{ [PAGE_SESSION_HEADER]: "" }, { [PAGE_SESSION_HEADER]: second.id }, { [PAGE_SESSION_HEADER]: codm.session }, { [PAGE_SESSION_HEADER]: randomUUID() }]) {
      // A valid save, then ones the route would refuse on their own, by the document's check or the request's schema,
      // so only the binding, checked first, can answer.
      for (const input of [newSave(0, body(canary())), newSave(0, { type: "doc", content: [{ type: "image" }] }), JSON.stringify({ baseRev: "zero" })]) {
        const res = await save(dm, campaign, page.id, input, app, named);
        assert.deepEqual([res.statusCode, res.json()], [409, { error: "session_changed" }]);
      }
    }
    assert.equal((await save(null, campaign, page.id, newSave(0, body(canary())))).statusCode, 401);
    assert.deepEqual(await stored(page.id), before);
    // The session the cookie names saves.
    assert.equal((await save(dm, campaign, page.id, newSave(0, body(canary())))).statusCode, 200);
  });
});

describe("personal data and logs", () => {
  test("no answer holds an email address, and no log line holds body text, a title, a name, an address or a cookie", () => {
    assert.ok(canaries.length > 20);
    const all = answers.join("\n");
    for (const address of addresses) assert.equal(all.includes(address), false, "an address in an answer");
    const lines = log.lines.join("");
    for (const text of canaries) assert.equal(lines.includes(text), false, "a canary in the log");
  });
});
