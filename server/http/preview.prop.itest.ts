import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance, InjectOptions } from "fastify";
import fc from "fast-check";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { nameKeys, PAGE_SESSION_HEADER } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { EMPTY_BODY, freshIp, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { PREVIEW_ROUTES } from "./preview.ts";

/**
 * Section 12's Preview row (docs/design/m4-audiences.md, section 5.4,
 * D-261206-36): for every random campaign, a DM's preview as each Player
 * equals that Player's own answers through every previewable route, field
 * by field, without their only-me pages, and a preview as the party a
 * Viewer's, `canEdit` false and no `bodyRev` included. Random members of
 * every role, pages of every audience, in the trash or not, only-me pages
 * of members of each role, Status and Other names, and links between them
 * all, a campaign archived or not, seeded as the owner. Every preview is
 * read first. Then every only-me page is deleted, as the owner, which
 * changes nothing a preview read, and each Player, and a Viewer who never
 * owned a page, reads their own answers through the same routes, which
 * must equal the previews' to the byte. `onlyMePages` then reads 0 on both
 * sides, the one field a Player's own answer with their pages would hold
 * apart (D-261206-36).
 */

const { seed, runs } = runSettings(process.env);
const ACCOUNTS = 5;
const TYPES = ["person", "place", "character"] as const satisfies readonly PageType[];
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let pool: pg.Pool;
let app: FastifyInstance;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  pool = testPool({ connectionString: db.url, max: 8 });
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, dist: null });
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const titleShape = fc.array(fc.constantFrom("a", "b"), { minLength: 1, maxLength: 2 }).map((t) => t.join(""));
const worldShape = fc.record({
  // The first account is always a DM, who previews. The rest may be anything, or no member.
  roles: fc.array(fc.option(fc.constantFrom("dm", "player", "viewer"), { nil: null }), { minLength: ACCOUNTS - 1, maxLength: ACCOUNTS - 1 }),
  archived: fc.boolean(),
  pages: fc.array(
    fc.record({
      type: fc.constantFrom(...TYPES),
      title: titleShape,
      owner: fc.option(fc.nat({ max: ACCOUNTS - 1 }), { nil: null }),
      audience: fc.constantFrom("dms", "party", "chosen"),
      readers: fc.array(fc.boolean(), { minLength: ACCOUNTS, maxLength: ACCOUNTS }),
      trashed: fc.boolean(),
      updatedAt: fc.nat({ max: 20 }),
      status: fc.option(fc.constantFrom("alive", "dead", "missing"), { nil: null }),
      otherNames: fc.option(fc.array(titleShape, { minLength: 1, maxLength: 2 }), { nil: null }),
    }),
    { minLength: 1, maxLength: 8 },
  ),
  links: fc.array(fc.record({ source: fc.nat(), target: fc.option(fc.nat(), { nil: null }), part: fc.constantFrom("body", "location"), detached: fc.boolean() }), { maxLength: 8 }),
  cursors: fc.array(fc.nat(), { maxLength: 2 }),
});

type Shape = typeof worldShape extends fc.Arbitrary<infer T> ? T : never;
type Device = { account: string; cookie: string; session: string; ip: string };
type World = { campaign: string; roles: Array<"dm" | "player" | "viewer" | null>; devices: Device[]; probe: Device; pages: string[]; owned: Array<number | null> };

async function device(account: string): Promise<Device> {
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, account));
  assert.ok(row);
  return { account, cookie: row.token, session: row.id, ip: freshIp() };
}

/** Seeds the world as the owner: its members, a Viewer who owns nothing, and its pages, fields and links. */
async function seedCampaign(shape: Shape): Promise<World> {
  const roles: World["roles"] = ["dm", ...shape.roles];
  const accounts: string[] = [];
  for (let i = 0; i < ACCOUNTS; i++) accounts.push(await insertAccount(owner, { displayName: `Account ${i}` }));
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Previewed', $2, case when $3 then now() end)", [campaign, accounts[0], shape.archived]);
  for (const [i, role] of roles.entries()) if (role) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaign, accounts[i], role]);
  const probeAccount = await insertAccount(owner, { displayName: "A Viewer who owns nothing" });
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'viewer')", [campaign, probeAccount]);
  const pages: string[] = [];
  const owned: Array<number | null> = [];
  for (const p of shape.pages) {
    const id = randomUUID();
    // An only-me page of an account that was a member once, in any role now, or none.
    const ownerIndex = p.owner;
    const readers = ownerIndex === null && p.audience === "chosen" ? p.readers.flatMap((on, i) => (on && roles[i] === "player" ? [accounts[i]!] : [])).sort() : [];
    const audience = ownerIndex !== null ? "author" : p.audience === "chosen" && readers.length === 0 ? "dms" : p.audience;
    await owner.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, updated_at, trashed_at, trashed_by, readers)
       values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, case when $10 then $9::timestamptz end, case when $10 then $11::uuid end, $12)`,
      [id, campaign, p.type, p.title, nameKeys(p.title), audience, ownerIndex === null ? null : accounts[ownerIndex], JSON.stringify(EMPTY_BODY), new Date(BASE + p.updatedAt * 1_000), p.trashed, accounts[0], readers],
    );
    if (p.status !== null && p.type !== "place") await owner.query("insert into page_fields (campaign_id, page_id, key, value) values ($1, $2, 'status', $3)", [campaign, id, JSON.stringify(p.status)]);
    if (p.otherNames !== null) {
      await owner.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, 'other_names', $3, $4)", [campaign, id, JSON.stringify(p.otherNames), [...new Set(p.otherNames.flatMap((n) => nameKeys(n)))]]);
    }
    pages.push(id);
    owned.push(ownerIndex);
  }
  for (const l of shape.links) {
    const source = pages[l.source % pages.length]!;
    const target = l.target === null ? null : pages[l.target % pages.length]!;
    const handle = randomUUID();
    await owner.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, detached_at)
       values ($1, $2, $3, $4, $5, $6, 0, 1, case when $7 then now() end)`,
      [source, handle, campaign, l.part, target, `Sentence ${handle.slice(0, 8)}`, l.detached],
    );
  }
  const devices: Device[] = [];
  for (const a of accounts) devices.push(await device(a));
  return { campaign, roles, devices, probe: await device(probeAccount), pages, owned };
}

/** Every previewable route over the world's pages, a page that is no one's and cursors from any page among them. */
function requests(w: World, cursors: number[]): Array<{ route: string; method: InjectOptions["method"]; url: string; body?: unknown }> {
  const c = `/api/campaigns/${w.campaign}`;
  const none = "00000000-0000-4000-8000-000000000000";
  const ids = [...w.pages, none];
  const out: Array<{ route: string; method: InjectOptions["method"]; url: string; body?: unknown }> = [
    { route: "GET /api/campaigns/:id", method: "GET", url: c },
    { route: "HEAD /api/campaigns/:id", method: "HEAD", url: c },
    { route: "HEAD /api/campaigns/:id/pages", method: "HEAD", url: `${c}/pages?type=person&sort=name` },
  ];
  // Home's list has no type.
  for (const type of [...TYPES, null]) {
    for (const sort of ["name", "changed"]) {
      for (const after of [undefined, ...cursors.map((n) => ids[n % ids.length]!)]) out.push({ route: "GET /api/campaigns/:id/pages", method: "GET", url: `${c}/pages?${type === null ? "" : `type=${type}&`}sort=${sort}${after ? `&after=${after}` : ""}` });
    }
  }
  for (const [q, types] of [["", undefined], ["a", undefined], ["B", undefined], ["ab", undefined], ["", ["place"]], ["b", ["person", "character"]]] as const) {
    out.push({ route: "POST /api/campaigns/:id/pages/match", method: "POST", url: `${c}/pages/match`, body: { q, ...(types ? { types } : {}) } });
  }
  for (const id of ids) {
    out.push({ route: "GET /api/campaigns/:id/pages/:pageId", method: "GET", url: `${c}/pages/${id}` });
    out.push({ route: "GET /api/campaigns/:id/pages/:pageId/preview", method: "GET", url: `${c}/pages/${id}/preview` });
    out.push({ route: "GET /api/campaigns/:id/pages/:pageId/linked-from", method: "GET", url: `${c}/pages/${id}/linked-from` });
  }
  const first = w.pages[0]!;
  out.push({ route: "HEAD /api/campaigns/:id/pages/:pageId", method: "HEAD", url: `${c}/pages/${first}` });
  out.push({ route: "HEAD /api/campaigns/:id/pages/:pageId/preview", method: "HEAD", url: `${c}/pages/${first}/preview` });
  out.push({ route: "HEAD /api/campaigns/:id/pages/:pageId/linked-from", method: "HEAD", url: `${c}/pages/${first}/linked-from` });
  return out;
}

type Answer = { status: number; body: string; headers: Record<string, unknown> };

async function answers(w: World, from: Device, preview: string | null, cursors: number[]): Promise<Answer[]> {
  const out: Answer[] = [];
  for (const r of requests(w, cursors)) {
    const headers: Record<string, string> = { "sec-fetch-site": "same-origin", cookie: `hoard=${from.cookie}`, [PAGE_SESSION_HEADER]: from.session };
    if (r.body !== undefined) headers["content-type"] = "application/json";
    if (preview !== null) headers[PREVIEW_HEADER] = preview;
    const res = await app.inject({ method: r.method, url: r.url, remoteAddress: from.ip, headers, ...(r.body === undefined ? {} : { payload: JSON.stringify(r.body) }) });
    const { date: _date, ...rest } = res.headers;
    out.push({ status: res.statusCode, body: res.body, headers: rest });
  }
  return out;
}

/** That no page a preview answers says its reader may write it, or carries a revision or a trash state. */
function readOnly(answers: readonly Answer[]): void {
  for (const a of answers) {
    if (a.status !== 200 || a.body === "") continue;
    const body = JSON.parse(a.body) as { page?: { canEdit: boolean; bodyRev: number | null; trash: unknown } };
    if (!body.page) continue;
    assert.equal(body.page.canEdit, false);
    assert.equal(body.page.bodyRev, null);
    assert.equal(body.page.trash, null);
  }
}

test("the routes the property calls are every route the hook previews", () => {
  const called = new Set(requests({ campaign: randomUUID(), roles: [], devices: [], probe: null as unknown as Device, pages: [randomUUID()], owned: [null] }, []).map((r) => r.route));
  assert.deepEqual([...called].sort(), [...PREVIEW_ROUTES].sort());
});

test("a DM's preview as each Player, and as the party, equals that Player's own answers, and a Viewer's, without any only-me page", async () => {
  await fc.assert(
    fc.asyncProperty(worldShape, async (shape) => {
      const w = await seedCampaign(shape);
      const dm = w.devices[0]!;
      const players = w.roles.flatMap((r, i) => (r === "player" ? [i] : []));
      const previews = new Map<number | "party", Answer[]>();
      for (const p of players) previews.set(p, await answers(w, dm, w.devices[p]!.account.toUpperCase(), shape.cursors));
      previews.set("party", await answers(w, dm, PREVIEW_PARTY, shape.cursors));
      for (const got of previews.values()) readOnly(got);
      // A preview never reads an only-me page, so deleting every one of them changes none of its answers.
      await owner.query("delete from pages where campaign_id = $1 and owner_id is not null", [w.campaign]);
      for (const p of players) assert.deepStrictEqual(previews.get(p), await answers(w, w.devices[p]!, null, shape.cursors), `a preview as Player ${p} is the Player's own answers`);
      assert.deepStrictEqual(previews.get("party"), await answers(w, w.probe, null, shape.cursors), "a preview as the party is a Viewer's own answers");
      for (const [i, role] of w.roles.entries()) {
        if (role !== "viewer") continue;
        assert.deepStrictEqual(previews.get("party"), await answers(w, w.devices[i]!, null, shape.cursors), `and Viewer ${i}'s`);
      }
    }),
    { seed, numRuns: runs ?? 12 },
  );
});
