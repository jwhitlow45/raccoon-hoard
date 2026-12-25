import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, mock, test } from "node:test";
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from "fastify";
import pg from "pg";
import type { MembersAnswer } from "#shared/campaigns.ts";
import { buildApp, CLEANUP_TIMES } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedInvite } from "../campaigns/fixtures.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, insertPage, ownerPool, pageSession, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { purgePages } from "../pages/purge.ts";
import { LogCapture } from "../testing.ts";

/**
 * Departures and held seats through their routes (docs/design/m3-pages.md,
 * sections 4, 5.11 and 5.12, Appendices I and J, D-261202-25, 29 and 30):
 * Members' held seats, their **Delete now**, Leave's box, a removal's
 * departure, the joins that count held seats, the account's own count of
 * only-me pages, and the cleanup's run after boot. Section 12's Caps and
 * departures row through the routes, with Every route every role,
 * Personal data, Logs and CSRF for them. Every request runs as the app's
 * own role, and what a test starts from is made as the owner.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** An instance whose statements are recorded, for the same-statements check of Members' Delete now. */
let recorded: FastifyInstance;
let statements: string[];
const log = new LogCapture();
const canaries: string[] = [];
const addresses: string[] = [];
const answers: string[] = [];

function config(env: Record<string, string> = {}) {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE, ...env });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: config(), pool, log, dist: null });
  statements = [];
  recorded = await buildApp({ config: config(), pool: recordingPool(pool, statements), log, dist: null });
});

after(async () => {
  await app?.close();
  await recorded?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Who = { id: string; cookie: string; name: string };
type Role = "dm" | "player" | "viewer";

async function member(): Promise<Who> {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  const name = `Canary ${randomUUID().slice(0, 8)}`;
  const id = await insertAccount(pool, { email, displayName: name });
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  canaries.push(email, name, row.token);
  addresses.push(email);
  return { id, cookie: row.token, name };
}

async function seeded(members: Array<[Who, Role]>, opts: { archived?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  const name = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(name);
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, $2, $3, case when $4 then now() end)", [id, name, members[0]?.[0].id ?? null, opts.archived ?? false]);
  for (const [who, role] of members) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [id, who.id, role]);
  return id;
}

async function call(method: InjectOptions["method"], url: string, who: Who | null, body?: unknown, on: FastifyInstance = app, headers: Record<string, string> = {}): Promise<LightMyRequestResponse> {
  const all = { "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(who ? { cookie: `hoard=${who.cookie}` } : {}), ...(await pageSession(owner, who?.cookie)), ...headers };
  const res = await on.inject({ method, url, remoteAddress: freshIp(), headers: all, ...(body === undefined ? {} : { payload: JSON.stringify(body) }) });
  answers.push(res.body);
  return res;
}

const membersOf = async (who: Who, c: string) => {
  const res = await call("GET", `/api/campaigns/${c}/members`, who);
  assert.equal(res.statusCode, 200, res.body);
  return res.json<MembersAnswer>();
};
const freeSeat = (who: Who | null, c: string, departure: string, on: FastifyInstance = app) => call("DELETE", `/api/campaigns/${c}/held-seats/${departure}`, who, undefined, on);
const leave = (who: Who, c: string, body: Record<string, unknown> = {}) => call("POST", `/api/campaigns/${c}/leave`, who, body);
const remove = (who: Who, c: string, target: Who) => call("DELETE", `/api/campaigns/${c}/members/${target.id}`, who, {});

async function departureOf(c: string, account: string): Promise<{ id: string; freed: boolean } | undefined> {
  return (await owner.query<{ id: string; freed: boolean }>("select id, freed_at is not null as freed from page_owner_departures where campaign_id = $1 and account_id = $2", [c, account])).rows[0];
}

function linesSince(from: number): Array<Record<string, unknown>> {
  return log.lines
    .slice(from)
    .join("")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe("held seats", () => {
  test("Members shows a DM each held seat with the day it frees, and anyone else none, whatever pages the departed own", async () => {
    const [dm, player, viewer, gone] = [await member(), await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
      [gone, "player"],
    ]);
    assert.equal((await remove(dm, c, gone)).statusCode, 204);
    const seat = await departureOf(c, gone.id);
    assert.ok(seat);
    const answer = await membersOf(dm, c);
    assert.deepEqual(answer.heldSeats.map((s) => [s.id, s.displayName]), [[seat.id, gone.name]]);
    assert.ok(Math.abs(new Date(answer.heldSeats[0]!.until).getTime() - Date.now() - 30 * 86_400_000) < 60_000);
    assert.deepEqual((await membersOf(player, c)).heldSeats, []);
    assert.deepEqual((await membersOf(viewer, c)).heldSeats, []);
    await insertPage(owner, { campaign: c, owner: gone.id });
    assert.deepEqual((await membersOf(dm, c)).heldSeats, answer.heldSeats, "the same list with pages");
  });

  test("Members' Delete now answers a DM 204 in an open and an archived campaign, freeing the seat with one line, and the next purge deletes the account's pages", async () => {
    for (const archived of [false, true]) {
      const [dm, gone] = [await member(), await member()];
      const c = await seeded([
        [dm, "dm"],
        [gone, "player"],
      ]);
      const page = await insertPage(owner, { campaign: c, owner: gone.id });
      await remove(dm, c, gone);
      if (archived) await owner.query("update campaigns set archived_at = now() where id = $1", [c]);
      const seat = (await departureOf(c, gone.id))!;
      const from = log.lines.length;
      const res = await freeSeat(dm, c, seat.id);
      assert.equal(res.statusCode, 204, res.body);
      assert.equal((await departureOf(c, gone.id))?.freed, true);
      assert.deepEqual(
        linesSince(from).filter((l) => l.msg === "seat freed").map(({ msg, campaignId, accountId, freedAccountId, departureId }) => ({ msg, campaignId, accountId, freedAccountId, departureId })),
        [{ msg: "seat freed", campaignId: c, accountId: dm.id, freedAccountId: gone.id, departureId: seat.id }],
      );
      assert.deepEqual((await membersOf(dm, c)).heldSeats, []);
      assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1, "the pages wait for the purge");
      await purgePages(pool, { info: () => undefined, warn: () => undefined });
      assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 0, archived ? "archived" : "open");
    }
  });

  test("Members' Delete now is refused to a Player and a Viewer, and answers a DM 204 touching nothing for a stale, freed, made-up or malformed ID (SEC-15)", async () => {
    const [dm, player, viewer, gone] = [await member(), await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
      [gone, "player"],
    ]);
    await remove(dm, c, gone);
    const seat = (await departureOf(c, gone.id))!;
    for (const who of [player, viewer]) {
      const res = await freeSeat(who, c, seat.id);
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "dm_only" });
    }
    const outsider = await member();
    assert.deepEqual((await freeSeat(outsider, c, seat.id)).json(), { error: "not_found" });
    const elsewhere = await seeded([[outsider, "dm"]]);
    assert.equal((await freeSeat(outsider, elsewhere, seat.id)).statusCode, 204, "another campaign's DM, by their own campaign's path");
    assert.equal((await freeSeat(null, c, seat.id)).statusCode, 401);
    assert.equal((await departureOf(c, gone.id))?.freed, false);
    for (const id of [randomUUID(), "not-a-uuid"]) assert.equal((await freeSeat(dm, c, id)).statusCode, 204, id);
    // A rejoin, then a new departure: the old ID frees nothing.
    await owner.query("delete from page_owner_departures where account_id = $1", [gone.id]);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [c, gone.id]);
    await remove(dm, c, gone);
    const fresh = (await departureOf(c, gone.id))!;
    assert.notEqual(fresh.id, seat.id);
    assert.equal((await freeSeat(dm, c, seat.id)).statusCode, 204);
    assert.equal((await departureOf(c, gone.id))?.freed, false);
    assert.equal((await freeSeat(dm, c, fresh.id)).statusCode, 204);
    assert.equal((await freeSeat(dm, c, fresh.id)).statusCode, 204, "twice the same");
  });

  test("Members' Delete now runs the same statements whatever pages the account owned (OPUS-31)", async () => {
    const runs: string[][] = [];
    for (const pages of [0, 3]) {
      const [dm, gone] = [await member(), await member()];
      const c = await seeded([
        [dm, "dm"],
        [gone, "player"],
      ]);
      for (let i = 0; i < pages; i++) await insertPage(owner, { campaign: c, owner: gone.id, trashedAt: i === 0 ? new Date() : null });
      await remove(dm, c, gone);
      const seat = (await departureOf(c, gone.id))!;
      statements.length = 0;
      assert.equal((await freeSeat(dm, c, seat.id, recorded)).statusCode, 204);
      runs.push([...statements]);
    }
    assert.ok(runs[0]!.length > 0);
    assert.deepEqual(runs[1], runs[0]);
  });
});

describe("leaving and removal", () => {
  test("a removal and a leave hold the seat 30 days, the leave's box frees it as a Player and as a Viewer in an archived campaign, each with its lines", async () => {
    const [dm, player, viewer] = [await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "player"],
      [viewer, "viewer"],
    ]);
    const page = await insertPage(owner, { campaign: c, owner: player.id });
    const trashed = await insertPage(owner, { campaign: c, owner: player.id, trashedAt: new Date() });
    const counts = await call("GET", `/api/campaigns/${c}`, player);
    assert.equal(counts.json<{ onlyMePages: number }>().onlyMePages, 2, "the trash included");
    assert.equal((await call("GET", `/api/campaigns/${c}`, dm)).json<{ onlyMePages: number }>().onlyMePages, 0);
    const from = log.lines.length;
    assert.equal((await leave(player, c, { deletePrivatePages: true })).statusCode, 204);
    assert.equal((await departureOf(c, player.id))?.freed, true);
    const lines = linesSince(from).filter((l) => l.msg === "member left" || l.msg === "seat freed");
    assert.deepEqual(
      lines.map(({ msg, campaignId, accountId, seatFreed, freedAccountId }) => ({ msg, campaignId, accountId, seatFreed, freedAccountId })),
      [
        { msg: "member left", campaignId: c, accountId: player.id, seatFreed: true, freedAccountId: undefined },
        { msg: "seat freed", campaignId: c, accountId: player.id, seatFreed: undefined, freedAccountId: player.id },
      ],
    );
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [[page, trashed]])).rowCount, 0);

    await owner.query("update campaigns set archived_at = now() where id = $1", [c]);
    const viewerPage = await insertPage(owner, { campaign: c, owner: viewer.id });
    assert.equal((await leave(viewer, c, { deletePrivatePages: true })).statusCode, 204);
    assert.equal((await departureOf(c, viewer.id))?.freed, true, "a Viewer in an archived campaign");
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.equal((await owner.query("select 1 from pages where id = $1", [viewerPage])).rowCount, 0);
  });

  test("without the box a leave and a removal hold the seat and keep the pages, and a body that is not a boolean is refused", async () => {
    const [dm, player, other] = [await member(), await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [player, "player"],
      [other, "player"],
    ]);
    const page = await insertPage(owner, { campaign: c, owner: player.id });
    assert.deepEqual((await leave(player, c, { deletePrivatePages: "yes" })).json(), { error: "invalid_body", field: "deletePrivatePages" });
    assert.equal((await leave(player, c)).statusCode, 204);
    assert.equal((await departureOf(c, player.id))?.freed, false);
    assert.equal((await remove(dm, c, other)).statusCode, 204);
    assert.equal((await departureOf(c, other.id))?.freed, false);
    await purgePages(pool, { info: () => undefined, warn: () => undefined });
    assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1);
  });
});

describe("joins", () => {
  test("a join past MEMBERS_PER_CAMPAIGN counting held seats answers 409 campaign_full, and a freed seat opens a place", async () => {
    const capped = await buildApp({ config: config({ MEMBERS_PER_CAMPAIGN: "2" }), pool, log, dist: null });
    try {
      const [dm, player, joiner] = [await member(), await member(), await member()];
      const c = await seeded([
        [dm, "dm"],
        [player, "player"],
      ]);
      // A removal ends the shared invites by default, so the invite comes after it.
      await remove(dm, c, player);
      const invite = await seedInvite(owner, c, dm.id);
      canaries.push(invite.token);
      const join = () => call("POST", "/api/campaign-invites/join", joiner, { invite: invite.token, campaignId: c }, capped);
      const refused = await join();
      assert.equal(refused.statusCode, 409, refused.body);
      assert.deepEqual(refused.json(), { error: "campaign_full", max: 2 });
      await freeSeat(dm, c, (await departureOf(c, player.id))!.id);
      const joined = await join();
      assert.equal(joined.statusCode, 200, joined.body);
    } finally {
      await capped.close();
    }
  });
});

describe("the cleanup", () => {
  test("runs once soon after boot, before its first hourly run, purging what is due, and not again until then", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const expired = () => insertPage(owner, { campaign: c, trashedAt: new Date(Date.now() - 31 * 86_400_000) });
    const kept = async (page: string) => (await owner.query("select 1 from pages where id = $1", [page])).rowCount === 1;
    const page = await expired();
    const from = log.lines.length;
    const booted = await buildApp({ config: config(), pool, log, dist: null, cleanupTimes: { afterBootMs: 50, everyMs: 3_600_000 } });
    try {
      for (let i = 0; i < 100 && (await kept(page)); i++) await new Promise((r) => setTimeout(r, 50));
      assert.equal(await kept(page), false);
      assert.deepEqual(
        linesSince(from).filter((l) => l.msg === "pages purged").map(({ campaignId, count }) => ({ campaignId, count })),
        [{ campaignId: c, count: 1 }],
      );
      // A page due after the boot run waits for the hourly one, however many boot delays pass (M3F-OPUS-12).
      const later = await expired();
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(await kept(later), true, "the boot run happens once");
    } finally {
      await booted.close();
    }
  });

  test("never runs in an app built with no times, as the tests' apps are, while the server passes its own (M3F-OPUS-2)", async () => {
    const dm = await member();
    const c = await seeded([[dm, "dm"]]);
    const page = await insertPage(owner, { campaign: c, trashedAt: new Date(Date.now() - 31 * 86_400_000) });
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let untimed: FastifyInstance | undefined;
    try {
      untimed = await buildApp({ config: config(), pool, log: new LogCapture(), dist: null });
      mock.timers.tick(CLEANUP_TIMES.afterBootMs);
      mock.timers.tick(CLEANUP_TIMES.everyMs);
    } finally {
      mock.timers.reset();
    }
    try {
      await new Promise((r) => setTimeout(r, 500));
      assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1, "nothing purged");
    } finally {
      await untimed.close();
    }
    const main = await readFile(new URL("../main.ts", import.meta.url), "utf8");
    assert.match(main, /buildApp\(\{ config, pool, cleanupTimes: CLEANUP_TIMES, orphanTimes: ORPHAN_TIMES \}\)/, "the server passes its cleanup times and the orphan sweep's");
  });
});

describe("CSRF, personal data and logs", () => {
  test("Members' Delete now refuses a cross-site request, changing nothing", async () => {
    const [dm, gone] = [await member(), await member()];
    const c = await seeded([
      [dm, "dm"],
      [gone, "player"],
    ]);
    await remove(dm, c, gone);
    const seat = (await departureOf(c, gone.id))!;
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { origin: "https://evil.example" }]) {
      const res = await app.inject({ method: "DELETE", url: `/api/campaigns/${c}/held-seats/${seat.id}`, remoteAddress: freshIp(), headers: { cookie: `hoard=${dm.cookie}`, ...headers } });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "cross_origin" });
    }
    assert.equal((await departureOf(c, gone.id))?.freed, false);
  });

  test("no answer holds an email address, and no log line a name, address or cookie", () => {
    assert.ok(answers.length > 20);
    for (const answer of answers) for (const address of addresses) assert.equal(answer.includes(address), false, address);
    const text = log.text;
    assert.ok(text.includes("seat freed"));
    for (const word of canaries) assert.equal(text.includes(word), false, word);
  });
});
