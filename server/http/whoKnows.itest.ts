import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { PAGE_SESSION_HEADER, type HistoryChange, type Page, type PageAudience } from "#shared/pages.ts";
import type { KnowsEntriesAnswer, KnowsEntry, KnowsMember } from "#shared/whoKnows.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { withScope } from "../campaigns/scope.ts";
import { loadConfig } from "../config.ts";
import { asShown } from "../fixtures/asShown.ts";
import { freshIp, insertAccount, insertPage, insertPlayers, insertSecret, insertTrueValue, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { WHO_KNOWS_SQL } from "../pages/project.ts";
import { LogCapture } from "../testing.ts";

/**
 * **Who knows what** through its route (docs/design/m4-audiences.md,
 * sections 4, 5.5 and 7, Appendix D, and section 12's History and Who
 * knows what row, with Every route every role and Logs for the route):
 * the Players for a DM alone, then what one of them or the party reads
 * now, from the current audiences, reader lists and trash, and what they
 * no longer read, from history, newest first, 100 at a time, and **Share
 * again** through the audience route. Every request runs as the app's own
 * role. Campaigns, members, pages, trims and history that tests start
 * from are made as the owner. server/pages/whoKnows.prop.itest.ts checks
 * every member's list against a model over random campaigns.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
const log = new LogCapture();
/** Display names, titles and cookies, none of which may reach the log. */
const canaries: string[] = [];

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

type Who = { id: string; cookie: string; session: string; name: string };
type Role = "dm" | "player" | "viewer";

/** An account with a canary name, and a signed-in device of it. */
async function member(name = `Canary ${randomUUID().slice(0, 8)}`): Promise<Who> {
  const id = await insertAccount(pool, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(name, row.token);
  return { id, cookie: row.token, session: row.id, name };
}

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'Canary campaign', $2, case when $3 then now() end)", [id, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

/** A campaign with two DMs, two Players and a Viewer. */
async function table() {
  const [dm, dm2, bree, corin, viewer] = [await member("Ash"), await member("Wren"), await member("Bree"), await member("Corin"), await member("Vale")];
  const campaign = await seeded([
    [dm, "dm"],
    [dm2, "dm"],
    [bree, "player"],
    [corin, "player"],
    [viewer, "viewer"],
  ]);
  return { dm, dm2, bree, corin, viewer, campaign };
}

/** A DM page only the DMs read, with a canary title, counted as the routes count it. */
async function page(campaign: string, opts: Parameters<typeof insertPage>[1] extends infer O ? Partial<O> : never = {}): Promise<string> {
  const title = `Canary page ${randomUUID().slice(0, 8)}`;
  canaries.push(title);
  const id = await insertPage(owner, { campaign, title, textBytes: 0, ...opts });
  await owner.query("update pages set text_bytes = hoard_page_bytes(id) where id = $1", [id]);
  return id;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}`, [PAGE_SESSION_HEADER]: who.session } : {}) };
  return app.inject({ method, url, remoteAddress: freshIp(), headers, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
}

const knowsUrl = (campaign: string, query: Record<string, string> = {}) => `/api/campaigns/${campaign}/who-knows-what${Object.keys(query).length > 0 ? `?${new URLSearchParams(query)}` : ""}`;
const knows = (who: Who | null, campaign: string, query: Record<string, string> = {}) => call("GET", knowsUrl(campaign, query), who);

async function members(who: Who, campaign: string): Promise<KnowsMember[]> {
  const res = await knows(who, campaign);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ members: KnowsMember[] }>().members;
}

/** One member's whole list, every request of it read until no more follow. */
async function list(who: Who, campaign: string, of: string): Promise<KnowsEntry[]> {
  const out: KnowsEntry[] = [];
  let after: string | null = null;
  do {
    const res = await knows(who, campaign, after === null ? { member: of } : { member: of, after });
    assert.equal(res.statusCode, 200, res.body);
    const answer = res.json<KnowsEntriesAnswer>();
    out.push(...answer.entries);
    after = answer.after;
  } while (after !== null);
  return out;
}

async function shared(who: Who, campaign: string, id: string, body: object): Promise<PageAudience> {
  const { page } = (await call("GET", `/api/campaigns/${campaign}/pages/${id}`, who)).json<{ page: Page }>();
  const res = await call("POST", `/api/campaigns/${campaign}/pages/${id}/audience`, who, asShown(page, body));
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ audience: PageAudience }>().audience;
}

/** The time of a page's newest change, as its history answers it. */
async function newest(who: Who, campaign: string, id: string): Promise<string> {
  const res = await call("GET", `/api/campaigns/${campaign}/pages/${id}/history`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<{ changes: HistoryChange[] }>().changes[0]!.at;
}

const party = { audience: "party" } as const;
const only = { audience: "dms" } as const;
const chosen = (...who: Who[]) => ({ audience: "chosen", readers: who.map((w) => w.id) });

/** What an entry says, without its audience: the page, now or before, the change's kind and side, and whether it is in the trash. */
const said = (e: KnowsEntry) => [e.pageId, e.reads, e.change === null ? null : `${e.change.hidden ? "hidden" : "shared"} ${e.change.via}`, e.trashed] as const;

describe("who knows what", () => {
  test("only a DM reads it: a Player, a Viewer, another campaign's DM, no session and a made-up campaign are refused alike for each list", async () => {
    const { dm, dm2, bree, viewer, campaign } = await table();
    const elsewhere = await member();
    await seeded([[elsewhere, "dm"]]);
    const queries: Array<Record<string, string>> = [{}, { member: bree.id }, { member: "party" }, { member: bree.id, after: randomUUID() }];
    for (const query of queries) {
      assert.equal((await knows(dm, campaign, query)).statusCode, query.after === undefined ? 200 : 400);
      assert.equal((await knows(dm2, campaign, query)).statusCode, query.after === undefined ? 200 : 400);
      for (const who of [bree, viewer]) {
        const res = await knows(who, campaign, query);
        assert.equal(res.statusCode, 403, res.body);
        assert.deepEqual(res.json(), { error: "dm_only" });
      }
      const outside = await knows(elsewhere, campaign, query);
      assert.equal(outside.statusCode, 404);
      assert.deepEqual(outside.json(), { error: "not_found" });
      const madeUp = await knows(dm, randomUUID(), query);
      assert.equal(madeUp.statusCode, 404);
      assert.deepEqual(madeUp.json(), { error: "not_found" });
      const none = await knows(null, campaign, query);
      assert.equal(none.statusCode, 401, none.body);
      assert.deepEqual(none.json(), { error: "no_session" });
    }
    const head = await call("HEAD", knowsUrl(campaign, { member: "party" }), dm);
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, "");
    assert.equal((await call("HEAD", knowsUrl(campaign), bree)).statusCode, 403);
  });

  test("a request that names no member, a cursor without one, or neither an ID nor the party answers 400 invalid_body", async () => {
    const { dm, campaign } = await table();
    const queries: Array<Record<string, string>> = [{ member: "Party" }, { member: "everyone" }, { member: "not-an-id" }, { after: randomUUID() }, { member: "party", after: "not-an-id" }];
    for (const query of queries) {
      const res = await knows(dm, campaign, query);
      assert.equal(res.statusCode, 400, JSON.stringify(query));
      assert.equal(res.json<{ error: string }>().error, "invalid_body");
    }
  });

  test("the members are the campaign's Players by display name, without its DMs, its Viewers, anyone who left and another campaign's", async () => {
    const { dm, bree, corin, campaign } = await table();
    const [aaron, left] = [await member("Aaron"), await member("Left")];
    for (const who of [aaron, left]) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, who.id]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, left.id]);
    const other = await member("Other");
    await seeded([
      [await member(), "dm"],
      [other, "player"],
    ]);
    assert.deepEqual(await members(dm, campaign), [
      { id: aaron.id, displayName: "Aaron", role: "player" },
      { id: bree.id, displayName: "Bree", role: "player" },
      { id: corin.id, displayName: "Corin", role: "player" },
    ]);
  });

  test("a list for anyone who is not a Player now answers 409 not_a_player: a DM, a Viewer, a Player who left, another campaign's and a made-up account", async () => {
    const { dm, dm2, viewer, campaign } = await table();
    const left = await member();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, left.id]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, left.id]);
    const other = await member();
    await seeded([
      [await member(), "dm"],
      [other, "player"],
    ]);
    for (const id of [dm.id, dm2.id, viewer.id, left.id, other.id, randomUUID()]) {
      const res = await knows(dm, campaign, { member: id });
      assert.equal(res.statusCode, 409, res.body);
      assert.deepEqual(res.json(), { error: "not_a_player" });
    }
  });

  for (const [what, demote, refusal] of [
    ["made a Player", "update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [403, { error: "dm_only" }]],
    ["removed", "delete from campaign_members where campaign_id = $1 and account_id = $2", [404, { error: "not_found" }]],
  ] as const) {
    test(`a DM ${what} just before the list is read gets the refusal and no entry, not even of what a Player reads (MFL-SOL-14)`, async () => {
      const { dm, dm2, bree, campaign } = await table();
      const id = await page(campaign, { audience: "party" });
      await insertTrueValue(owner, { campaign, page: id, part: "status", value: "dead" });
      for (const item of [undefined, { kind: "field", key: "status" }]) await shared(dm, campaign, id, { audience: "party", ...(item && { item }) });
      const read = () => knows(dm2, campaign, { member: "party" });
      assert.equal((await read()).json<KnowsEntriesAnswer>().entries.length, 2);
      // The list's statement waits for history, which the role check before it never reads.
      const holder = await owner.connect();
      try {
        await holder.query("begin");
        await holder.query("lock table reveals in access exclusive mode");
        const pending = read();
        let waits = false;
        for (let i = 0; i < 500 && !waits; i++) {
          waits = ((await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount ?? 0) > 0;
          if (!waits) await delay(10);
        }
        assert.ok(waits, "the list waited for history");
        await holder.query(demote, [campaign, dm2.id]);
        await holder.query("commit");
        const res = await pending;
        assert.deepEqual([res.statusCode, res.json()], refusal);
      } finally {
        await holder.query("rollback").catch(() => undefined);
        holder.release();
      }
      assert.equal((await knows(dm, campaign, { member: bree.id })).statusCode, 200);
    });
  }

  test("a Player's list and the party's: what each reads now by the change that gave it, then what they no longer read by the change that took it or the share before the trash, newest first", async () => {
    const { dm, dm2, bree, corin, campaign } = await table();
    const [a, b, c, d, e, f] = [await page(campaign), await page(campaign), await page(campaign), await page(campaign), await page(campaign), await page(campaign)];
    await shared(dm, campaign, a, party);
    await shared(dm2, campaign, b, chosen(bree));
    await shared(dm, campaign, c, chosen(corin));
    await shared(dm, campaign, d, chosen(bree));
    await shared(dm, campaign, e, party);
    await shared(dm, campaign, d, only);
    // Corin added to a page Bree reads leaves Bree's dating change as it was.
    await shared(dm, campaign, b, chosen(bree, corin));
    const trashed = await call("DELETE", `/api/campaigns/${campaign}/pages/${e}`, dm);
    assert.equal(trashed.statusCode, 204, trashed.body);
    void f;
    const at = { a: (await call("GET", `/api/campaigns/${campaign}/pages/${a}/history`, dm)).json<{ changes: HistoryChange[] }>().changes.at(-1)!.at, d: await newest(dm, campaign, d), e: await newest(dm, campaign, e) };
    const bAt = (await call("GET", `/api/campaigns/${campaign}/pages/${b}/history`, dm)).json<{ changes: HistoryChange[] }>().changes.at(-1)!.at;
    const cAt = await newest(dm, campaign, c);

    const breeList = await list(dm, campaign, bree.id);
    assert.deepEqual(breeList.map(said), [
      [b, true, "shared chosen", false],
      [d, false, "hidden chosen", false],
      [e, false, "shared party", true],
    ]);
    assert.deepEqual(
      breeList.map((x) => x.change?.at),
      [bAt, at.d, at.e],
    );
    assert.deepEqual(breeList[0]!.audience, {
      kind: "chosen",
      readers: [
        { id: bree.id, displayName: "Bree" },
        { id: corin.id, displayName: "Corin" },
      ].sort((x, y) => (x.displayName < y.displayName ? -1 : 1)),
    });
    assert.deepEqual(breeList[1]!.audience, { kind: "dms", readers: [] });
    assert.ok(breeList.every((x) => x.title.startsWith("Canary page ") && x.type === "person"));

    // Corin reads b since its last change, which gave it to Corin and not to Bree.
    assert.deepEqual((await list(dm, campaign, corin.id)).map(said), [
      [b, true, "shared chosen", false],
      [c, true, "shared chosen", false],
      [e, false, "shared party", true],
    ]);
    assert.equal((await list(dm, campaign, corin.id))[1]!.change?.at, cAt);
    // What the party reads now stands in its own list alone.
    assert.deepEqual((await list(dm, campaign, "party")).map(said), [
      [a, true, "shared party", false],
      [e, false, "shared party", true],
    ]);
  });

  test("a page hidden from the party counts for a Player who joined after it was, what the party reads now is in no Player's list, and a Player who left and came back may remember what was shared with them", async () => {
    const { dm, bree, campaign } = await table();
    const [shown, hidden, mine] = [await page(campaign), await page(campaign), await page(campaign)];
    await shared(dm, campaign, shown, party);
    await shared(dm, campaign, hidden, party);
    await shared(dm, campaign, hidden, only);
    await shared(dm, campaign, mine, chosen(bree));
    const dana = await member("Dana");
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, dana.id]);
    assert.deepEqual((await list(dm, campaign, dana.id)).map(said), [[hidden, false, "hidden party", false]]);
    assert.deepEqual((await list(dm, campaign, "party")).map(said), [
      [shown, true, "shared party", false],
      [hidden, false, "hidden party", false],
    ]);
    // Bree leaves, which takes her out of every list with no history row, and comes back as a Player.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, bree.id]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, bree.id]);
    assert.deepEqual((await owner.query<{ audience: string }>("select audience from pages where id = $1", [mine])).rows[0]!.audience, "dms");
    const back = await list(dm, campaign, bree.id);
    assert.deepEqual(back.map(said), [
      [mine, false, "shared chosen", false],
      [hidden, false, "hidden party", false],
    ]);
  });

  test("a page shared again after a hide and then lost by the trash or by leaving is dated by that share, not the older hide", async () => {
    const { dm, bree, campaign } = await table();
    const [trashed, left] = [await page(campaign), await page(campaign)];
    await shared(dm, campaign, trashed, party);
    await shared(dm, campaign, trashed, only);
    await shared(dm, campaign, trashed, party);
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/pages/${trashed}`, dm)).statusCode, 204);
    await shared(dm, campaign, left, chosen(bree));
    await shared(dm, campaign, left, only);
    await shared(dm, campaign, left, chosen(bree));
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, bree.id]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, bree.id]);
    const breeList = await list(dm, campaign, bree.id);
    assert.deepEqual(breeList.map(said), [
      [left, false, "shared chosen", false],
      [trashed, false, "shared party", true],
    ]);
    assert.deepEqual(
      breeList.map((x) => x.change?.at),
      [await newest(dm, campaign, left), await newest(dm, campaign, trashed)],
    );
  });

  test("a page still shared whose sharing change the page's 500 trimmed, the allowance took, or no history ever kept is listed with no change", async () => {
    const { dm, bree, corin, campaign } = await table();
    // Shared with Bree, then 500 changes between Bree alone and Bree with Corin, which keep her reading it and push the share out.
    const trimmed = await page(campaign);
    await shared(dm, campaign, trimmed, chosen(bree));
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, to_readers, seq, at)
       select $1, $2, gen_random_uuid(), 'chosen', case when g % 2 = 0 then $4::uuid[] else $3::uuid[] end, 'chosen', case when g % 2 = 0 then $3::uuid[] else $4::uuid[] end, g + 1, clock_timestamp()
         from generate_series(1, 500) g`,
      [campaign, trimmed, [bree.id], [bree.id, corin.id].sort()],
    );
    assert.equal((await owner.query("select 1 from reveals where page_id = $1 and seq = 1", [trimmed])).rowCount, 0, "the share went");
    // Made the party's as the owner, as no route makes a page, with no history at all.
    const never = await page(campaign, { audience: "party" });
    assert.deepEqual((await list(dm, campaign, bree.id)).map(said), [[trimmed, true, null, false]]);
    // The party reads its page, and Corin, whom the newest change took off the trimmed page, may remember it.
    assert.deepEqual((await list(dm, campaign, "party")).map(said), [[never, true, null, false]]);
    assert.deepEqual((await list(dm, campaign, corin.id)).map(said), [[trimmed, false, "hidden chosen", false]]);

    // In a campaign of its own, shared with the party, then the allowance took that change as the campaign's oldest:
    // 2,064 newer changes of 16,256 bytes on other pages leave 1,792 bytes of the 32 MiB, and a change naming 120
    // Players needs 2,176.
    const other = await table();
    const taken = await page(other.campaign);
    await shared(other.dm, other.campaign, taken, party);
    const gone = (await owner.query<{ id: string }>("select id from reveals where page_id = $1", [taken])).rows[0]!.id;
    const fillers: string[] = [];
    for (let i = 0; i < 5; i++) fillers.push(await page(other.campaign));
    await owner.query(
      `with list as (select array(select gen_random_uuid() from generate_series(1, 500)) as ids)
       insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, to_readers, seq, at)
       select $1, ($2::uuid[])[1 + (g - 1) % 5], gen_random_uuid(), 'chosen', l.ids, 'chosen', l.ids, 1 + (g - 1) / 5, clock_timestamp() + make_interval(secs => g)
         from generate_series(1, 2064) g cross join list l`,
      [other.campaign, fillers],
    );
    assert.equal((await owner.query("select 1 from reveals where id = $1", [gone])).rowCount, 1, "the share is kept within the allowance");
    const many = await insertPlayers(owner, other.campaign, 120);
    await shared(other.dm, other.campaign, await page(other.campaign), { audience: "chosen", readers: many });
    assert.equal((await owner.query("select 1 from reveals where id = $1", [gone])).rowCount, 0, "the allowance took the share");
    assert.deepEqual((await list(other.dm, other.campaign, "party")).map(said), [[taken, true, null, false]]);
  });

  test("an entry of a real name or a value says which value it is of, as its page does, and a page's or a secret's says none", async () => {
    const { dm, bree, campaign } = await table();
    const id = await page(campaign, { audience: "party" });
    await insertTrueValue(owner, { campaign, page: id, part: "title", value: "Vessa Kane" });
    await insertTrueValue(owner, { campaign, page: id, part: "status", value: "dead" });
    const secret = await insertSecret(owner, { campaign, page: id, at: 0 });
    for (const item of [{ kind: "title" }, { kind: "field", key: "status" }, { kind: "secret", id: secret }]) await shared(dm, campaign, id, { audience: "chosen", readers: [bree.id], item });
    const res = await call("GET", `/api/campaigns/${campaign}/pages/${id}`, dm);
    const at = new Map(res.json<{ page: Page }>().page.values?.parts.map((p) => [p.part, p.valueAt]));
    assert.equal(at.size, 2);
    const entries = await list(dm, campaign, bree.id);
    assert.deepEqual(
      entries.map((e) => [e.item, e.valueAt]).sort(),
      [["field", at.get("status")], ["secret", undefined], ["title", at.get("title")]],
    );
    assert.deepEqual((await list(dm, campaign, "party")).map((e) => [e.item, e.valueAt]), [["page", undefined]]);
  });

  test("an entry of a value says the value its time is of, a page it names by the name a DM reads, and one in the trash by its stored text (D-261225-14)", async () => {
    const { dm, bree, campaign } = await table();
    const id = await page(campaign, { audience: "party" });
    const [docks, tide, reeds] = [await page(campaign, { type: "place", title: "The Docks" }), await page(campaign, { type: "faction", title: "The Tide" }), await page(campaign, { type: "faction", title: "The Reeds" })];
    const write = async (of: string, body: unknown) => {
      const res = await call("POST", `/api/campaigns/${campaign}/pages/${of}/properties`, dm, body);
      assert.equal(res.statusCode, 200, res.body);
    };
    await write(id, { trueValues: { status: "dead", location: [{ pageId: docks }], factions: [{ pageId: tide }, { pageId: reeds }], other_names: ["Old Marrow", "The Quiet One"] }, trueNamesBase: [] });
    // Only the DMs read the place's real name, and one faction is in the trash.
    await write(docks, { alias: "Pier Nine" });
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/pages/${reeds}`, dm)).statusCode, 204);
    for (const key of ["status", "location", "factions", "other_names"]) await shared(dm, campaign, id, { audience: "chosen", readers: [bree.id], item: { kind: "field", key } });
    const said = async () => Object.fromEntries((await list(dm, campaign, bree.id)).map((e) => [e.key, e.value]));
    assert.deepEqual(await said(), { status: "dead", location: ["The Docks"], factions: ["The Tide", "The Reeds"], other_names: ["Old Marrow", "The Quiet One"] });
    await write(id, { trueValues: { status: "missing" }, saw: { status: { kind: "chosen", readers: [bree.id] } } });
    assert.equal((await said())["status"], "missing");
  });

  test("Share again goes through the audience route: a hidden page shared again with Bree moves to what she reads now, with Corin kept, and a Player who left is refused", async () => {
    const { dm, bree, corin, campaign } = await table();
    const page1 = await page(campaign);
    await shared(dm, campaign, page1, chosen(bree, corin));
    await shared(dm, campaign, page1, chosen(corin));
    const [entry] = (await list(dm, campaign, bree.id)).filter((x) => !x.reads);
    assert.ok(entry);
    assert.deepEqual(said(entry), [page1, false, "hidden chosen", false]);
    // The screen widens the audience it was given by Bree.
    const readers = [...(entry.audience.readers ?? []).map((r) => r.id), bree.id];
    await shared(dm, campaign, entry.pageId, { audience: "chosen", readers });
    const again = await list(dm, campaign, bree.id);
    assert.deepEqual(again.map(said), [[page1, true, "shared chosen", false]]);
    assert.equal(again[0]!.change?.at, await newest(dm, campaign, page1));
    assert.deepEqual(
      (await owner.query<{ readers: string[] }>("select readers from pages where id = $1", [page1])).rows[0]!.readers,
      [bree.id, corin.id].sort(),
    );
    // Undo sends the audience before, a change of its own, and the page goes back to what Bree no longer reads.
    await shared(dm, campaign, page1, chosen(corin));
    assert.deepEqual((await list(dm, campaign, bree.id)).map(said), [[page1, false, "hidden chosen", false]]);
    // Bree leaves before the DM shares again.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, bree.id]);
    const refused = await call("POST", `/api/campaigns/${campaign}/pages/${page1}/audience`, dm, { audience: "chosen", readers });
    assert.equal(refused.statusCode, 409);
    assert.deepEqual(refused.json(), { error: "readers_changed", ids: [bree.id] });
    assert.equal((await knows(dm, campaign, { member: bree.id })).statusCode, 409);
  });

  test("100 entries a request, newest first, paged by the last entry's page ID and with the whole list's counts, with a cursor that no longer places answered 400", async () => {
    const { dm, bree, campaign } = await table();
    const made: string[] = [];
    for (let i = 0; i < 230; i++) made.push(await insertPage(owner, { campaign, audience: i < 205 ? "chosen" : "dms", readers: i < 205 ? [bree.id] : [] }));
    // Each page's share, as the owner, a second apart, oldest first, then the last 25 shared and hidden again.
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, from_audience, to_audience, to_readers, seq, at)
       select $1, p.id, gen_random_uuid(), 'dms', 'chosen', array[$3::uuid], 1, timestamptz '2026-01-01' + make_interval(secs => p.n)
         from unnest($2::uuid[]) with ordinality as p (id, n)`,
      [campaign, made, bree.id],
    );
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, from_audience, from_readers, to_audience, seq, at)
       select $1, p.id, gen_random_uuid(), 'chosen', array[$3::uuid], 'dms', 2, timestamptz '2026-02-01' + make_interval(secs => p.n)
         from unnest($2::uuid[]) with ordinality as p (id, n)`,
      [campaign, made.slice(205), bree.id],
    );
    const first = (await knows(dm, campaign, { member: bree.id })).json<KnowsEntriesAnswer>();
    assert.equal(first.entries.length, 100);
    assert.equal(first.after, first.entries.at(-1)!.pageId);
    assert.deepEqual(first.counts, { reads: 205, hidden: 25 });
    const all = await list(dm, campaign, bree.id);
    assert.deepEqual(
      all.map((x) => x.pageId),
      [...made.slice(0, 205).reverse(), ...made.slice(205).reverse()],
      "what she reads by its share, newest first, then what was hidden by its hide, newest first",
    );
    assert.equal(new Set(all.map((x) => x.pageId)).size, 230);
    const last = (await knows(dm, campaign, { member: bree.id, after: all[199]!.pageId })).json<KnowsEntriesAnswer>();
    assert.deepEqual(
      last.entries.map((x) => x.pageId),
      all.slice(200).map((x) => x.pageId),
    );
    assert.equal(last.after, null);
    assert.deepEqual(last.counts, { reads: 205, hidden: 25 });
    // Nothing follows a cursor that is the last entry left, as when those after it went for good since (MFL-SOL-01).
    const none = await knows(dm, campaign, { member: bree.id, after: all.at(-1)!.pageId });
    assert.equal(none.statusCode, 200, none.body);
    assert.deepEqual(none.json(), { entries: [], after: null, counts: { reads: 205, hidden: 25 } });
    // A page deleted for good, a page of no list and a made-up ID no longer place.
    await owner.query("delete from pages where id = $1", [made[50]]);
    const outside = await insertPage(owner, { campaign });
    for (const cursor of [made[50]!, outside, randomUUID()]) {
      const res = await knows(dm, campaign, { member: bree.id, after: cursor });
      assert.equal(res.statusCode, 400, cursor);
      assert.deepEqual(res.json(), { error: "invalid_body", field: "after" });
    }
    // Ties in time go by page ID.
    await owner.query("update reveals set at = timestamptz '2026-03-01' where campaign_id = $1", [campaign]);
    const tied = await list(dm, campaign, bree.id);
    assert.deepEqual(
      tied.map((x) => x.pageId),
      [...made.slice(0, 50), ...made.slice(51, 205)].sort().concat([...made.slice(205)].sort()),
    );
  });

  test("a later page's plan finds the cursor's place once, with no SubPlan reading the list again for each row (hoard-m4-build4's OPUS-1)", async () => {
    const { dm, bree, campaign } = await table();
    const made: string[] = [];
    for (let i = 0; i < 30; i++) made.push(await insertPage(owner, { campaign, audience: i % 2 ? "party" : "chosen", readers: i % 2 ? [] : [bree.id] }));
    await owner.query(
      `insert into reveals (campaign_id, page_id, id, from_audience, to_audience, to_readers, seq, at)
       select $1, p.id, gen_random_uuid(), 'dms', case when p.n % 2 = 0 then 'party' else 'chosen' end, case when p.n % 2 = 0 then '{}'::uuid[] else array[$3::uuid] end, 1, timestamptz '2026-01-01' + make_interval(secs => p.n)
         from unnest($2::uuid[]) with ordinality as p (id, n)`,
      [campaign, made, bree.id],
    );
    const cursor = (await list(dm, campaign, bree.id))[10]!.pageId;
    type Node = { "Node Type"?: string; "CTE Name"?: string; "Parent Relationship"?: string; "Subplan Name"?: string; Plans?: Node[] };
    /** Every CTE a node's subtree scans. */
    const scans = (node: Node): string[] => [...(node["Node Type"] === "CTE Scan" && node["CTE Name"] ? [node["CTE Name"]] : []), ...(node.Plans ?? []).flatMap(scans)];
    /** The CTEs each SubPlan scans, a correlated subquery run again for each row it filters. */
    const subplans = (node: Node): string[][] => [...(node["Parent Relationship"] === "SubPlan" ? [scans(node)] : []), ...(node.Plans ?? []).flatMap(subplans)];
    for (const member of [bree.id, null]) {
      const plan = await withScope(pool, { account: dm.id, campaign }, async (tx) => (await tx.query<{ "QUERY PLAN": Array<{ Plan: Node }> }>(`explain (format json) ${WHO_KNOWS_SQL}`, [campaign, member, cursor, 102])).rows[0]!["QUERY PLAN"][0]!.Plan);
      assert.ok(scans(plan).includes("placed"), "the plan reads the list");
      assert.deepEqual(
        subplans(plan).filter((s) => s.includes("placed")),
        [],
        "no SubPlan reads the list again for each row",
      );
    }
    // The page after the cursor is the list's own, from the cursor's next entry on.
    const all = await list(dm, campaign, bree.id);
    const next = (await knows(dm, campaign, { member: bree.id, after: cursor })).json<KnowsEntriesAnswer>();
    assert.deepEqual(
      next.entries.map((x) => x.pageId),
      all.slice(11).map((x) => x.pageId),
    );
  });

  test("only-me pages never count, a DM's own and a Player's, and an archived campaign's DM still reads the list", async () => {
    const { dm, bree, campaign } = await table();
    await insertPage(owner, { campaign, owner: bree.id });
    await insertPage(owner, { campaign, owner: dm.id });
    const shown = await page(campaign, { audience: "chosen", readers: [bree.id] });
    assert.deepEqual((await list(dm, campaign, bree.id)).map((x) => x.pageId), [shown]);
    await owner.query("update campaigns set archived_at = now() where id = $1", [campaign]);
    assert.deepEqual((await list(dm, campaign, bree.id)).map((x) => x.pageId), [shown]);
    assert.equal((await members(dm, campaign)).length, 2);
  });

  test("the route writes nothing, logs no line of its own, and no line holds a title, a display name or a cookie", async () => {
    const { dm, bree, campaign } = await table();
    const p = await page(campaign);
    await shared(dm, campaign, p, chosen(bree));
    const from = log.lines.length;
    const bytes = await owner.query("select * from history_bytes where campaign_id = $1", [campaign]);
    await list(dm, campaign, bree.id);
    await members(dm, campaign);
    await knows(bree, campaign, { member: bree.id });
    const lines = log.lines.slice(from).join("");
    assert.ok(!/who knows|"msg":"(?!incoming request|request completed)/.test(lines), lines);
    assert.deepEqual((await owner.query("select * from history_bytes where campaign_id = $1", [campaign])).rows, bytes.rows);
    const all = log.lines.join("");
    for (const canary of canaries) assert.ok(!all.includes(canary), `a log line holds ${canary}`);
  });
});
