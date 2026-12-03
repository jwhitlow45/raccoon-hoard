import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { withTx } from "../auth/tx.ts";
import { lockCampaign, withScope, type Scope } from "../campaigns/scope.ts";
import { insertAccount, insertPage, latch, ownerPool, prepareTestDatabase, refusalOf, scratchDatabase, testPool } from "../itesting.ts";

/**
 * Departures, held seats and the joins that count them, as SQL under the
 * app's own role (docs/design/m3-pages.md, sections 5.11 and 6, Appendix
 * D, D-261202-25, D-261202-29 and D-261202-30): section 12's Page access
 * row's departure clauses, its Catalog and no scope row for the joining
 * and seat functions, and the Caps and departures row's clauses at the
 * level of the functions. Campaigns, members, pages and invites are made
 * as the owner, and so are the departures a test needs older than now,
 * since the app's role cannot write the table.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let owner: pg.Pool;
let app: pg.Pool;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  owner = ownerPool(db.url);
  app = testPool({ connectionString: db.url, max: 6 });
});

after(async () => {
  await app?.end();
  await owner?.end();
  await db?.drop();
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const CHECK = "23514";

type World = { dm: string; dm2: string; player: string; viewer: string; campaign: string; link: Buffer };

/** A campaign with two DMs, a Player and a Viewer, and a Player invite by link for 50 people, made as the owner. */
async function world(opts: { archived?: boolean } = {}): Promise<World> {
  const [dm, dm2, player, viewer] = [
    await insertAccount(owner, { displayName: "Bree" }),
    await insertAccount(owner, { displayName: "Dana" }),
    await insertAccount(owner, { displayName: "Corin" }),
    await insertAccount(owner, { displayName: "Vell" }),
  ];
  const campaign = randomUUID();
  await owner.query("insert into campaigns (id, name, created_by, archived_at) values ($1, 'One', $2, case when $3 then now() end)", [campaign, dm, opts.archived ?? false]);
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm'), ($1, $3, 'dm'), ($1, $4, 'player'), ($1, $5, 'viewer')", [campaign, dm, dm2, player, viewer]);
  const link = randomBytes(32);
  await owner.query(
    "insert into campaign_invites (id, campaign_id, created_by, role, token_hash, max_uses, expires_at) values ($1, $2, $3, 'player', $4, 50, now() + interval '7 days')",
    [randomUUID(), campaign, dm, sha256(link)],
  );
  return { dm, dm2, player, viewer, campaign, link };
}

/** `fn` as the app's role in `scope`, or with no scope at all when it is null. */
function as<T>(scope: Scope | null, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  return scope === null ? withTx(app, fn) : withScope(app, scope, fn);
}

type Departure = { id: string; account_id: string; departed_at: Date; freed_at: Date | null };

async function departures(campaign: string): Promise<Departure[]> {
  return (await owner.query<Departure>("select id, account_id, departed_at, freed_at from page_owner_departures where campaign_id = $1 order by account_id", [campaign])).rows;
}

async function departureOf(campaign: string, account: string): Promise<Departure | undefined> {
  return (await departures(campaign)).find((d) => d.account_id === account);
}

/** A member leaves, as the app's role does it: their own row, in campaign scope. */
const leave = (w: World, account: string) => as({ account, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, account]));
/** A DM removes a member, as the app's role does it. */
const remove = (w: World, target: string, by = w.dm) => as({ account: by, campaign: w.campaign }, (tx) => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [w.campaign, target]));

/** `hoard_free_seat()` as the app's role, answering the freed account or null. */
const free = (scope: Scope | null, departure: string | null) => as(scope, async (tx) => (await tx.query<{ freed: string | null }>("select hoard_free_seat($1) as freed", [departure])).rows[0]?.freed ?? null);
/** `hoard_held_seats()` as the app's role. */
const held = (scope: Scope | null) => as(scope, async (tx) => (await tx.query<{ id: string; display_name: string; until: Date }>("select id, display_name, until from hoard_held_seats()")).rows);

type Joined = { invite_id: string; member_role: string; joined: boolean };
/** A join by the world's link, as the app's role, at `cap` members. */
const join = (w: World, account: string, cap = 50) => withScope(app, { account }, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_invite($1, false, $2, $3)", [sha256(w.link), w.campaign, cap])).rows);
const full = (err: { code?: string; constraint?: string }) => err.code === CHECK && err.constraint === "campaign_full";

describe("departures", () => {
  test("a leave and a removal each record a departure under a new ID, and an account's or a campaign's deletion records none", async () => {
    const w = await world();
    await leave(w, w.player);
    const left = await departureOf(w.campaign, w.player);
    assert.ok(left, "a leave records one");
    assert.equal(left.freed_at, null);
    assert.ok(Date.now() - left.departed_at.getTime() < 60_000);
    await remove(w, w.viewer);
    const removed = await departureOf(w.campaign, w.viewer);
    assert.ok(removed, "a removal records one");
    assert.notEqual(removed.id, left.id);

    const other = await world();
    await owner.query("delete from users where id = $1", [other.player]);
    assert.deepEqual(await departures(other.campaign), [], "an account's deletion records none");
    await insertPage(owner, { campaign: other.campaign, owner: other.viewer });
    await owner.query("delete from campaigns where id = $1", [other.campaign]);
    assert.equal((await owner.query("select 1 from page_owner_departures where campaign_id = $1", [other.campaign])).rowCount, 0, "nor a campaign's");
  });

  test("a stale departure planted 31 days early neither shortens a later removal's 30 days nor blocks Leave (OPUS-21)", async () => {
    const w = await world();
    const stale = randomUUID();
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id, departed_at) values ($1, $2, $3, now() - interval '31 days')", [w.campaign, w.player, stale]);
    await insertPage(owner, { campaign: w.campaign, owner: w.player });
    await leave(w, w.player);
    const renewed = await departureOf(w.campaign, w.player);
    assert.ok(renewed, "Leave went through");
    assert.notEqual(renewed.id, stale, "under a new ID");
    assert.ok(Date.now() - renewed.departed_at.getTime() < 60_000, "its 30 days start now");
    await as(null, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.equal((await owner.query("select 1 from pages where campaign_id = $1 and owner_id = $2", [w.campaign, w.player])).rowCount, 1, "the purge keeps the pages");

    await owner.query("insert into page_owner_departures (campaign_id, account_id, id, departed_at) values ($1, $2, $3, now() - interval '31 days')", [w.campaign, w.viewer, randomUUID()]);
    await remove(w, w.viewer);
    const removal = await departureOf(w.campaign, w.viewer);
    assert.ok(removal && Date.now() - removal.departed_at.getTime() < 60_000, "a removal renews it too");
  });

  test("a renewal clears a stale freed mark, so a later leave keeps its 30 days and its pages (D-261202-40)", async () => {
    const w = await world();
    const stale = randomUUID();
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id, departed_at, freed_at) values ($1, $2, $3, now() - interval '31 days', now() - interval '31 days')", [w.campaign, w.player, stale]);
    const page = await insertPage(owner, { campaign: w.campaign, owner: w.player });
    await leave(w, w.player);
    const renewed = await departureOf(w.campaign, w.player);
    assert.ok(renewed && renewed.id !== stale, "renewed under a new ID");
    assert.equal(renewed.freed_at, null, "its freed mark cleared");
    assert.ok(Date.now() - renewed.departed_at.getTime() < 60_000);
    await as(null, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1, "the purge keeps the pages for 30 days");
    assert.equal((await held({ account: w.dm, campaign: w.campaign })).length, 1, "and the seat is held");
  });

  test("the purge never deletes a member's only-me pages, and takes any departure of a member, freed or not (D-261202-40)", async () => {
    const w = await world();
    const pages = [await insertPage(owner, { campaign: w.campaign, owner: w.player }), await insertPage(owner, { campaign: w.campaign, owner: w.viewer })];
    await owner.query(
      `insert into page_owner_departures (campaign_id, account_id, id, departed_at, freed_at)
       values ($1, $2, $4, now() - interval '31 days', now()), ($1, $3, $5, now() - interval '31 days', null)`,
      [w.campaign, w.player, w.viewer, randomUUID(), randomUUID()],
    );
    await as(null, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [pages])).rowCount, 2, "both members keep their pages");
    assert.deepEqual(await departures(w.campaign), [], "and both departures go");
  });

  test("the app's role writes no departure, and cannot attach the trigger's function to a temporary copy, which refuses one the owner attaches", async () => {
    const w = await world();
    for (const [sql, values] of [
      ["insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [w.campaign, w.player, randomUUID()]],
      ["update page_owner_departures set departed_at = now() where campaign_id = $1", [w.campaign]],
      ["delete from page_owner_departures where campaign_id = $1", [w.campaign]],
    ] as const) {
      await assert.rejects(as({ account: w.dm, campaign: w.campaign }, (tx) => tx.query(sql, [...values])), (err: unknown) => refusalOf(err) === "no privilege", sql);
    }
    const appClient = await app.connect();
    try {
      await appClient.query("create temporary table spoof as select * from public.campaign_members with no data");
      await assert.rejects(appClient.query("create trigger spoof_departs after delete on spoof for each row execute function public.hoard_record_departure()"), (err: unknown) => refusalOf(err) === "no privilege");
    } finally {
      appClient.release(true);
    }
    const ownerClient = await owner.connect();
    try {
      await ownerClient.query("create temporary table spoof as select * from public.campaign_members with no data");
      await ownerClient.query("create trigger spoof_departs after delete on spoof for each row execute function public.hoard_record_departure()");
      await ownerClient.query("insert into spoof (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, randomUUID()]);
      await assert.rejects(ownerClient.query("delete from spoof"), (err: { code?: string; message?: string }) => err.code === "42501" && /runs only as the trigger on campaign_members/.test(err.message ?? ""));
    } finally {
      ownerClient.release(true);
    }
    assert.deepEqual(await departures(w.campaign), []);
  });
});

describe("held seats", () => {
  test("hoard_held_seats() lists each departure not freed to a DM alone, oldest first, with the day it frees, and the same list whatever pages the accounts own (M3-ASTRA-14)", async () => {
    const w = await world();
    await remove(w, w.player);
    await remove(w, w.viewer);
    const dmScope = { account: w.dm, campaign: w.campaign };
    const seats = await held(dmScope);
    const rows = await departures(w.campaign);
    assert.deepEqual(
      seats.map((s) => [s.id, s.display_name]),
      [...rows].sort((a, b) => a.departed_at.getTime() - b.departed_at.getTime() || (a.id < b.id ? -1 : 1)).map((d) => [d.id, d.account_id === w.player ? "Corin" : "Vell"]),
    );
    for (const s of seats) {
      const d = rows.find((r) => r.id === s.id)!;
      assert.equal(s.until.getTime(), d.departed_at.getTime() + 30 * 86_400_000);
    }
    await insertPage(owner, { campaign: w.campaign, owner: w.player });
    await insertPage(owner, { campaign: w.campaign, owner: w.player, trashedAt: new Date() });
    assert.deepEqual(await held(dmScope), seats, "pages change nothing");

    assert.deepEqual(await held({ account: w.dm2, campaign: w.campaign }), seats, "every DM");
    const player = await insertAccount(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, player]);
    assert.deepEqual(await held({ account: player, campaign: w.campaign }), [], "a Player");
    assert.deepEqual(await held({ account: w.player, campaign: w.campaign }), [], "a departed account");
    assert.deepEqual(await held({ account: w.dm }), [], "no campaign in scope");
    assert.deepEqual(await held(null), [], "no scope");
    await free(dmScope, seats[0]!.id);
    assert.deepEqual(await held(dmScope), seats.slice(1), "a freed seat leaves the list");
  });

  test("hoard_free_seat() frees for a DM, in an archived campaign too, or for the account itself, and touches nothing with no actor, no campaign, for a non-member, a Player or a departed account freeing another's (M3-ASTRA-15, SEC-14)", async () => {
    for (const archived of [false, true]) {
      const w = await world({ archived });
      await remove(w, w.player);
      await remove(w, w.viewer);
      const seat = (await departureOf(w.campaign, w.player))!.id;
      const outsider = await insertAccount(owner);
      const player = await insertAccount(owner);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [w.campaign, player]);
      for (const [label, scope] of [
        ["no scope", null],
        ["no campaign", { account: w.dm }],
        ["a non-member", { account: outsider, campaign: w.campaign }],
        ["a Player", { account: player, campaign: w.campaign }],
        ["another departed account", { account: w.viewer, campaign: w.campaign }],
      ] as const) {
        assert.equal(await free(scope, seat), null, label);
        assert.equal((await departureOf(w.campaign, w.player))!.freed_at, null, label);
      }
      assert.equal(await free({ account: w.dm, campaign: w.campaign }, null), null, "no departure");
      assert.equal(await free({ account: w.dm, campaign: w.campaign }, seat), w.player, archived ? "a DM, archived" : "a DM");
      assert.ok((await departureOf(w.campaign, w.player))!.freed_at);
      assert.equal(await free({ account: w.dm, campaign: w.campaign }, seat), null, "a freed seat frees nothing again");
      const own = (await departureOf(w.campaign, w.viewer))!.id;
      assert.equal(await free({ account: w.viewer, campaign: w.campaign }, own), w.viewer, "the account itself");
    }
  });

  test("a departure of an account that is a member again frees nothing, so no stale row can free a member's seat", async () => {
    const w = await world();
    const planted = randomUUID();
    await owner.query("insert into page_owner_departures (campaign_id, account_id, id) values ($1, $2, $3)", [w.campaign, w.player, planted]);
    assert.equal(await free({ account: w.dm, campaign: w.campaign }, planted), null);
    assert.equal(await free({ account: w.player, campaign: w.campaign }, planted), null, "nor the member itself");
    assert.equal((await departureOf(w.campaign, w.player))!.freed_at, null);
  });

  test("a stale departure ID after a rejoin, and after a new departure, touches nothing (SEC-15)", async () => {
    const w = await world();
    await remove(w, w.player);
    const first = (await departureOf(w.campaign, w.player))!.id;
    assert.equal((await join(w, w.player)).length, 1);
    assert.equal(await departureOf(w.campaign, w.player), undefined, "a rejoin ends the departure");
    assert.equal(await free({ account: w.dm, campaign: w.campaign }, first), null, "after the rejoin");
    await remove(w, w.player);
    const second = (await departureOf(w.campaign, w.player))!;
    assert.notEqual(second.id, first);
    assert.equal(await free({ account: w.dm, campaign: w.campaign }, first), null, "after a new departure");
    assert.equal((await departureOf(w.campaign, w.player))!.freed_at, null);
  });

  test("a DM demoted while hoard_free_seat() waits for the campaign's lock frees nothing", async () => {
    const w = await world();
    await remove(w, w.player);
    const seat = (await departureOf(w.campaign, w.player))!.id;
    const locked = latch();
    const go = latch();
    const demoting = withScope(app, { account: w.dm2, campaign: w.campaign }, async (tx) => {
      await lockCampaign(tx, w.campaign);
      locked.open();
      await go.wait;
      await tx.query("update campaign_members set role = 'player' where campaign_id = $1 and account_id = $2", [w.campaign, w.dm]);
    });
    await locked.wait;
    const freeing = free({ account: w.dm, campaign: w.campaign }, seat);
    await delay(200);
    go.open();
    await demoting;
    assert.equal(await freeing, null);
    assert.equal((await departureOf(w.campaign, w.player))!.freed_at, null);
  });
});

describe("joins and held seats", () => {
  /** Fresh accounts that join one after another until one is refused, as the app's role. How many joined. */
  async function fill(w: World, cap: number): Promise<number> {
    let joined = 0;
    for (;;) {
      try {
        if ((await join(w, await insertAccount(owner), cap)).length !== 1) return joined;
        joined += 1;
      } catch (err) {
        assert.ok(full(err as { code?: string }), String(err));
        return joined;
      }
    }
  }

  test("a departed member holds a seat for 30 days whether or not they own pages, and a join past cap members and seats answers campaign_full", async () => {
    const w = await world();
    // Four members at a cap of 6: two seats left.
    await remove(w, w.player);
    await remove(w, w.viewer);
    await insertPage(owner, { campaign: w.campaign, owner: w.player });
    assert.equal(await fill(w, 6), 2, "two members and two held seats leave two places");
    await assert.rejects(join(w, await insertAccount(owner), 6), full);
    await owner.query("update page_owner_departures set departed_at = now() - interval '29 days' where campaign_id = $1", [w.campaign]);
    await assert.rejects(join(w, await insertAccount(owner), 6), full, "29 days on, still held");
  });

  test("a freed seat holds no place under the first bound, while the second, twice the cap, counts it until the purge deletes it, with the same answer (M3-ASTRA-18)", async () => {
    const w = await world();
    // Cap 3: the Player and the Viewer go, leaving 2 members, and freed departures count only toward 6.
    await remove(w, w.player);
    await remove(w, w.viewer);
    for (const d of await departures(w.campaign)) await free({ account: w.dm, campaign: w.campaign }, d.id);
    assert.equal(await fill(w, 3), 1, "freed seats leave the first bound to the members");
    const errors: unknown[] = [];
    // Members leave and their seats are freed, while the cleanup never runs: joins stop at twice the cap.
    for (let round = 0; round < 6; round++) {
      const { rows } = await owner.query<{ account_id: string }>("select account_id from campaign_members where campaign_id = $1 and role = 'player' limit 1", [w.campaign]);
      const leaver = rows[0]?.account_id;
      if (leaver === undefined) break;
      await leave(w, leaver);
      const seat = (await departureOf(w.campaign, leaver))!.id;
      await free({ account: w.dm, campaign: w.campaign }, seat);
      try {
        await join(w, await insertAccount(owner), 3);
      } catch (err) {
        errors.push(err);
        break;
      }
    }
    const members = (await owner.query("select 1 from campaign_members where campaign_id = $1", [w.campaign])).rowCount!;
    const departed = (await departures(w.campaign)).length;
    assert.ok(members + departed <= 6, `${members} members and ${departed} departures`);
    assert.equal(errors.length, 1, "the second bound refused a join");
    assert.ok(full(errors[0] as { code?: string }), "with the first bound's answer");
    await as(null, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.deepEqual(await departures(w.campaign), [], "the purge deletes the freed departures");
    assert.equal((await join(w, await insertAccount(owner), 3)).length, 1, "and a join fits again");
  });

  test("the joiner's own departure counts toward neither bound, and the bounds count rows, never pages", async () => {
    const w = await world();
    await remove(w, w.player);
    await remove(w, w.viewer);
    // Two members, two held seats, cap 4: full for a stranger, open for a departed member.
    await assert.rejects(join(w, await insertAccount(owner), 4), full);
    assert.equal((await join(w, w.player, 4)).length, 1);
    for (let i = 0; i < 5; i++) await insertPage(owner, { campaign: w.campaign, owner: w.viewer });
    await assert.rejects(join(w, await insertAccount(owner), 4), full, "pages change nothing");
  });

  test("a rejoin over a departure not freed keeps the pages, and one over a freed departure deletes them before its member row goes in (OPUS-31)", async () => {
    const w = await world();
    const page = await insertPage(owner, { campaign: w.campaign, owner: w.player });
    const trashed = await insertPage(owner, { campaign: w.campaign, owner: w.player, trashedAt: new Date() });
    await leave(w, w.player);
    await join(w, w.player);
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [[page, trashed]])).rowCount, 2, "kept");
    assert.equal(await departureOf(w.campaign, w.player), undefined);

    await leave(w, w.player);
    await free({ account: w.dm, campaign: w.campaign }, (await departureOf(w.campaign, w.player))!.id);
    await join(w, w.player);
    assert.equal((await owner.query("select 1 from pages where id = any($1)", [[page, trashed]])).rowCount, 0, "deleted, in the trash or not");
    assert.equal(await departureOf(w.campaign, w.player), undefined);
    const bytes = await owner.query<{ bytes: string }>("select bytes from page_bytes where campaign_id = $1 and owner_id = $2", [w.campaign, w.player]);
    assert.ok(bytes.rows.every((r) => Number(r.bytes) === 0), "the owner's count goes to 0");
  });

  test("hoard_join_campaign() refuses missing input before anything else, as the redeem functions call it", async () => {
    const w = await world();
    const joiner = await insertAccount(owner);
    for (const [label, cap, campaign] of [
      ["no cap", null, w.campaign],
      ["no campaign", 50, null],
    ] as const) {
      const rows = await withScope(app, { account: joiner }, async (tx) => (await tx.query<Joined>("select * from hoard_redeem_invite($1, false, $2, $3)", [sha256(w.link), campaign, cap])).rows);
      assert.deepEqual(rows, [], label);
    }
    assert.equal((await owner.query("select 1 from campaign_members where account_id = $1", [joiner])).rowCount, 0);
  });
});

describe("deleting an account", () => {
  test("locks the campaigns where it holds a departure, so its cascade waits for the purge or the purge for it (OPUS-22)", async () => {
    const w = await world();
    await insertPage(owner, { campaign: w.campaign, owner: w.player });
    await leave(w, w.player);
    const { lockForDeletion } = await import("../campaigns/membership.ts");
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [w.campaign]);
      let done = false;
      const deleting = withScope(app, { account: w.player }, async (tx) => {
        await lockForDeletion(tx, w.player, async () => undefined);
        await tx.query("delete from users where id = $1", [w.player]);
      }).finally(() => (done = true));
      await delay(300);
      assert.equal(done, false, "it waits for the campaign it departed");
      await holder.query("commit");
      await deleting;
    } finally {
      holder.release();
    }
  });

  /** A DM's departure, 31 days old, purged with no page of theirs left, so neither a membership nor a departure names the campaign. */
  async function purgedDeparture(w: World, account: string): Promise<void> {
    await leave(w, account);
    await owner.query("update page_owner_departures set departed_at = now() - interval '31 days' where campaign_id = $1", [w.campaign]);
    await as(null, (tx) => tx.query("select * from hoard_purge_campaign($1)", [w.campaign]));
    assert.deepEqual(await departures(w.campaign), [], "the departure is purged");
  }

  /** Whether the deletion's locks wait for the campaign's lock, held as the owner, with `run` taking them as the app's role or the owner. */
  async function waitsFor(campaign: string, run: () => Promise<unknown>): Promise<boolean> {
    const holder = await owner.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hoard_campaign_lock($1::uuid))", [campaign]);
      let done = false;
      const deleting = run().finally(() => (done = true));
      await delay(300);
      const waited = !done;
      await holder.query("commit");
      await deleting;
      return waited;
    } finally {
      holder.release();
    }
  }

  test("after its departure is purged, locks the campaigns whose pages it made or moved to the trash, as Delete account and the owner's command run it, so it never crosses the purge (M3F-SEC-01)", async () => {
    const { lockForDeletion } = await import("../campaigns/membership.ts");
    // A page the departed DM made, and a page another DM made that it moved to the trash.
    const made = await world();
    const page = await insertPage(owner, { campaign: made.campaign, createdBy: made.dm2 });
    await purgedDeparture(made, made.dm2);
    const moved = await world();
    const trashed = await insertPage(owner, { campaign: moved.campaign, createdBy: moved.dm, trashedAt: new Date() });
    await owner.query("update pages set trashed_by = $2 where id = $1", [trashed, moved.dm2]);
    await purgedDeparture(moved, moved.dm2);

    const bySelf = (account: string) => () => withScope(app, { account }, (tx) => lockForDeletion(tx, account, async () => undefined));
    const byOwner = (account: string) => () => withTx(owner, (tx) => lockForDeletion(tx, account, async () => undefined));
    for (const [w, column] of [[made, "created_by"], [moved, "trashed_by"]] as const) {
      assert.equal(await waitsFor(w.campaign, bySelf(w.dm2)), true, `Delete account waits for a campaign that names it in ${column}`);
      assert.equal(await waitsFor(w.campaign, byOwner(w.dm2)), true, `the owner's command waits too, for ${column}`);
    }
    // Under those locks the deletion clears both columns, and the pages stay.
    for (const [w, id, column] of [[made, page, "created_by"], [moved, trashed, "trashed_by"]] as const) {
      await withScope(app, { account: w.dm2 }, async (tx) => {
        await lockForDeletion(tx, w.dm2, async () => undefined);
        await tx.query("delete from users where id = $1", [w.dm2]);
      });
      const { rows } = await owner.query<Record<string, string | null>>(`select ${column} as who from pages where id = $1`, [id]);
      assert.deepEqual(rows, [{ who: null }], column);
    }
  });

  test("hoard_named_campaigns() answers the campaigns whose pages or counts name an account to that account alone, or to the owner, and nothing with no scope or to another account", async () => {
    const w = await world();
    const other = await world();
    await insertPage(owner, { campaign: w.campaign, createdBy: w.dm2 });
    await insertPage(owner, { campaign: other.campaign, owner: other.player });
    await purgedDeparture(w, w.dm2);
    const named = (scope: Scope | null, account: string | null) => as(scope, async (tx) => (await tx.query<{ c: string }>("select c from hoard_named_campaigns($1) as c", [account])).rows.map((r) => r.c));
    assert.deepEqual(await named({ account: w.dm2 }, w.dm2), [w.campaign], "to the account itself, its former campaign");
    assert.deepEqual(await named({ account: w.dm2, campaign: other.campaign }, w.dm2), [w.campaign], "whatever campaign its scope names");
    assert.deepEqual(await named({ account: w.dm }, w.dm2), [], "never to another account");
    assert.deepEqual(await named(null, w.dm2), [], "nor with no scope");
    assert.deepEqual(await named({ account: w.dm2 }, null), [], "nor for no account");
    // A Player's only-me page and its count name it in the other campaign, which the owner reads too.
    assert.deepEqual(await named({ account: other.player }, other.player), [other.campaign]);
    assert.deepEqual((await owner.query<{ c: string }>("select c from hoard_named_campaigns($1) as c", [w.dm2])).rows.map((r) => r.c), [w.campaign], "to the owner's own login");
  });
});
