import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import WebSocket from "ws";
import { BUSY_RETRY_S, CLOSE } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp, imageCleanupOf } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { insertSession, liveConfig, openSocket, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { contentOf } from "../fixtures/liveStates.ts";
import { accountWithPassword, freshIp, insertPage, insertSecret, ownerPool, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { ROUTE_HOLDS } from "../http/holds.ts";
import { LogCapture } from "../testing.ts";
import { SYSTEM } from "./executor.ts";
import { liveOf } from "./socket.ts";

/**
 * Holds (docs/design/m5-coediting.md, sections 5.2 and 5.9, section 12's
 * Access and Sessions and members rows): a route that changes who reads
 * what runs its write as a task on the campaign's executor, after its
 * session, its binding and a short read of the caller's role, and
 * rechecks the sockets it covers before anything else of the campaign
 * runs. A request refused before the hold takes no room and no place in
 * the queue. A COMMIT whose answer was lost is settled first, and one
 * whose outcome stays unknown closes every socket the hold covers. The
 * 60-second check catches what no hold or hook reaches.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const CHECK_TEST_MS = 400;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();
const hasher = new TestHasher();
const PASSWORD = "otter-lantern-maple-harbor-kettle";

/**
 * How the next hold's COMMIT on the app's pool loses its answer: `landed`
 * sends it and then fails as a cut connection would after Postgres applied
 * it, `unsent` fails before sending it, so the transaction ends aborted
 * when its broken client is dropped. Null leaves every COMMIT as it is.
 * Only a transaction a hold watches is touched, so the session's own reads
 * before the hold commit as they always do.
 */
let loseCommit: "landed" | "unsent" | "late" | null = null;
/**
 * A COMMIT `late` kept back, its transaction left open on its connection,
 * which `land()` sends and `drop()` abandons by ending the connection.
 */
let kept: { land: () => Promise<void>; drop: () => void } | null = null;
/** While set, the settle's clock runs a minute a reading, so a settle reads nothing within its bound and answers unknown. */
let settleBlind = false;
let blindClock = 0;

function losing(inner: pg.Pool): pg.Pool {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== "connect") return Reflect.get(target, prop, receiver);
      return async (...args: unknown[]) => {
        if (args.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...args);
        const client = await target.connect();
        // Set once this transaction read its record for a hold's watch, just before its COMMIT.
        let watched = false;
        // Set once its COMMIT was kept back, so the connection, its transaction open, outlives the release.
        let held = false;
        return new Proxy(client, {
          get(c, p, r) {
            if (p === "release") return (...args: unknown[]) => (held ? undefined : (c.release as (...a: unknown[]) => unknown).apply(c, args));
            if (p !== "query") return Reflect.get(c, p, r);
            return async (...qargs: unknown[]) => {
              const [text] = qargs;
              if (typeof text === "string" && text.includes("pg_current_xact_id_if_assigned()")) watched = true;
              const lose = loseCommit;
              if (text !== "commit" || lose === null || !watched) {
                if (text === "commit" || text === "rollback") watched = false;
                return (c.query as (...a: unknown[]) => unknown).apply(c, qargs);
              }
              loseCommit = null;
              watched = false;
              if (lose === "landed") await c.query("commit");
              if (lose === "late") {
                held = true;
                kept = {
                  land: async () => {
                    await c.query("commit");
                    c.release(true);
                  },
                  drop: () => c.release(true),
                };
              }
              throw new Error("connection lost before the COMMIT's answer");
            };
          },
        });
      };
    },
  });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({
    config: liveConfig(db.url),
    pool: losing(pool),
    log,
    dist: null,
    hasher,
    live: {
      caps: { floorAccounts: 20, total: 1_000 },
      checkMs: CHECK_TEST_MS,
      // No deadline it reaches, so neither the settle nor the follow ends a backend a test lands or drops itself, which
      // settle.itest.ts holds (LIVE-ANSWERS-OPUS-9).
      settle: { pollMs: 20, lateFirstMs: 20, lateMaxMs: 100, endAfterMs: Number.MAX_SAFE_INTEGER, now: () => (settleBlind ? (blindClock += 60_000) : Date.now()) },
    },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

const opened: TestSocket[] = [];
let releases: Array<() => void> = [];

afterEach(async () => {
  loseCommit = null;
  settleBlind = false;
  kept?.drop();
  kept = null;
  for (const release of releases) release();
  releases = [];
  for (const s of opened.splice(0)) s.ws.terminate();
  await until("every socket closed", () => liveOf(app).sockets.size === 0);
});

async function socket(session: TestSession, campaign: string): Promise<TestSocket> {
  const s = await openSocket({ port, campaign, cookie: session.cookie, headers: { "cf-connecting-ip": freshIp() } });
  opened.push(s);
  await s.hello(session);
  return s;
}

/** The campaign's executor held by a task of the system's own, until the test lets it go, as a long write would hold it. */
async function stall(campaign: string): Promise<() => void> {
  const started = new Promise<() => void>((resolve) => {
    const queued = liveOf(app).executors.queue(campaign, SYSTEM, 0, resolve);
    assert.ok(!("refused" in queued));
  });
  const release = await within(started, "the stall's start");
  releases.push(release);
  return release;
}

type Answer = { status: number; error: unknown };

async function call(method: "POST" | "DELETE", url: string, session: TestSession | null, opts: { body?: unknown; boundTo?: string | null } = {}): Promise<Answer> {
  const bound = opts.boundTo === undefined ? session?.id : opts.boundTo;
  const res = await app.inject({
    method,
    url,
    headers: { ...SAME_ORIGIN, ...(session ? { cookie: session.cookie } : {}), ...(bound ? { [PAGE_SESSION_HEADER]: bound } : {}) },
    payload: JSON.stringify(opts.body ?? {}),
  });
  return { status: res.statusCode, error: res.statusCode >= 400 ? (res.json() as { error?: unknown }).error : null };
}

/** Settled within `ms` or rejected, so a test that hangs fails with its reason. */
async function within<T>(promise: Promise<T>, what: string, ms = 5_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

async function endedNow(s: TestSocket): Promise<void> {
  assert.equal((await within(s.closed, "the socket's close")).code, CLOSE.ended);
}

/** The answer to the socket's open numbered `o`: an `opened` or a `closed` that carries that number. */
async function answerTo(s: TestSocket, o: number): Promise<Record<string, unknown>> {
  const answer = () => s.messages.find((m) => m.o === o && (m.t === "opened" || m.t === "closed"));
  await until(`the answer to open ${o}`, () => answer() !== undefined);
  return answer()!;
}

async function stillOpen(s: TestSocket): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.ws.readyState, WebSocket.OPEN);
  s.send({ t: "ping" });
  await s.next("pong");
}

function seatOf(session: TestSession, campaign: string) {
  const s = [...liveOf(app).sockets].find((x) => x.session === session.id && x.campaign === campaign);
  assert.ok(s, "the socket is registered");
  return s.seat;
}

/** Whether a promise is still pending after the event loop has had a moment. */
async function pending(p: Promise<unknown>): Promise<boolean> {
  const marker = Symbol("pending");
  return (await Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(marker), 150))])) === marker;
}

/** No hold room used, and nothing of the account waiting on the campaign's executor. */
function noHoldTaken(campaign: string, account: string): void {
  const { holds, executors } = liveOf(app);
  for (const part of ["common", "others", "own"] as const) assert.deepEqual(holds.capacity.used(part), { count: 0, bytes: 0 }, `${part} room`);
  assert.deepEqual(executors.find(campaign)?.waiting(account) ?? { tasks: 0, bytes: 0 }, { tasks: 0, bytes: 0 });
}

async function table(): Promise<{ dm: TestSession; player: TestSession; viewer: TestSession; campaign: string }> {
  const [dm, player, viewer] = [await signedIn(owner), await signedIn(owner), await signedIn(owner)];
  const campaign = await seedCampaign(owner, [
    [dm.account, "dm"],
    [player.account, "player"],
    [viewer.account, "viewer"],
  ]);
  return { dm, player, viewer, campaign };
}

describe("a held route", () => {
  test("waits behind the campaign's executor, and a removal has closed the member's socket by the time it answers", async () => {
    const { dm, player, campaign } = await table();
    const [dmSocket, playerSocket] = [await socket(dm, campaign), await socket(player, campaign)];
    const seat = seatOf(player, campaign);
    const release = await stall(campaign);
    const removal = call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false } });
    assert.ok(await pending(removal), "the removal waits for the executor");
    assert.equal(seat.ended, false);
    release();
    assert.equal((await within(removal, "the removal")).status, 204);
    assert.equal(seat.ended, true, "the hold's recheck ended the seat before the route answered");
    await endedNow(playerSocket);
    await stillOpen(dmSocket);
  });

  test("a role change keeps the new role on the seat by the time it answers", async () => {
    const { dm, player, campaign } = await table();
    await socket(player, campaign);
    const seat = seatOf(player, campaign);
    assert.equal((await call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm, { body: { role: "viewer" } })).status, 200);
    assert.equal(seat.role, "viewer");
  });

  test("a leave, an archive and a campaign's deletion each close what they took before they answer", async () => {
    const { dm, player, viewer, campaign } = await table();
    const [playerSocket, viewerSocket, dmSocket] = [await socket(player, campaign), await socket(viewer, campaign), await socket(dm, campaign)];
    assert.equal((await call("POST", `/api/campaigns/${campaign}/leave`, player, { body: {} })).status, 204);
    assert.equal(seatOf(viewer, campaign).ended, false);
    await endedNow(playerSocket);
    assert.equal((await call("POST", `/api/campaigns/${campaign}/archive`, dm)).status, 200);
    await stillOpen(viewerSocket);
    const name = (await owner.query<{ name: string }>("select name from campaigns where id = $1", [campaign])).rows[0]!.name;
    const [viewerSeat, dmSeat] = [seatOf(viewer, campaign), seatOf(dm, campaign)];
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}`, dm, { body: { name } })).status, 204);
    assert.deepEqual([viewerSeat.ended, dmSeat.ended], [true, true]);
    await endedNow(viewerSocket);
    await endedNow(dmSocket);
  });

  test("an account's deletion holds each of its campaigns and closes its sockets in all of them", async () => {
    const leaving = await insertSession(owner, await accountWithPassword(owner, hasher, { email: `holds-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD }));
    const [{ campaign: first, dm: firstDm }, { campaign: second }] = [await table(), await table()];
    for (const campaign of [first, second]) await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, leaving.account]);
    const [a, b, staying] = [await socket(leaving, first), await socket(leaving, second), await socket(firstDm, first)];
    const [seatA, seatB] = [seatOf(leaving, first), seatOf(leaving, second)];
    const release = await stall(second);
    const deletion = call("DELETE", "/api/account", leaving, { body: { password: PASSWORD } });
    assert.ok(await pending(deletion), "the deletion waits for every campaign it holds");
    release();
    assert.equal((await within(deletion, "the deletion")).status, 204);
    assert.deepEqual([seatA.ended, seatB.ended], [true, true]);
    await endedNow(a);
    await endedNow(b);
    await stillOpen(staying);
  });
});

describe("every hold the catalog declares is taken", () => {
  type Table = Awaited<ReturnType<typeof table>>;
  /** A request each declared route makes with a body that needs its hold, and the status it answers once it runs. */
  type Case = { prepare: (t: Table) => Promise<() => Promise<Answer>>; status: number };
  const pageOf = (t: Table, opts: { trashed?: boolean } = {}) => insertPage(owner, { campaign: t.campaign, audience: "party", ...(opts.trashed ? { trashedAt: new Date() } : {}) });
  const onPage = (method: "POST" | "DELETE", path: (t: Table, page: string) => string, opts: { trashed?: boolean; body?: unknown } = {}): Case["prepare"] => async (t) => {
    const page = await pageOf(t, opts);
    return () => call(method, path(t, page), t.dm, opts.body === undefined ? {} : { body: opts.body });
  };
  const cases: Record<string, Case> = {
    "DELETE /api/account": {
      prepare: async (t) => {
        const leaving = await insertSession(owner, await accountWithPassword(owner, hasher, { email: `every-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD }));
        await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [t.campaign, leaving.account]);
        return () => call("DELETE", "/api/account", leaving, { body: { password: PASSWORD } });
      },
      status: 204,
    },
    "POST /api/campaigns/:id/archive": { prepare: async (t) => () => call("POST", `/api/campaigns/${t.campaign}/archive`, t.dm), status: 200 },
    "POST /api/campaigns/:id/reopen": {
      prepare: async (t) => {
        await owner.query("update campaigns set archived_at = now() where id = $1", [t.campaign]);
        return () => call("POST", `/api/campaigns/${t.campaign}/reopen`, t.dm);
      },
      status: 200,
    },
    "DELETE /api/campaigns/:id": {
      prepare: async (t) => {
        const name = (await owner.query<{ name: string }>("select name from campaigns where id = $1", [t.campaign])).rows[0]!.name;
        return () => call("DELETE", `/api/campaigns/${t.campaign}`, t.dm, { body: { name } });
      },
      status: 204,
    },
    "POST /api/campaigns/:id/members/:accountId/role": { prepare: async (t) => () => call("POST", `/api/campaigns/${t.campaign}/members/${t.player.account}/role`, t.dm, { body: { role: "viewer" } }), status: 200 },
    "DELETE /api/campaigns/:id/members/:accountId": { prepare: async (t) => () => call("DELETE", `/api/campaigns/${t.campaign}/members/${t.player.account}`, t.dm, { body: { endSharedInvites: false } }), status: 204 },
    "POST /api/campaigns/:id/leave": { prepare: async (t) => () => call("POST", `/api/campaigns/${t.campaign}/leave`, t.player, { body: {} }), status: 204 },
    // Only a write that hides a name holds the campaign, and an alias hides the page's name.
    "POST /api/campaigns/:id/pages/:pageId/properties": { prepare: onPage("POST", (t, page) => `/api/campaigns/${t.campaign}/pages/${page}/properties`, { body: { alias: "The stranger at the docks" } }), status: 200 },
    "DELETE /api/campaigns/:id/pages/:pageId": { prepare: onPage("DELETE", (t, page) => `/api/campaigns/${t.campaign}/pages/${page}`), status: 204 },
    "POST /api/campaigns/:id/pages/:pageId/restore": { prepare: onPage("POST", (t, page) => `/api/campaigns/${t.campaign}/pages/${page}/restore`, { trashed: true }), status: 200 },
    "DELETE /api/campaigns/:id/trash/:pageId": { prepare: onPage("DELETE", (t, page) => `/api/campaigns/${t.campaign}/trash/${page}`, { trashed: true }), status: 204 },
    "POST /api/campaigns/:id/pages/:pageId/audience": { prepare: onPage("POST", (t, page) => `/api/campaigns/${t.campaign}/pages/${page}/audience`, { body: { audience: "dms" } }), status: 200 },
    // A save holds its page while a room or a socket holds it, and always when it deletes a secret, which narrows (D-261225-11).
    "POST /api/campaigns/:id/pages/:pageId/body": {
      prepare: async (t) => {
        const page = await pageOf(t);
        const gone = await insertSecret(owner, { campaign: t.campaign, page });
        const s = await socket(t.dm, t.campaign);
        assert.equal((await answerTo(s, s.open(page))).t, "opened");
        const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Saved while the page is open" }] }] };
        return () => call("POST", `/api/campaigns/${t.campaign}/pages/${page}/body`, t.dm, { body: { baseRev: 0, saveId: randomUUID(), doc, newLinks: {}, deleted: [gone] } });
      },
      status: 200,
    },
  };

  test("each held route has a case here, and nothing else does", () => {
    const held = [...ROUTE_HOLDS].filter(([, decl]) => decl.hold !== "none").map(([key]) => key);
    assert.deepEqual(Object.keys(cases).sort(), held.sort());
  });

  for (const [key, c] of Object.entries(cases)) {
    test(`${key} waits behind its campaign's executor with its room taken, narrowing as declared, and answers once the executor is free`, async () => {
      const decl = ROUTE_HOLDS.get(key)!;
      const narrows = decl.hold !== "none" && decl.narrows;
      const t = await table();
      const send = await c.prepare(t);
      const capacity = liveOf(app).holds.capacity;
      // With the common part full, only a hold that narrows finds room, in its own reserve, so where its room comes from shows that it narrows.
      const common = capacity.limits.count - 2 * capacity.limits.reserveCount;
      const filled = narrows ? common - capacity.used("common").count : 0;
      for (let i = 0; i < filled; i++) assert.equal(capacity.take(0, null), "common");
      try {
        const release = await stall(t.campaign);
        const answer = send();
        // Waited for, not timed, since a loaded machine can take longer than any fixed wait to bring the request to its hold.
        const taken = () => (narrows ? capacity.used("others").count + capacity.used("own").count : capacity.used("common").count);
        await until("the hold's room is taken", () => taken() > 0);
        assert.ok(await pending(answer), "the request waits for the executor");
        if (narrows) assert.equal(taken(), 1, "its hold narrows, taking its reserve's room while it waits");
        else assert.equal(taken(), 1, "its hold's room is taken while it waits");
        release();
        assert.equal((await within(answer, key)).status, c.status);
      } finally {
        for (let i = 0; i < filled; i++) capacity.give("common", 0);
      }
    });
  }

  test("the hourly cleanup's purge waits behind the campaign's executor too", async () => {
    const t = await table();
    const page = await pageOf(t, { trashed: true });
    await owner.query("update pages set trashed_at = now() - interval '31 days' where id = $1", [page]);
    const release = await stall(t.campaign);
    const hourly = imageCleanupOf(app).hourly();
    assert.ok(await pending(hourly), "the purge waits for the executor");
    assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 1);
    release();
    await within(hourly, "the hourly cleanup");
    assert.equal((await owner.query("select 1 from pages where id = $1", [page])).rowCount, 0);
  });
});

describe("a save that deletes a secret", () => {
  test("holds its page when nothing holds it, so an open that starts before the save commits reads the page after it", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const gone = await insertSecret(owner, { campaign, page, audience: "party", at: 1 });
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Saved with nothing open" }] }] };
    // The page's row held in another transaction keeps the save from committing, as a slow store would.
    const blocker = await owner.connect();
    try {
      await blocker.query("begin");
      await blocker.query("select 1 from pages where id = $1 for update", [page]);
      const save = call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, dm, { body: { baseRev: 0, saveId: randomUUID(), doc, newLinks: {}, deleted: [gone] } });
      await until("the save waits for the page's row", async () => (await owner.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount! > 0);
      const s = await socket(player, campaign);
      const o = s.open(page);
      assert.ok(await pending(answerTo(s, o)), "the open waits behind the save's hold");
      await blocker.query("commit");
      assert.equal((await within(save, "the save")).status, 200);
      const opened = await answerTo(s, o);
      assert.equal(opened.t, "opened");
      assert.deepEqual((opened.secrets as Array<{ id: string }>).map((x) => x.id), [], "the deleted secret never reaches the Player");
    } finally {
      await blocker.query("rollback").catch(() => undefined);
      blocker.release();
    }
  });
});

describe("a save that took no hold", () => {
  test("has the page rechecked after its commit when an open took the page after its ask, so a room loaded before the commit serves the old text for a moment alone (ROOMS-FABLE-1, D-261225-11)", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Public words" }] }] } });
    const s = await socket(dm, campaign);
    assert.equal((await answerTo(s, s.open(page))).t, "opened");
    const p = await socket(player, campaign);
    assert.equal((await answerTo(p, p.open(page))).t, "opened");
    // The save's ask answers as it would just before those opens: nothing holds the page, so it takes no hold.
    const { holds } = liveOf(app);
    const live = holds.live.bind(holds);
    let asks = 0;
    holds.live = (c: string, pg: string) => (asks++ === 0 ? false : live(c, pg));
    try {
      const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Public words, cut" }] }] };
      assert.equal((await call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, dm, { body: { baseRev: 0, saveId: randomUUID(), doc, newLinks: {}, deleted: [] } })).status, 200);
      // The recheck resets the Player. Where the app's own check, every CHECK_TEST_MS here and every minute in the app,
      // read the page before the commit and the Player's access after it, that check closes the page `busy` first, and
      // the Player's tab opens it again.
      await until("the Player's reset with the saved text, or the page's close for a new open", () => p.messages.some((m) => (m.t === "reset" && m.doc === "body" && contentOf(m.state as string).includes("cut")) || (m.t === "closed" && m.why === "busy")));
      if (p.messages.some((m) => m.t === "closed")) {
        const opened = await answerTo(p, p.open(page));
        assert.equal(opened.t, "opened");
        assert.ok(contentOf((opened.body as { state: string }).state).includes("cut"), "the page opened again with the saved text");
      }
      assert.ok(asks >= 2, "the save asked again after its commit");
    } finally {
      delete (holds as unknown as { live?: unknown }).live;
    }
  });
});

describe("a save that took no hold and whose write threw", () => {
  test("has the page rechecked all the same once anything holds it, since a COMMIT whose answer was lost landed (ROOMS-OPUS-20, ROOMS-FABLE-13)", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Public words" }] }] } });
    const p = await socket(player, campaign);
    assert.equal((await answerTo(p, p.open(page))).t, "opened");
    const { holds } = liveOf(app);
    const live = holds.live.bind(holds);
    let asks = 0;
    let rechecks = 0;
    holds.live = (c: string, pg: string) => (asks++ === 0 ? false : live(c, pg));
    holds.recheckSoon = () => void rechecks++;
    try {
      // A save whose write throws, here for a revision it never read: the route asks again after it all the same.
      const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Public words, cut" }] }] };
      assert.equal((await call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, dm, { body: { baseRev: 7, saveId: randomUUID(), doc, newLinks: {}, deleted: [] } })).status, 409);
      assert.deepEqual([asks, rechecks], [2, 1], "asked again after the write threw, and queued the recheck");
    } finally {
      delete (holds as unknown as { live?: unknown }).live;
      delete (holds as unknown as { recheckSoon?: unknown }).recheckSoon;
    }
  });
});

describe("a save by one who may not write the page", () => {
  test("answers the save's own refusal at once and takes no hold, though a DM holds the page open or the save names a deleted secret, so its answer and its time tell nothing of a hidden page (ROOMS-OPUS-5, ROOMS-FABLE-3)", async () => {
    const { dm, player, viewer, campaign } = await table();
    const held = await insertPage(owner, { campaign, audience: "dms" });
    const quiet = await insertPage(owner, { campaign, audience: "dms" });
    const s = await socket(dm, campaign);
    assert.equal((await answerTo(s, s.open(held))).t, "opened");
    // The executor stays busy, so any save that took a hold would wait for it.
    const release = await stall(campaign);
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Not yours" }] }] };
    for (const [who, page, deleted, status] of [
      [player, held, [], 404],
      [player, held, [randomUUID()], 404],
      [player, quiet, [randomUUID()], 404],
      [viewer, held, [randomUUID()], 403],
    ] as const) {
      const save = call("POST", `/api/campaigns/${campaign}/pages/${page}/body`, who, { body: { baseRev: 0, saveId: randomUUID(), doc, newLinks: {}, deleted } });
      assert.equal((await within(save, "the refusal", 2_000)).status, status);
      noHoldTaken(campaign, who.account);
    }
    release();
  });
});

describe("an address that spells the campaign's ID in capitals", () => {
  // The policies read a UUID in any case, so such an address reaches the campaign, and its hold must be the campaign's own.
  test("holds the campaign's own executor for a removal, which has ended the member's seat by its answer", async () => {
    const { dm, player, campaign } = await table();
    await socket(player, campaign);
    const seat = seatOf(player, campaign);
    const release = await stall(campaign);
    const removal = call("DELETE", `/api/campaigns/${campaign.toUpperCase()}/members/${player.account.toUpperCase()}`, dm, { body: { endSharedInvites: false } });
    assert.ok(await pending(removal), "the removal waits for the campaign's executor");
    release();
    assert.equal((await within(removal, "the removal")).status, 204);
    assert.equal(seat.ended, true);
  });

  test("holds it for a page's narrowing and a campaign's deletion too", async () => {
    const { dm, player, campaign } = await table();
    const playerSocket = await socket(player, campaign);
    const page = await insertPage(owner, { campaign, audience: "party" });
    const upper = campaign.toUpperCase();
    let release = await stall(campaign);
    const trash = call("DELETE", `/api/campaigns/${upper}/pages/${page.toUpperCase()}`, dm);
    assert.ok(await pending(trash), "the trash waits for the campaign's executor");
    release();
    assert.equal((await within(trash, "the trash")).status, 204);
    const name = (await owner.query<{ name: string }>("select name from campaigns where id = $1", [campaign])).rows[0]!.name;
    release = await stall(campaign);
    const deletion = call("DELETE", `/api/campaigns/${upper}`, dm, { body: { name } });
    assert.ok(await pending(deletion), "the deletion waits for the campaign's executor");
    release();
    assert.equal((await within(deletion, "the deletion")).status, 204);
    await endedNow(playerSocket);
  });

  test("never reaches the live maps in capitals: each refuses another spelling as a bug", async () => {
    const { executors, registry, rechecks, holds } = liveOf(app);
    const upper = randomUUID().toUpperCase();
    assert.throws(() => executors.queue(upper, SYSTEM, 0, (release) => release()), /lower case/);
    assert.throws(() => registry.take({ session: randomUUID(), account: randomUUID(), campaign: upper, address: "x" }), /lower case/);
    await assert.rejects(rechecks.recheck(upper, null), /lower case/);
    await assert.rejects(holds.system(upper, async () => undefined), /lower case/);
  });
});

describe("a request refused before its hold takes no hold and no place in the queue", () => {
  test("no session answers 401 while the campaign's executor is held", async () => {
    const { dm, player, campaign } = await table();
    await stall(campaign);
    const res = await within(call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, null, { body: { endSharedInvites: false } }), "the refusal");
    assert.equal(res.status, 401);
    noHoldTaken(campaign, dm.account);
  });

  test("an account that is no member answers 404 while the campaign's executor is held", async () => {
    const { player, campaign } = await table();
    const stranger = await signedIn(owner);
    await stall(campaign);
    const res = await within(call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, stranger, { body: { endSharedInvites: false } }), "the refusal");
    assert.deepEqual(res, { status: 404, error: "not_found" });
    noHoldTaken(campaign, stranger.account);
  });

  test("a request bound to another session answers 409 session_changed while the campaign's executor is held", async () => {
    const { dm, player, campaign } = await table();
    await stall(campaign);
    const res = await within(call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false }, boundTo: randomUUID() }), "the refusal");
    assert.deepEqual(res, { status: 409, error: "session_changed" });
    noHoldTaken(campaign, dm.account);
  });

  test("a removal at a full capacity answers 429 busy before its transaction, and the member stays", async () => {
    const { dm, player, campaign } = await table();
    const capacity = liveOf(app).holds.capacity;
    const taken: Array<NonNullable<ReturnType<typeof capacity.take>>> = [];
    for (let part = capacity.take(1, "others"); part !== null; part = capacity.take(1, "others")) taken.push(part);
    try {
      const res = await call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false } });
      assert.deepEqual(res, { status: 429, error: "busy" });
      assert.equal((await owner.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [campaign, player.account])).rowCount, 1);
    } finally {
      for (const part of taken) capacity.give(part, 1);
    }
    noHoldTaken(campaign, dm.account);
  });

  test("a removal and a trash that find no free connection once their hold starts answer 429 busy, their short reads having only read", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    // A session's first request slides its expiry, a write, after which a full pool answers 500 as it must, so this one goes first.
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/pages/${page}`, dm, { boundTo: randomUUID() })).status, 409);
    const release = await stall(campaign);
    const removal = call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false } });
    const trash = call("DELETE", `/api/campaigns/${campaign}/pages/${page}`, dm);
    assert.ok(await pending(removal), "the removal waits for the executor");
    assert.ok(await pending(trash), "the trash waits for the executor");
    const taken = await Promise.all(Array.from({ length: pool.options.max ?? 10 }, () => pool.connect()));
    // The test's pool waits for a connection without end, and the server's gives up after 5 seconds, so this one gives up sooner.
    const wait = pool.options.connectionTimeoutMillis;
    pool.options.connectionTimeoutMillis = 300;
    try {
      release();
      assert.deepEqual(await within(removal, "the removal"), { status: 429, error: "busy" });
      assert.deepEqual(await within(trash, "the trash"), { status: 429, error: "busy" });
    } finally {
      pool.options.connectionTimeoutMillis = wait;
      for (const client of taken) client.release();
    }
    assert.equal((await owner.query("select 1 from campaign_members where campaign_id = $1 and account_id = $2", [campaign, player.account])).rowCount, 1);
    assert.equal((await owner.query("select 1 from pages where id = $1 and trashed_at is null", [page])).rowCount, 1);
  });

  test("a Viewer's trash and a Player's removal are refused by the short read, with no hold", async () => {
    const { dm, player, viewer, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    await stall(campaign);
    assert.deepEqual(await within(call("DELETE", `/api/campaigns/${campaign}/pages/${page}`, viewer), "the Viewer's refusal"), { status: 403, error: "read_only" });
    noHoldTaken(campaign, viewer.account);
    assert.deepEqual(await within(call("DELETE", `/api/campaigns/${campaign}/members/${dm.account}`, player, { body: { endSharedInvites: false } }), "the Player's refusal"), { status: 403, error: "dm_only" });
    noHoldTaken(campaign, player.account);
  });
});

describe("a hold's COMMIT whose answer was lost", () => {
  test("is settled as committed before the recheck, which closes the removed member's socket", async () => {
    const { dm, player, campaign } = await table();
    const [dmSocket, playerSocket] = [await socket(dm, campaign), await socket(player, campaign)];
    const before = log.entries().length;
    loseCommit = "landed";
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false } })).status, 500);
    await endedNow(playerSocket);
    await stillOpen(dmSocket);
    const settled = log.entries().slice(before).find((e) => e.msg === "commit settled");
    assert.equal(settled?.outcome, "committed");
    assert.equal(settled?.campaignId, campaign);
  });

  test("whose outcome stays unknown closes every socket of the campaign, which may then connect again", async () => {
    const { dm, player, viewer, campaign } = await table();
    const sockets = [await socket(dm, campaign), await socket(player, campaign), await socket(viewer, campaign)];
    const before = log.entries().length;
    loseCommit = "unsent";
    settleBlind = true;
    assert.equal((await call("POST", `/api/campaigns/${campaign}/archive`, dm)).status, 500);
    settleBlind = false;
    for (const s of sockets) await endedNow(s);
    const lines = log.entries().slice(before);
    assert.equal(lines.find((e) => e.msg === "commit settled")?.outcome, "unknown");
    assert.ok(lines.some((e) => e.msg === "sockets closed for a commit whose outcome is unknown" && e.campaignId === campaign));
    // The archive never committed, and every member is one still.
    assert.equal((await owner.query("select 1 from campaigns where id = $1 and archived_at is null", [campaign])).rowCount, 1);
    await stillOpen(await socket(player, campaign));
  });

  test("that lands after the hold answered is rechecked once it lands, closing a socket that connected meanwhile, whose opens answer busy until then", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const first = await socket(player, campaign);
    const before = log.entries().length;
    loseCommit = "late";
    settleBlind = true;
    assert.equal((await call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm, { body: { endSharedInvites: false } })).status, 500);
    settleBlind = false;
    await endedNow(first);
    // Until the removal lands the player is a member still, and connects again, but opens nothing while a campaign hold's
    // write is followed, since the open would join on what the write may have changed (D-261225-2).
    const again = await socket(player, campaign);
    await stillOpen(again);
    const answer = await answerTo(again, again.open(page));
    assert.deepEqual([answer.t, answer.why, answer.retry], ["closed", "busy", BUSY_RETRY_S]);
    await kept!.land();
    kept = null;
    // The follow's line before the close, which the timed check could otherwise bring first.
    await until("the follow reads the removal final", () => log.entries().slice(before).some((e) => e.msg === "commit settled" && e.late === true));
    await endedNow(again);
    const late = log.entries().slice(before).filter((e) => e.msg === "commit settled" && e.late === true);
    assert.deepEqual(
      late.map((e) => [e.campaignId, e.outcome]),
      [[campaign, "committed"]],
    );
  });
});

describe("a page hold whose outcome a settle left unknown", () => {
  /** The page's audience changed by its DM, the COMMIT kept back so the settle answers unknown and the follow waits on it. */
  async function lostAudience(dm: TestSession, campaign: string, page: string, audience: string): Promise<void> {
    loseCommit = "late";
    settleBlind = true;
    const res = await call("POST", `/api/campaigns/${campaign}/pages/${page}/audience`, dm, { body: { audience } });
    settleBlind = false;
    assert.equal(res.status, 500);
  }

  /** Waits for the follow's last write to read final, the moment the follow ends. */
  async function followed(campaign: string, from: number, outcome: string): Promise<void> {
    await until("the follow reads the write final", () => log.entries().slice(from).some((e) => e.msg === "commit settled" && e.late === true && e.campaignId === campaign));
    const late = log.entries().slice(from).filter((e) => e.msg === "commit settled" && e.late === true);
    assert.deepEqual(late.map((e) => e.outcome), [outcome]);
  }

  /** Opens the page and answers how its answer reads, `opened` or the close's reason. */
  async function reopen(s: TestSocket, page: string): Promise<string> {
    const msg = await answerTo(s, s.open(page));
    assert.equal(msg.page, page);
    return msg.t === "opened" ? "opened" : `closed ${String(msg.why)}`;
  }

  test("answers each open busy while the follow waits, then gone to the Player who lost the page and opened to the DM, never the state before it landed", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const [dmSocket, playerSocket] = [await socket(dm, campaign), await socket(player, campaign)];
    for (const s of [dmSocket, playerSocket]) assert.equal(await reopen(s, page), "opened");
    const before = log.entries().length;
    await lostAudience(dm, campaign, page, "dms");
    for (const s of [dmSocket, playerSocket]) assert.deepEqual(await within(s.next("closed"), "the drop"), { t: "closed", page, o: 1, why: "busy", retry: BUSY_RETRY_S });
    // The removal waits uncommitted, so a read finds the page as it was, and a join would hand the Player what it may lose.
    for (const s of [playerSocket, dmSocket]) assert.equal(await reopen(s, page), "closed busy");
    assert.equal(await reopen(playerSocket, page), "closed busy");
    await kept!.land();
    kept = null;
    await followed(campaign, before, "committed");
    assert.equal(await reopen(playerSocket, page), "closed gone");
    assert.equal(await reopen(dmSocket, page), "opened");
    assert.equal(playerSocket.messages.filter((m) => m.t === "opened" && m.page === page).length, 1);
  });

  test("whose write is aborted opens the page again for everyone once the follow reads it", async () => {
    const { dm, player, campaign } = await table();
    const page = await insertPage(owner, { campaign, audience: "party" });
    const [dmSocket, playerSocket] = [await socket(dm, campaign), await socket(player, campaign)];
    for (const s of [dmSocket, playerSocket]) assert.equal(await reopen(s, page), "opened");
    const before = log.entries().length;
    await lostAudience(dm, campaign, page, "dms");
    for (const s of [dmSocket, playerSocket]) assert.equal((await within(s.next("closed"), "the drop")).why, "busy");
    assert.equal(await reopen(playerSocket, page), "closed busy");
    kept!.drop();
    kept = null;
    await followed(campaign, before, "aborted");
    for (const s of [dmSocket, playerSocket]) assert.equal(await reopen(s, page), "opened");
  });

  test("of two hidden pages left unknown shows on no other page: a Player opens a page it reads while both are followed", async () => {
    const { dm, player, campaign } = await table();
    const [first, second] = [await insertPage(owner, { campaign }), await insertPage(owner, { campaign })];
    const shown = await insertPage(owner, { campaign, audience: "party" });
    const playerSocket = await socket(player, campaign);
    // Trashes, which touch no row but their page's, so the second write never waits on the first's open transaction.
    const lostTrash = async (page: string) => {
      loseCommit = "late";
      settleBlind = true;
      const res = await within(call("DELETE", `/api/campaigns/${campaign}/pages/${page}`, dm), "the trash's answer", 15_000);
      settleBlind = false;
      assert.equal(res.status, 500);
    };
    await lostTrash(first);
    // Each kept COMMIT holds its own connection, which this test lands or drops, as afterEach does for the last.
    const firstKept = kept!;
    kept = null;
    try {
      await lostTrash(second);
      assert.equal(await reopen(playerSocket, shown), "opened");
      assert.deepEqual([await reopen(playerSocket, first), await reopen(playerSocket, second)], ["closed gone", "closed gone"]);
    } finally {
      firstKept.drop();
    }
  });

  test("answers a Player's open of a page it may not read as it answers a missing one, queued behind the settle and while the follow waits", async () => {
    const { dm, player, campaign } = await table();
    const hidden = await insertPage(owner, { campaign });
    const missing = randomUUID();
    const dmSocket = await socket(dm, campaign);
    const playerSocket = await socket(player, campaign);
    assert.equal(await reopen(dmSocket, hidden), "opened");
    // The settle holds the executor until its clock goes blind, so both opens queue behind it, with the DM's subscription to drop.
    loseCommit = "late";
    const res = call("POST", `/api/campaigns/${campaign}/pages/${hidden}/audience`, dm, { body: { audience: "party" } });
    await until("the COMMIT is kept back", () => kept !== null);
    const answers = [playerSocket.open(hidden), playerSocket.open(missing)];
    await until("both opens wait", () => liveOf(app).executors.of(campaign).waiting(player.account).tasks === 2);
    blindClock = Date.now();
    settleBlind = true;
    assert.equal((await res).status, 500);
    settleBlind = false;
    const queued = await Promise.all(answers.map((o) => answerTo(playerSocket, o)));
    assert.deepEqual(queued.map((m) => [m.page, m.t, m.why]), [
      [hidden, "closed", "gone"],
      [missing, "closed", "gone"],
    ]);
    assert.equal((await within(dmSocket.next("closed"), "the drop")).why, "busy");
    assert.deepEqual([await reopen(playerSocket, hidden), await reopen(playerSocket, missing)], ["closed gone", "closed gone"]);
    // With access the same open answers busy, which the Player above never met.
    assert.equal(await reopen(dmSocket, hidden), "closed busy");
    kept!.drop();
    kept = null;
  });
});

describe("the 60-second check", () => {
  test("runs on its own timer and closes a session ended where no hook hears it", async () => {
    const { dm, player, campaign } = await table();
    const [dmSocket, playerSocket] = [await socket(dm, campaign), await socket(player, campaign)];
    // As the admin command's process commits it, with no listener here.
    await owner.query("delete from auth_sessions where id = $1", [player.id]);
    await endedNow(playerSocket);
    await stillOpen(dmSocket);
  });

  test("waits its turn behind a hold, and runs once however many periods pass", async () => {
    const { dm, campaign } = await table();
    await socket(dm, campaign);
    const release = await stall(campaign);
    await new Promise((resolve) => setTimeout(resolve, CHECK_TEST_MS * 3));
    assert.deepEqual(liveOf(app).executors.find(campaign)?.waiting(SYSTEM), { tasks: 1, bytes: 0 }, "one check waits, not three");
    release();
    await until("the check ran", () => liveOf(app).executors.find(campaign)?.waiting(SYSTEM).tasks === 0);
  });
});
