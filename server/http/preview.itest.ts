import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { Role } from "#shared/campaigns.ts";
import { PAGE_TYPE_KEYS } from "#shared/pageTypes.ts";
import { PAGE_SESSION_HEADER, type Page, type PageCounts } from "#shared/pages.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, insertPage, latch, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { PREVIEW_ROUTES } from "./preview.ts";

/**
 * **Preview as** through the routes (docs/design/m4-audiences.md, sections
 * 4, 5.4 and 6, rule 4, Appendix D, and section 12's Preview row, with
 * Every route every role and Logs for the header). A DM reads a Player's
 * answers, or a Viewer's for the party, without any only-me page, with
 * `canEdit` false and no `bodyRev`. Anyone but a DM meets `403 dm_only`.
 * An upper-case ID reads as its lower-case form. Every other route
 * answers `400 previewing` and changes nothing. An account that is no
 * Player answers `409 not_a_player`. A write inside the preview's
 * transaction fails, and a demotion committed between two of its
 * statements leaves the next reading nothing. Every request runs as the
 * app's own role, and campaigns, members and pages are made as the owner.
 * server/http/preview.prop.itest.ts checks the answers field by field
 * against the Player's own over random campaigns.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  owner = ownerPool(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; session: string };

async function member(name: string): Promise<Who> {
  const id = await insertAccount(pool, { email: `preview-${randomUUID().slice(0, 8)}@example.com`, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  return { id, cookie: row.token, session: row.id };
}

/**
 * A campaign with two DMs, two Players and a Viewer, and a page of each
 * audience: one only the DMs read, the party's, one shared with Bree, one
 * with Corin, the party's in the trash, and only-me pages of Bree's, the
 * Viewer's and Ash's own from a time Ash was a Player, the last linked from
 * the party's page. Every page but the trashed one has a Status, so a read
 * of its fields shows.
 */
async function table() {
  const [ash, wren, bree, corin, vale, stranger] = [await member("Ash"), await member("Wren"), await member("Bree"), await member("Corin"), await member("Vale"), await member("Kit")];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Preview campaign', $2)", [campaign, ash.id]);
  for (const [who, role] of [
    [ash, "dm"],
    [wren, "dm"],
    [bree, "player"],
    [corin, "player"],
    [vale, "viewer"],
  ] as const) {
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, who.id, role]);
  }
  const other = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by) values ($1, 'Other campaign', $2)", [other, stranger.id]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'player')", [other, stranger.id, bree.id]);
  const page = async (opts: Partial<Parameters<typeof insertPage>[1]>) => {
    const id = await insertPage(owner, { campaign, title: `Page ${randomUUID().slice(0, 8)}`, ...opts });
    if (opts.trashedAt === undefined) await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', '\"alive\"')", [campaign, id]);
    return id;
  };
  const pages = {
    dms: await page({}),
    party: await page({ audience: "party" }),
    bree: await page({ audience: "chosen", readers: [bree.id] }),
    corin: await page({ audience: "chosen", readers: [corin.id] }),
    trashed: await page({ audience: "party", trashedAt: new Date() }),
    breeOwn: await page({ owner: bree.id }),
    valeOwn: await page({ owner: vale.id }),
    ashOwn: await page({ owner: ash.id, createdBy: ash.id }),
  };
  await owner.query(
    `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
     values ($1, $2, $3, 'body', $4, 'A sentence.', 0, 1), ($1, $5, $3, 'body', $6, 'Another sentence.', 0, 1)`,
    [pages.party, randomUUID(), campaign, pages.ashOwn, randomUUID(), pages.bree],
  );
  return { ash, wren, bree, corin, vale, stranger, campaign, other, pages };
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, opts: { preview?: string; body?: unknown } = {}): Promise<LightMyRequestResponse> {
  const headers: Record<string, string> = { "sec-fetch-site": "same-origin" };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (who) {
    headers.cookie = `hoard=${who.cookie}`;
    headers[PAGE_SESSION_HEADER] = who.session;
  }
  if (opts.preview !== undefined) headers[PREVIEW_HEADER] = opts.preview;
  return app.inject({ method, url, remoteAddress: freshIp(), headers, ...(opts.body === undefined ? {} : { payload: JSON.stringify(opts.body) }) });
}

/** Every previewable read of a campaign and its pages, as `[METHOD, url, body]`, a HEAD of each GET among them. */
function reads(campaign: string, pages: readonly string[]): Array<[InjectOptions["method"], string, unknown]> {
  const out: Array<[InjectOptions["method"], string, unknown]> = [
    ["GET", `/api/campaigns/${campaign}`, undefined],
    ["HEAD", `/api/campaigns/${campaign}`, undefined],
    ["GET", `/api/campaigns/${campaign}/pages?type=person&sort=name`, undefined],
    ["HEAD", `/api/campaigns/${campaign}/pages?type=person&sort=changed`, undefined],
    ["GET", `/api/campaigns/${campaign}/pages?sort=changed&limit=8`, undefined],
    ["POST", `/api/campaigns/${campaign}/pages/match`, { q: "page" }],
    ["POST", `/api/campaigns/${campaign}/pages/match`, { q: "" }],
  ];
  for (const id of pages) {
    out.push(["GET", `/api/campaigns/${campaign}/pages/${id}`, undefined], ["HEAD", `/api/campaigns/${campaign}/pages/${id}`, undefined]);
    out.push(["GET", `/api/campaigns/${campaign}/pages/${id}/preview`, undefined], ["HEAD", `/api/campaigns/${campaign}/pages/${id}/preview`, undefined]);
    out.push(["GET", `/api/campaigns/${campaign}/pages/${id}/linked-from`, undefined], ["HEAD", `/api/campaigns/${campaign}/pages/${id}/linked-from`, undefined]);
  }
  return out;
}

type CampaignAnswer = { role: Role; pageCounts: PageCounts; dmCount: number; onlyMePages: number };

/** Every row the routes could change, as the owner reads it, to show a refused preview changed nothing. */
async function snapshot(campaign: string): Promise<unknown> {
  const rows = async (sql: string) => (await owner.query(sql, [campaign])).rows;
  return {
    campaigns: await rows("select * from campaigns where id = $1"),
    members: await rows("select * from campaign_members where campaign_id = $1 order by account_id"),
    pages: await rows("select * from pages where campaign_id = $1 order by id"),
    fields: await rows("select * from page_fields where campaign_id = $1 order by page_id, key"),
    links: await rows("select * from page_links where campaign_id = $1 order by source_page_id, id"),
    reveals: await rows("select * from reveals where campaign_id = $1 order by id"),
    bytes: await rows("select * from page_bytes where campaign_id = $1 order by owner_id nulls first"),
    history: await rows("select * from history_bytes where campaign_id = $1"),
    invites: await rows("select * from campaign_invites where campaign_id = $1 order by id"),
  };
}

describe("a DM's preview reads as the Player or the party", () => {
  test("as Bree: her role, the party's pages and hers, no only-me page of anyone's, canEdit false and no bodyRev, trash or readers", async () => {
    const t = await table();
    const as = (method: InjectOptions["method"], url: string, body?: unknown) => call(method, url, t.ash, { preview: t.bree.id, body });
    const c = (await as("GET", `/api/campaigns/${t.campaign}`)).json<CampaignAnswer>();
    assert.equal(c.role, "player");
    assert.equal(c.onlyMePages, 0, "a preview reads no only-me pages, Bree's own included");
    assert.equal(c.pageCounts.person, 2, "the party's page and hers, outside the trash");
    assert.equal(c.dmCount, 2);
    const own = (await call("GET", `/api/campaigns/${t.campaign}`, t.bree)).json<CampaignAnswer>();
    assert.equal(own.pageCounts.person, 3, "her own answer counts her only-me page too");
    for (const [name, id] of Object.entries(t.pages)) {
      const res = await as("GET", `/api/campaigns/${t.campaign}/pages/${id}`);
      if (name !== "party" && name !== "bree") {
        assert.equal(res.statusCode, 404, `${name}: ${res.body}`);
        continue;
      }
      const page = res.json<{ page: Page }>().page;
      assert.equal(page.canEdit, false);
      assert.equal(page.bodyRev, null);
      assert.equal(page.trash, null);
      assert.deepEqual(page.audience, name === "bree" ? { kind: "chosen", you: true } : { kind: "party" });
      assert.deepEqual(page.fields, { status: "alive" });
      if (name === "party") assert.deepEqual(Object.values(page.links).map((l) => l.pageId), [t.pages.bree], "the link to Ash's own page reads as text");
    }
    const linked = (await as("GET", `/api/campaigns/${t.campaign}/pages/${t.pages.bree}/linked-from`)).json<{ links: Array<{ pageId: string }> }>();
    assert.deepEqual(linked.links.map((l) => l.pageId), [t.pages.party]);
    const listed = (await as("GET", `/api/campaigns/${t.campaign}/pages?type=person&sort=name`)).json<{ pages: Array<{ id: string }> }>();
    assert.deepEqual(new Set(listed.pages.map((p) => p.id)), new Set([t.pages.party, t.pages.bree]));
  });

  test("as the party: a Viewer's role and the party's pages alone", async () => {
    const t = await table();
    const c = (await call("GET", `/api/campaigns/${t.campaign}`, t.ash, { preview: "party" })).json<CampaignAnswer>();
    assert.equal(c.role, "viewer");
    assert.equal(c.onlyMePages, 0);
    assert.equal(c.pageCounts.person, 1);
    const ok = new Set<string>();
    for (const id of Object.values(t.pages)) if ((await call("GET", `/api/campaigns/${t.campaign}/pages/${id}`, t.ash, { preview: "party" })).statusCode === 200) ok.add(id);
    assert.deepEqual(ok, new Set([t.pages.party]));
    const vale = (await call("GET", `/api/campaigns/${t.campaign}`, t.vale)).json<CampaignAnswer>();
    assert.deepEqual({ ...vale, onlyMePages: 0, pageCounts: { ...vale.pageCounts, person: vale.pageCounts.person - 1 } }, c, "the Viewer's own answer but her only-me page");
  });

  test("the list of every type answers each member and each preview the rows of the types' own lists and no other (D-261225-23)", async () => {
    const t = await table();
    const page = (opts: Partial<Parameters<typeof insertPage>[1]>) => insertPage(owner, { campaign: t.campaign, title: `Page ${randomUUID().slice(0, 8)}`, ...opts });
    const place = await page({ type: "place", title: "The Docks", audience: "party" });
    const quest = await page({ type: "quest", title: "Find the crane", owner: t.corin.id });
    await page({ type: "item", title: "A sunk bell", audience: "party", trashedAt: new Date() });
    // The page itself holds the alias, and its real name is Bree's and the DMs'.
    const mira = await page({ type: "character", title: "The Harbormaster", audience: "party" });
    await owner.query("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience, readers) values ($1, $2, $3, 'title', '\"Mira Vell\"', array['miravell'], 'chosen', $4)", [t.campaign, mira, randomUUID(), [t.bree.id]]);
    await owner.query("update pages set updated_at = now() - interval '1 hour' where campaign_id = $1 and id <> $2", [t.campaign, place]);
    await insertPage(owner, { campaign: t.other, title: "Another campaign's", audience: "party" });

    type Row = { id: string; type: string; title: string; updatedAt: string };
    type List = { pages: Row[]; after: string | null };
    const base = `/api/campaigns/${t.campaign}/pages`;
    const { dms, party, bree, corin, breeOwn, valeOwn, ashOwn } = t.pages;
    const everyone = [party, place, mira];
    for (const [what, who, preview, reads, name] of [
      ["Ash", t.ash, undefined, [...everyone, dms, bree, corin, ashOwn], "Mira Vell"],
      ["Wren", t.wren, undefined, [...everyone, dms, bree, corin], "Mira Vell"],
      ["Bree", t.bree, undefined, [...everyone, bree, breeOwn], "Mira Vell"],
      ["Corin", t.corin, undefined, [...everyone, corin, quest], "The Harbormaster"],
      ["Vale", t.vale, undefined, [...everyone, valeOwn], "The Harbormaster"],
      ["a preview as Bree", t.ash, t.bree.id, [...everyone, bree], "Mira Vell"],
      ["a preview as Corin", t.ash, t.corin.id, [...everyone, corin], "The Harbormaster"],
      ["a preview as the party", t.ash, "party", everyone, "The Harbormaster"],
    ] as const) {
      const list = async (query: string) => {
        const res = await call("GET", `${base}?${query}`, who, { ...(preview === undefined ? {} : { preview }) });
        assert.equal(res.statusCode, 200, `${what}: ${res.body}`);
        return res.json<List>();
      };
      for (const sort of ["name", "changed"]) {
        const all = await list(`sort=${sort}`);
        assert.deepEqual(all.pages.map((p) => p.id).sort(), [...reads].sort(), `${what}, by ${sort}`);
        assert.equal(all.after, null);
        assert.equal(all.pages.find((p) => p.id === mira)!.title, name, what);
        for (const type of PAGE_TYPE_KEYS) assert.deepEqual((await list(`type=${type}&sort=${sort}`)).pages, all.pages.filter((p) => p.type === type), `${what}, ${type} by ${sort}`);
        // Two at a time, each after the last one's place.
        const some: Row[] = [];
        for (let after: string | null = ""; after !== null; ) {
          const next: List = await list(`sort=${sort}&limit=2${after === "" ? "" : `&after=${after}`}`);
          assert.ok(next.pages.length <= 2);
          some.push(...next.pages);
          after = next.after;
        }
        assert.deepEqual(some, all.pages, `${what}, two at a time by ${sort}`);
        if (sort === "changed") {
          // Its real name is the newest write of all, which moves the page only for those who read it.
          assert.equal(all.pages[0]!.id, name === "Mira Vell" ? mira : place, `${what}: the newest first`);
          assert.deepEqual(all.pages.map((p) => p.updatedAt), all.pages.map((p) => p.updatedAt).sort().reverse(), what);
        }
      }
    }
    assert.equal((await call("GET", `${base}?sort=changed`, t.stranger)).statusCode, 404);
    assert.equal((await call("GET", `${base}?sort=changed`, null)).statusCode, 401);
    const unread = await call("GET", `${base}?sort=changed&after=${dms}`, t.bree);
    assert.deepEqual([unread.statusCode, unread.json()], [400, { error: "invalid_body", field: "after" }], "a cursor she can't read is a missing one");
    for (const query of ["limit=0", "limit=101", "limit=1.5", "limit=many", "limit=", "limit=2&limit=3", "type=", "type=dragon"]) assert.equal((await call("GET", `${base}?${query}`, t.ash)).statusCode, 400, query);
  });

  test("an upper-case ID reads as its lower-case form, on every previewable route", async () => {
    const t = await table();
    for (const [method, url, body] of reads(t.campaign, Object.values(t.pages))) {
      const [lower, upper] = [await call(method, url, t.ash, { preview: t.bree.id, body }), await call(method, url, t.ash, { preview: t.bree.id.toUpperCase(), body })];
      assert.equal(upper.statusCode, lower.statusCode, url);
      assert.equal(upper.body, lower.body, url);
    }
  });

  test("the hook's routes are the reads of section 4, each with its HEAD", () => {
    const gets = [...PREVIEW_ROUTES].filter((r) => r.startsWith("GET "));
    for (const get of gets) assert.ok(PREVIEW_ROUTES.has(get.replace("GET ", "HEAD ")), get);
    assert.deepEqual(
      [...PREVIEW_ROUTES].filter((r) => !r.startsWith("HEAD ")).sort(),
      ["GET /api/campaigns/:id", "GET /api/campaigns/:id/pages", "GET /api/campaigns/:id/pages/:pageId", "GET /api/campaigns/:id/pages/:pageId/linked-from", "GET /api/campaigns/:id/pages/:pageId/preview", "POST /api/campaigns/:id/pages/match"],
    );
  });
});

describe("who may preview, and as whom", () => {
  test("a Player, a Viewer, another campaign's DM and no session never preview: 403 dm_only, 404 or 401 on every previewable route", async () => {
    const t = await table();
    for (const [method, url, body] of reads(t.campaign, [t.pages.party, t.pages.dms])) {
      for (const who of [t.bree, t.corin, t.vale]) {
        for (const preview of [t.bree.id, "party", t.ash.id, "nonsense"]) assert.equal((await call(method, url, who, { preview, body })).statusCode, 403, `${url} as a non-DM previewing ${preview}`);
      }
      assert.equal((await call(method, url, t.stranger, { preview: t.bree.id, body })).statusCode, 404, `${url} from another campaign's DM`);
      assert.equal((await call(method, url, null, { preview: t.bree.id, body })).statusCode, 401, `${url} with no session`);
    }
    const refused = await call("GET", `/api/campaigns/${t.campaign}`, t.bree, { preview: "party" });
    assert.equal(refused.json<{ error: string }>().error, "dm_only");
  });

  test("an account that is no Player now answers 409 not_a_player: a Viewer, a DM, another campaign's Player, a made-up ID, text, and a Player removed or made a Viewer", async () => {
    const t = await table();
    const at = `/api/campaigns/${t.campaign}/pages/${t.pages.party}`;
    for (const preview of [t.vale.id, t.wren.id, t.ash.id, t.stranger.id, randomUUID(), "not-an-id", "", `${t.bree.id}, ${t.corin.id}`]) {
      const res = await call("GET", at, t.ash, { preview });
      assert.equal(res.statusCode, 409, `${preview}: ${res.body}`);
      assert.equal(res.json<{ error: string }>().error, "not_a_player");
    }
    assert.equal((await call("GET", at, t.ash, { preview: t.corin.id })).statusCode, 200);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [t.campaign, t.corin.id]);
    assert.equal((await call("GET", at, t.ash, { preview: t.corin.id })).statusCode, 409, "Corin removed");
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [t.campaign, t.bree.id]);
    assert.equal((await call("GET", `/api/campaigns/${t.campaign}`, t.ash, { preview: t.bree.id })).statusCode, 409, "Bree made a Viewer");
  });

  test("the header at every other route answers 400 previewing, for anyone, and changes nothing", async () => {
    const t = await table();
    const before = await snapshot(t.campaign);
    const c = `/api/campaigns/${t.campaign}`;
    const p = `${c}/pages/${t.pages.dms}`;
    const writes: Array<[InjectOptions["method"], string, unknown]> = [
      ["POST", `${c}/pages`, { type: "person", title: "Made in a preview" }],
      ["POST", `${p}/body`, { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Saved in a preview" }] }] }, newLinks: {} }],
      ["POST", `${p}/properties`, { title: "Renamed in a preview" }],
      ["POST", `${p}/type`, { type: "place" }],
      ["DELETE", p, undefined],
      ["POST", `${c}/pages/${t.pages.trashed}/restore`, {}],
      ["DELETE", `${c}/trash/${t.pages.trashed}`, undefined],
      ["POST", `${p}/audience`, { audience: "party" }],
      ["POST", `${c}/name`, { name: "Renamed" }],
      ["POST", `${c}/archive`, {}],
      ["POST", `${c}/members/${t.corin.id}/role`, { role: "viewer" }],
      ["DELETE", `${c}/members/${t.corin.id}`, { endSharedInvites: false }],
      ["POST", `${c}/invites`, { role: "player", uses: 1, days: 1 }],
      ["POST", `${c}/leave`, {}],
      ["DELETE", c, { name: "Preview campaign" }],
      ["POST", "/api/account/name", { displayName: "Renamed" }],
      ["POST", "/api/account/look", { scale: 115, easyFont: true }],
      ["DELETE", "/api/session", undefined],
    ];
    const otherReads: Array<[InjectOptions["method"], string, unknown]> = [
      ["GET", `${c}/trash`, undefined],
      ["GET", `${p}/history`, undefined],
      ["HEAD", `${p}/history`, undefined],
      ["GET", `${c}/who-knows-what`, undefined],
      ["GET", `${c}/who-knows-what?member=party`, undefined],
      ["GET", `${c}/members`, undefined],
      ["GET", `${c}/invites`, undefined],
      ["GET", "/api/campaigns", undefined],
      ["GET", "/api/account", undefined],
      ["GET", "/api/sessions", undefined],
      ["GET", "/api/config", undefined],
      ["GET", "/healthz", undefined],
      ["GET", "/api/no-such-route", undefined],
      ["GET", "/no-such-file", undefined],
    ];
    for (const [method, url, body] of [...writes, ...otherReads]) {
      for (const who of [t.ash, t.bree, null]) {
        for (const preview of [t.bree.id, "party"]) {
          const res = await call(method, url, who, { preview, body });
          assert.equal(res.statusCode, 400, `${method} ${url}: ${res.body}`);
          if (method !== "HEAD") assert.deepEqual(res.json(), { error: "previewing" }, `${method} ${url}`);
          assert.equal(res.headers["cache-control"] === "no-store" || !url.startsWith("/api/"), true, `${url} is kept in no cache`);
        }
      }
    }
    assert.deepEqual(await snapshot(t.campaign), before, "nothing changed");
    assert.equal((await call("GET", `${c}/pages/${t.pages.dms}`, t.ash)).json<{ page: Page }>().page.canEdit, true, "the session still works");
  });

  test("a preview writes no log line of its own, and its refusals none either", async () => {
    const t = await table();
    const from = log.lines.length;
    for (const [method, url, body] of reads(t.campaign, [t.pages.party])) await call(method, url, t.ash, { preview: t.bree.id, body });
    await call("GET", `/api/campaigns/${t.campaign}`, t.bree, { preview: "party" });
    await call("GET", `/api/campaigns/${t.campaign}`, t.ash, { preview: t.vale.id });
    await call("POST", `/api/campaigns/${t.campaign}/pages`, t.ash, { preview: "party", body: { type: "person", title: "x" } });
    const lines = log.lines.slice(from).join("");
    assert.ok(!/"msg":"(?!incoming request|request completed)/.test(lines), lines);
  });
});

describe("the preview's transaction", () => {
  test("begins read only, so a write inside it fails, and a preview is set nowhere else", async () => {
    const t = await table();
    const scope = { account: t.ash.id, campaign: t.campaign };
    await assert.rejects(
      withReadOnlyScope(pool, scope, async (tx) => {
        await setPreview(tx, t.bree.id);
        assert.equal((await tx.query<{ ro: string; iso: string }>("select current_setting('transaction_read_only') as ro, current_setting('transaction_isolation') as iso")).rows[0]!.ro, "on");
        await tx.query("update pages set title = 'Written in a preview' where id = $1", [t.pages.party]);
      }),
      (err: { code?: string }) => err.code === "25006",
    );
    const { rows } = await withReadOnlyScope(pool, scope, (tx) => tx.query<{ iso: string }>("select current_setting('transaction_isolation') as iso"));
    assert.equal(rows[0]!.iso, "read committed", "the Player's own reads' level, which no BEGIN changes");
    await assert.rejects(withScope(pool, scope, (tx) => setPreview(tx, t.bree.id)), /withReadOnlyScope/);
    await assert.rejects(withReadOnlyScope(pool, scope, (tx) => setPreview(tx, t.bree.id.toUpperCase())), /lower-case/);
    // The connection the preview ran on reads as the DM for its next borrower.
    const reads = await Promise.all(Array.from({ length: 8 }, () => withScope(pool, scope, async (tx) => (await tx.query<{ preview: string; role: string }>("select hoard_preview() as preview, hoard_viewer_role() as role")).rows[0]!)));
    for (const r of reads) assert.deepEqual(r, { preview: "", role: "dm" });
  });

  test("a DM demoted between two of the preview's statements reads nothing from the next on (D-261206-37)", async () => {
    const t = await table();
    const fields = "select f.key, f.value, false as narrow from page_fields f";
    const held = latch();
    const reached = latch();
    let pause = false;
    // The app's pool, holding a previewed page read just before its fields' statement, after the page's own row was read.
    const pausing = new Proxy(pool, {
      get(target, prop) {
        const own = Reflect.get(target, prop, target) as unknown;
        if (prop !== "connect") return typeof own === "function" ? own.bind(target) : own;
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, q) {
              const value = Reflect.get(c, q, c) as unknown;
              if (q !== "query" || typeof value !== "function") return typeof value === "function" ? value.bind(c) : value;
              return async (text: string, values?: unknown[]) => {
                if (pause && typeof text === "string" && text.startsWith(fields)) {
                  pause = false;
                  reached.open();
                  await held.wait;
                }
                return (value as (t: string, v?: unknown[]) => Promise<unknown>).call(c, text, values);
              };
            },
          });
        };
      },
    });
    const paused = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool: pausing, log: new LogCapture(), dist: null });
    try {
      const at = `/api/campaigns/${t.campaign}/pages/${t.pages.party}`;
      const headers = { "sec-fetch-site": "same-origin", cookie: `hoard=${t.ash.cookie}`, [PAGE_SESSION_HEADER]: t.ash.session, [PREVIEW_HEADER]: t.bree.id };
      const before = await paused.inject({ method: "GET", url: at, remoteAddress: freshIp(), headers });
      assert.deepEqual(before.json<{ page: Page }>().page.fields, { status: "alive" }, "with no demotion, the fields read");
      pause = true;
      const answer = paused.inject({ method: "GET", url: at, remoteAddress: freshIp(), headers });
      await reached.wait;
      // From another connection, as the owner: Ash is a Player from here on, and the change commits while the preview's transaction is open.
      await owner.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [t.campaign, t.ash.id]);
      held.open();
      const res = await answer;
      assert.equal(res.statusCode, 200, res.body);
      const page = res.json<{ page: Page }>().page;
      assert.deepEqual(page.fields, {}, "the statement after the demotion read no field");
      assert.deepEqual(page.links, {}, "nor any link");
      assert.equal((await call("GET", at, t.ash, { preview: t.bree.id })).statusCode, 403, "and the next preview is refused");
    } finally {
      held.open();
      await paused.close();
    }
  });
});
