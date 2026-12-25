import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import fc from "fast-check";
import WebSocket from "ws";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { runSettings } from "#core/testing/property.ts";
import { CLOSE, livePath } from "#shared/live/limits.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { buildApp } from "../app.ts";
import { endSessions } from "../auth/sessions.ts";
import { asOneRequest, workDoneInRequest, withTx } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { insertSession, liveConfig, openSocket, ORIGIN, rawUpgrade, refusedUpgrade, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { accountWithPassword, freshIp, linkToken, mailSettled, ownerPool, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * Sessions and members (docs/design/m5-coediting.md, section 5.9, section
 * 12's Sessions and members row, D-261222-14): each way a session ends
 * closes its sockets `4001` right after its commit, and each change of
 * membership reads every seat of its campaign again in its hold's
 * recheck, those still upgrading included, closing the sockets of one who
 * is no member any more and keeping a changed role's open. A sign-out
 * committed while an upgrade reads the session still keeps the socket
 * from serving. A change no hook here reaches, as the admin command's in
 * its own process or a session's end by time, closes its sockets at the
 * campaign's 60-second check (server/live/rechecks.ts). Previews come with
 * live previews.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";
const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";
const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
let transport: FakeTransport;
const log = new LogCapture();
const hasher = new TestHasher();

/**
 * The test pauses a read of the session it names here: the `at`th since it
 * set this (the upgrade's last read when not given), until it resolves
 * `resume`. With `afterQuery`, the read runs first and its answer is held.
 * With `fail`, the read fails at once instead, as a lost connection would.
 */
let pauseRead: { session: string; at?: number; afterQuery?: boolean; fail?: boolean; reached: () => void; resume: Promise<void> } | null = null;
/** Per session, the transactions that read it while a pause named it and have since ended. */
const readsEnded = new Map<string, number>();
/**
 * Lets go of every read a pause still holds once its test ends. A test that
 * fails before it resumes a pause would otherwise keep that read's client
 * out of the pool for good, and `pool.end()` after the file would wait on
 * it without end.
 */
let letGo: () => void = () => undefined;
let lettingGo = new Promise<void>((resolve) => (letGo = resolve));
/** Every connection the app's server took, so those a failed test left open end with it. */
const connections = new Set<Socket>();

/**
 * The app's pool, whose clients hold a named session's read, the upgrade's
 * second one after its seat is taken or a recheck's, until the test lets
 * it go.
 */
function pausing(inner: pg.Pool): pg.Pool {
  // Counted for each pause, so one session can be paused at its first read more than once.
  const reads = new WeakMap<NonNullable<typeof pauseRead>, number>();
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop !== "connect") return Reflect.get(target, prop, receiver);
      return (...args: unknown[]) => {
        // pg's own query() connects with a callback: that path is left as it is.
        if (args.length > 0) return (target.connect as (...a: unknown[]) => unknown)(...args);
        return wrapped();
      };
      async function wrapped() {
        const client = await target.connect();
        let readOf: string | null = null;
        return new Proxy(client, {
          get(c, p, r) {
            if (p === "release") {
              return (...args: unknown[]) => {
                if (readOf !== null) readsEnded.set(readOf, (readsEnded.get(readOf) ?? 0) + 1);
                readOf = null;
                return (c.release as (...a: unknown[]) => unknown).apply(c, args);
              };
            }
            if (p !== "query") return Reflect.get(c, p, r);
            return async (...args: unknown[]) => {
              const [text, values] = args as [string, unknown[] | undefined];
              const pause = pauseRead;
              // This test's own, taken with its pause: read after the query below, it could be the next test's.
              const testEnds = lettingGo;
              if (!pause || typeof text !== "string" || !text.includes("from auth_sessions where id = $3") || values?.[2] !== pause.session) {
                return (c.query as (...a: unknown[]) => unknown).apply(c, args);
              }
              readOf = pause.session;
              const n = (reads.get(pause) ?? 0) + 1;
              reads.set(pause, n);
              const held = n === (pause.at ?? 2);
              if (held && pause.fail) {
                pause.reached();
                throw new Error("the test failed this read");
              }
              if (held && !pause.afterQuery) {
                pause.reached();
                await Promise.race([pause.resume, testEnds]);
              }
              const answer = await (c.query as (...a: unknown[]) => unknown).apply(c, args);
              if (held && pause.afterQuery) {
                pause.reached();
                await Promise.race([pause.resume, testEnds]);
              }
              return answer;
            };
          },
        });
      }
    },
  });
}

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  transport = new FakeTransport();
  transport.auto = true;
  app = await buildApp({ config: liveConfig(db.url, { DEV_MAIL_DIR: "unused-with-a-test-transport" }), pool: pausing(pool), log, dist: null, hasher, transport });
  app.server.on("connection", (c: Socket) => {
    connections.add(c);
    c.once("close", () => connections.delete(c));
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  // A read whose afterQuery was still running in the last afterEach may have been held again since.
  pauseRead = null;
  letGo();
  for (const c of connections) c.destroy();
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

// A test that failed midway leaves nothing for the next one, or for the file's end: its pause and the reads it
// holds, and every connection still open, sockets included, whose seats and HTTP class the next test counts.
afterEach(async () => {
  pauseRead = null;
  letGo();
  lettingGo = new Promise<void>((resolve) => (letGo = resolve));
  for (const c of connections) c.destroy();
  await until("every connection ended", () => connections.size === 0);
  await until("every seat freed", () => liveOf(app).registry.total === 0 && liveOf(app).sockets.size === 0);
  await mailSettled(app);
});

type Person = { account: string; email: string; session: TestSession };

/** An account with a password and a confirmed address, signed in through the route, so its cookie is the server's own. */
async function person(): Promise<Person> {
  const email = `live-${randomUUID().slice(0, 8)}@example.com`;
  const account = await accountWithPassword(owner, hasher, { email, password: PASSWORD });
  await owner.query("update users set email_confirmed_at = now() where id = $1", [account]);
  return { account, email, session: await signIn(email) };
}

async function signIn(email: string, cookie?: string): Promise<TestSession> {
  const res = await app.inject({ method: "POST", url: "/api/sign-in", headers: { ...SAME_ORIGIN, "cf-connecting-ip": freshIp(), ...(cookie ? { cookie } : {}) }, payload: JSON.stringify({ email, password: PASSWORD }) });
  assert.equal(res.statusCode, 200, res.body);
  const token = res.cookies.find((c) => c.name === "hoard")!.value;
  const me = await app.inject({ method: "GET", url: "/api/account", headers: { cookie: `hoard=${token}` } });
  const { sessionId, account } = me.json() as { sessionId: string; account: { id: string } };
  return { id: sessionId, account: account.id, token, cookie: `hoard=${token}` };
}

async function socket(session: TestSession, campaign: string): Promise<TestSocket> {
  const s = await openSocket({ port, campaign, cookie: session.cookie, headers: { "cf-connecting-ip": freshIp() } });
  await s.hello(session);
  return s;
}

async function call(method: "POST" | "DELETE", url: string, session: TestSession, body: unknown = {}): Promise<number> {
  // Named as a screen names it, since each route here but the sign-out answers 409 session_changed to a request that
  // names no session (D-261202-34).
  const res = await app.inject({ method, url, headers: { ...SAME_ORIGIN, cookie: session.cookie, [PAGE_SESSION_HEADER]: session.id }, payload: JSON.stringify(body) });
  return res.statusCode;
}

/** Closed 4001, as the hook does right after the commit. */
async function endedNow(s: TestSocket): Promise<void> {
  assert.equal((await within(s.closed, "the socket's close")).code, CLOSE.ended);
}

/** `promise`, or a failure naming `what` after `ms`, so a close that never comes fails its test instead of holding the file open. */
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

/** Still open, and still answering. */
async function stillOpen(s: TestSocket): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(s.ws.readyState, WebSocket.OPEN);
  s.send({ t: "ping" });
  await s.next("pong");
}

describe("a session that ends closes its sockets right after its commit", () => {
  test("sign-out closes that session's sockets, and the account's other devices keep theirs", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const other = await signIn(p.email);
    const [a, b, c] = [await socket(p.session, campaign), await socket(p.session, campaign), await socket(other, campaign)];
    assert.equal(await call("DELETE", "/api/session", p.session), 204);
    await endedNow(a);
    await endedNow(b);
    await stillOpen(c);
    c.ws.close();
  });

  test("a sign-out that ends the session its browser's trip to the sign-in provider made closes that session's sockets too", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    // The session a finish made for this browser, whose cookie may still have been on its way, as the trip's row names it.
    const made = await signIn(p.email);
    const other = await signIn(p.email);
    const trip = randomToken();
    await owner.query("insert into sso_flows (token_hash, kind, taken, made_session) values ($1, 'sign_in', true, $2)", [sha256(trip), made.id]);
    const [mine, tripped, theirs] = [await socket(p.session, campaign), await socket(made, campaign), await socket(other, campaign)];
    const out = await app.inject({ method: "DELETE", url: "/api/session", headers: { ...SAME_ORIGIN, cookie: `${p.session.cookie}; hoard-sso=${trip}` }, payload: "{}" });
    assert.equal(out.statusCode, 204);
    await endedNow(mine);
    await endedNow(tripped);
    await stillOpen(theirs);
    theirs.ws.close();
  });

  test("signing out other devices closes theirs and keeps this one's", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const other = await signIn(p.email);
    const [mine, theirs] = [await socket(p.session, campaign), await socket(other, campaign)];
    assert.equal(await call("POST", "/api/sessions/sign-out-others", p.session), 204);
    await endedNow(theirs);
    await stillOpen(mine);
    mine.ws.close();
  });

  test("a session replaced at sign-in, the planted cookie's, and one evicted past the 50 an account keeps, close theirs", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const planted = await socket(p.session, campaign);
    await signIn(p.email, p.session.cookie);
    await endedNow(planted);

    const q = await person();
    const qCampaign = await seedCampaign(owner, [[q.account, "dm"]]);
    const oldest = await insertSession(owner, q.account);
    await owner.query("update auth_sessions set last_seen_at = now() - interval '30 days' where id = $1", [oldest.id]);
    const evicted = await socket(oldest, qCampaign);
    await owner.query("update auth_sessions set last_seen_at = now() - interval '30 days' where id = $1", [oldest.id]);
    for (let i = 0; i < 48; i++) await insertSession(owner, q.account);
    await signIn(q.email);
    await endedNow(evicted);
  });

  test("a password change and an email change close the other devices' sockets", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    let other = await signIn(p.email);
    let [mine, theirs] = [await socket(p.session, campaign), await socket(other, campaign)];
    assert.equal(await call("POST", "/api/account/password", p.session, { password: PASSWORD, newPassword: NEW_PASSWORD }), 200);
    await endedNow(theirs);
    mine.ws.close();
    await mine.closed;

    const q = await person();
    const qCampaign = await seedCampaign(owner, [[q.account, "dm"]]);
    other = await signIn(q.email);
    [mine, theirs] = [await socket(q.session, qCampaign), await socket(other, qCampaign)];
    const to = `moved-${randomUUID().slice(0, 8)}@example.com`;
    assert.equal(await call("POST", "/api/account/email", q.session, { password: PASSWORD, email: to }), 202);
    await mailSettled(app);
    // On a server with email the address changes once its link is followed, which ends the other sessions.
    const token = linkToken(transport.sent.filter((m) => m.to === to).at(-1), "/confirm", "change");
    const confirmed = await app.inject({ method: "POST", url: "/api/email/confirm", headers: { ...SAME_ORIGIN, "cf-connecting-ip": freshIp() }, payload: JSON.stringify({ token }) });
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    await endedNow(theirs);
    await stillOpen(mine);
    mine.ws.close();
  });

  test("the admin's sign-out, run in this process, closes every socket of the account", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const s = await socket(p.session, campaign);
    await withTx(owner, (tx) => endSessions(tx, p.account, { all: true }, "admin", { info: () => undefined }));
    await endedNow(s);
  });

  test("deleting the account closes every socket of it", async () => {
    const p = await person();
    const dm = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [p.account, "player"],
    ]);
    const other = await signIn(p.email);
    const [a, b, kept] = [await socket(p.session, campaign), await socket(other, campaign), await socket(dm.session, campaign)];
    assert.equal(await call("DELETE", "/api/account", p.session, { password: PASSWORD }), 204);
    await endedNow(a);
    await endedNow(b);
    await stillOpen(kept);
    kept.ws.close();
  });

  test("a sign-out committed while an upgrade reads the session after taking its seat keeps the socket from serving", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    pauseRead = { session: p.session.id, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const upgrade = refusedUpgrade({ port, campaign, cookie: p.session.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await within(atRead, "the paused read");
    assert.equal(liveOf(app).registry.sessionCount(p.session.id), 1, "the seat is taken before the last read");
    assert.equal(await call("DELETE", "/api/session", p.session), 204);
    resume();
    assert.deepEqual(await upgrade, { status: 401, error: "no_session" });
    pauseRead = null;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(p.session.id) === 0);
  });

  test("a membership gone while an upgrade reads it after taking its seat answers 404, with no socket opened", async () => {
    const dm = await person();
    const p = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [p.account, "player"],
    ]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    pauseRead = { session: p.session.id, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const upgrade = refusedUpgrade({ port, campaign, cookie: p.session.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await within(atRead, "the paused read");
    // Made as the owner, so no change of membership is announced: the last read alone must find it.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, p.account]);
    resume();
    assert.deepEqual(await upgrade, { status: 404, error: "not_found" });
    pauseRead = null;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(p.session.id) === 0);
  });
});

describe("a password change gives the session a new token, and the old one's sockets end", () => {
  /** The password change through the route, answering the new cookie. */
  async function changePassword(p: Person): Promise<TestSession> {
    const res = await app.inject({ method: "POST", url: "/api/account/password", headers: { ...SAME_ORIGIN, cookie: p.session.cookie, [PAGE_SESSION_HEADER]: p.session.id }, payload: JSON.stringify({ password: PASSWORD, newPassword: NEW_PASSWORD }) });
    assert.equal(res.statusCode, 200, res.body);
    const token = res.cookies.find((c) => c.name === "hoard")!.value;
    return { ...p.session, token, cookie: `hoard=${token}` };
  }

  test("a rotation before the upgrade: the old cookie is refused 401 and the new one opens", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const renewed = await changePassword(p);
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: p.session.cookie, headers: { "cf-connecting-ip": freshIp() } }), { status: 401, error: "no_session" });
    const s = await socket(renewed, campaign);
    await stillOpen(s);
    s.ws.close();
    await s.closed;
  });

  test("a rotation between the upgrade's reads: the last read compares the token itself and refuses the old cookie", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    pauseRead = { session: p.session.id, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const upgrade = refusedUpgrade({ port, campaign, cookie: p.session.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await within(atRead, "the paused read");
    // As the owner, so no hook ends the seat: the last read alone must see the new token.
    await owner.query("update auth_sessions set token_hash = $2 where id = $1", [p.session.id, Buffer.alloc(32, 7)]);
    resume();
    assert.deepEqual(await upgrade, { status: 401, error: "no_session" });
    pauseRead = null;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(p.session.id) === 0);
  });

  test("a rotation after the socket opened: it closes 4001 once the reply with the new cookie is sent, and the new cookie opens again", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const old = await socket(p.session, campaign);
    const renewed = await changePassword(p);
    await endedNow(old);
    const s = await socket(renewed, campaign);
    await stillOpen(s);
    s.ws.close();
    await s.closed;
  });

  test("a password change whose connection is lost while its check runs still closes the old token's sockets once it commits", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const old = await socket(p.session, campaign);
    let release = (): void => undefined;
    hasher.hold = new Promise<void>((resolve) => (release = resolve));
    const verifies = hasher.verifies;
    const body = JSON.stringify({ password: PASSWORD, newPassword: NEW_PASSWORD });
    const lost = http.request({ host: "127.0.0.1", port, method: "POST", path: "/api/account/password", headers: { ...SAME_ORIGIN, origin: ORIGIN, "cf-connecting-ip": freshIp(), cookie: p.session.cookie, [PAGE_SESSION_HEADER]: p.session.id, "content-length": Buffer.byteLength(body) } });
    lost.on("error", () => undefined);
    lost.end(body);
    try {
      await until("the current password's check", () => hasher.verifies > verifies);
      lost.destroy();
      // The reply closes while the check still runs, so its close has come and gone before the commit.
      await new Promise((resolve) => setTimeout(resolve, 200));
    } finally {
      hasher.hold = null;
      release();
    }
    await endedNow(old);
  });

  test("a password change that rolls back tells nobody, and the old token's sockets stay", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    const old = await socket(p.session, campaign);
    let release = (): void => undefined;
    hasher.hold = new Promise<void>((resolve) => (release = resolve));
    const verifies = hasher.verifies;
    const answer = call("POST", "/api/account/password", p.session, { password: PASSWORD, newPassword: NEW_PASSWORD });
    try {
      await until("the current password's check", () => hasher.verifies > verifies);
      // Another change commits first, so this one's transaction refuses its stale check and rolls back.
      await owner.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [p.account]);
    } finally {
      hasher.hold = null;
      release();
    }
    assert.equal(await answer, 403);
    await stillOpen(old);
    old.ws.close();
  });
});

describe("a change of membership reads every seat of the campaign again", () => {
  async function party() {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    return { dm, player, campaign, dmSocket: await socket(dm.session, campaign), playerSocket: await socket(player.session, campaign) };
  }

  test("the 60-second check marks no work done in the request whose context runs it", async () => {
    // A check runs in the async context of whatever request started the executor's turn, so a read there that marked work done would turn that request's later `429 busy` into a 500.
    const { campaign, dmSocket, playerSocket } = await party();
    const done = await asOneRequest(async () => {
      await liveOf(app).rechecks.checkNow(campaign);
      return workDoneInRequest();
    });
    assert.equal(done, false);
    for (const s of [dmSocket, playerSocket]) await stillOpen(s);
    dmSocket.ws.close();
    playerSocket.ws.close();
  });

  test("a removal closes the removed member's sockets 4001, and no one else's", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    assert.equal(await call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm.session, { endSharedInvites: true }), 204);
    await endedNow(playerSocket);
    await stillOpen(dmSocket);
    dmSocket.ws.close();
  });

  test("a leave closes the leaver's sockets", async () => {
    const { player, campaign, dmSocket, playerSocket } = await party();
    assert.equal(await call("POST", `/api/campaigns/${campaign}/leave`, player.session, {}), 204);
    await endedNow(playerSocket);
    await stillOpen(dmSocket);
    dmSocket.ws.close();
  });

  test("a handover closes the leaver's and keeps the new DM's open, with its role read again", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    assert.equal(await call("POST", `/api/campaigns/${campaign}/leave`, dm.session, { handTo: player.account }), 204);
    await endedNow(dmSocket);
    await stillOpen(playerSocket);
    await until("the new DM's role", () => [...liveOf(app).sockets].some((s) => s.account === player.account && s.role === "dm"));
    playerSocket.ws.close();
  });

  test("a role change keeps the socket open and reads its role again", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    assert.equal(await call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm.session, { role: "viewer" }), 200);
    await until("the role", () => [...liveOf(app).sockets].some((s) => s.account === player.account && s.role === "viewer"));
    await stillOpen(playerSocket);
    for (const s of [dmSocket, playerSocket]) s.ws.close();
  });

  test("one campaign's rechecks run one at a time on its executor, so the last applied holds the latest role", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    // The first change's recheck reads its role, then holds that answer, and its route with it, while the second change is sent.
    pauseRead = { session: player.session.id, at: 1, afterQuery: true, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const role = (to: string) => call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm.session, { role: to });
    const first = role("viewer");
    await within(atRead, "the paused read");
    const second = role("player");
    // The second change waits for the first's hold, its recheck included, so its own read comes after.
    await until("a second recheck's read", () => (readsEnded.get(player.session.id) ?? 0) >= 1, 300).catch(() => undefined);
    assert.equal(readsEnded.get(player.session.id) ?? 0, 0, "nothing read before the first recheck applied");
    resume();
    assert.deepEqual([await first, await second], [200, 200]);
    assert.equal(readsEnded.get(player.session.id), 2);
    pauseRead = null;
    assert.deepEqual(
      [...liveOf(app).sockets].filter((s) => s.account === player.account).map((s) => s.role),
      ["player"],
    );
    await stillOpen(playerSocket);
    for (const s of [dmSocket, playerSocket]) s.ws.close();
  });

  test("an admission's read that answers after a newer recheck never replaces the recheck's role", async () => {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    // The upgrade's last read runs, reading `player`, and its answer is held while the role changes and its recheck applies.
    pauseRead = { session: player.session.id, afterQuery: true, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const opening = socket(player.session, campaign);
    await within(atRead, "the paused read");
    const ended = readsEnded.get(player.session.id) ?? 0;
    assert.equal(await call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm.session, { role: "viewer" }), 200);
    await until("the recheck's read", () => (readsEnded.get(player.session.id) ?? 0) > ended);
    await new Promise((resolve) => setImmediate(resolve));
    resume();
    const s = await opening;
    pauseRead = null;
    assert.deepEqual(
      [...liveOf(app).sockets].filter((x) => x.account === player.account).map((x) => x.role),
      ["viewer"],
    );
    s.ws.close();
    await s.closed;
  });

  test("a removal ends the seat of an upgrade past its last read and not yet open, which is then refused 401", async () => {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    // The upgrade's last read runs, reading a member, and its answer is held while the removal commits and answers.
    pauseRead = { session: player.session.id, afterQuery: true, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const upgrade = refusedUpgrade({ port, campaign, cookie: player.session.cookie, headers: { "cf-connecting-ip": freshIp() } });
    await within(atRead, "the paused read");
    const [seat] = liveOf(app).registry.seatsOf(campaign);
    assert.equal(await call("DELETE", `/api/campaigns/${campaign}/members/${player.account}`, dm.session, { endSharedInvites: false }), 204);
    assert.equal(seat?.ended, true, "the hold's recheck ended the waiting seat before the route answered");
    resume();
    assert.deepEqual(await upgrade, { status: 401, error: "no_session" });
    pauseRead = null;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(player.session.id) === 0);
  });

  test("a recheck whose read fails ends every seat it was reading, the campaign's, logs the failure, and each member connects again", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    const other = await party();
    let reached!: () => void;
    const failed = new Promise<void>((resolve) => (reached = resolve));
    pauseRead = { session: player.session.id, at: 1, fail: true, reached, resume: Promise.resolve() };
    assert.equal(await call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm.session, { role: "viewer" }), 200);
    await failed;
    // The hold's recheck reads every seat of the campaign, so its failure ends the DM's too, as none may keep access the write may have taken.
    await endedNow(playerSocket);
    await endedNow(dmSocket);
    pauseRead = null;
    assert.ok(log.entries().some((e) => e.msg === "membership recheck failed" && e.campaignId === campaign));
    await stillOpen(other.dmSocket);
    // A member who still is one connects again.
    const again = [await socket(player.session, campaign), await socket(dm.session, campaign)];
    for (const s of again) await stillOpen(s);
    for (const s of [...again, other.dmSocket, other.playerSocket]) s.ws.close();
  });

  test("an archive keeps every socket open", async () => {
    const { dm, campaign, dmSocket, playerSocket } = await party();
    assert.equal(await call("POST", `/api/campaigns/${campaign}/archive`, dm.session, {}), 200);
    await stillOpen(dmSocket);
    await stillOpen(playerSocket);
    for (const s of [dmSocket, playerSocket]) s.ws.close();
  });

  test("a campaign deleted closes every socket in it", async () => {
    const { dm, campaign, dmSocket, playerSocket } = await party();
    const { rows } = await owner.query<{ name: string }>("select name from campaigns where id = $1", [campaign]);
    assert.equal(await call("DELETE", `/api/campaigns/${campaign}`, dm.session, { name: rows[0]!.name }), 204);
    await endedNow(dmSocket);
    await endedNow(playerSocket);
  });
});

describe("the 60-second check catches a change no hook reaches", () => {
  test("a session ended by time, and one the admin command signed out in its own process, close at the check", async () => {
    const p = await person();
    const q = await person();
    const campaign = await seedCampaign(owner, [
      [p.account, "dm"],
      [q.account, "player"],
    ]);
    const [expired, signedOut, kept] = [await socket(p.session, campaign), await socket(q.session, campaign), await socket(await signIn(p.email), campaign)];
    await owner.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [p.session.id]);
    // The admin command's sign-out, as its own process commits it: no listener here hears it.
    await owner.query("delete from auth_sessions where id = $1", [q.session.id]);
    await stillOpen(expired);
    await liveOf(app).rechecks.checkNow(campaign);
    await endedNow(expired);
    await endedNow(signedOut);
    await stillOpen(kept);
    kept.ws.close();
  });

  test("a campaign and a membership the admin command deleted close their sockets at the check", async () => {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    const other = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    const [dmSocket, playerSocket, elsewhere] = [await socket(dm.session, campaign), await socket(player.session, campaign), await socket(dm.session, other)];
    await owner.query("delete from campaigns where id = $1", [campaign]);
    await liveOf(app).rechecks.checkNow(campaign);
    await endedNow(dmSocket);
    await endedNow(playerSocket);
    const gone = await socket(player.session, other);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [other, player.account]);
    await liveOf(app).rechecks.checkNow(other);
    await endedNow(gone);
    await stillOpen(elsewhere);
    elsewhere.ws.close();
  });

  test("a role changed in SQL is kept on the seat at the check", async () => {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    await socket(player.session, campaign);
    await owner.query("update campaign_members set role = 'viewer' where campaign_id = $1 and account_id = $2", [campaign, player.account]);
    await liveOf(app).rechecks.checkNow(campaign);
    assert.deepEqual(
      [...liveOf(app).sockets].filter((s) => s.account === player.account).map((s) => s.role),
      ["viewer"],
    );
  });
});

describe("a seat goes with its connection, however the upgrade ends", () => {
  /** An upgrade for `p` whose connection is reset while the upgrade's `at`th read of the session waits. */
  async function resetAt(p: Person, campaign: string, at: number): Promise<void> {
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    pauseRead = { session: p.session.id, at, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    // Every earlier connection gone first, so the class's count tells when the server saw this one's reset.
    await until("no other connection in the HTTP class", () => liveOf(app).connections.size === 0);
    const upgrade = await rawUpgrade(port, livePath(campaign), { cookie: p.session.cookie, headers: { "cf-connecting-ip": freshIp() } });
    // A session already ended is refused before either read.
    if ((await Promise.race([atRead.then(() => "read"), upgrade.status.then(() => "answered")])) === "answered") {
      pauseRead = null;
      upgrade.socket.destroy();
      return;
    }
    const ended = readsEnded.get(p.session.id) ?? 0;
    upgrade.socket.resetAndDestroy();
    try {
      await until("the server saw the reset", () => liveOf(app).connections.size === 0);
    } finally {
      resume();
      pauseRead = null;
    }
    // The upgrade goes on past the read it waited in, and takes its seat or not, before any seat is counted.
    await until("the paused read ended", () => (readsEnded.get(p.session.id) ?? 0) > ended);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  /** A plain request of the live route, no upgrade, answered and read, on a connection kept open when `keep`. */
  async function plain(method: "GET" | "HEAD", campaign: string, session: TestSession, keep: boolean): Promise<{ status: number; agent: http.Agent }> {
    const agent = new http.Agent({ keepAlive: keep });
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: livePath(campaign), agent, headers: { cookie: session.cookie, origin: ORIGIN, "cf-connecting-ip": freshIp() } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      req.on("error", reject);
      req.end();
    });
    return { status, agent };
  }

  test("a plain GET or HEAD of the live route, the tab's question, answers 204 and takes no seat, its connection kept open", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    for (const method of ["GET", "HEAD"] as const) {
      const { status, agent } = await plain(method, campaign, p.session, true);
      try {
        assert.equal(status, 204, method);
        assert.equal(liveOf(app).registry.sessionCount(p.session.id), 0, `${method} took no seat`);
      } finally {
        agent.destroy();
      }
    }
  });

  test("a sign-out committed while the question reads the session answers 401", async () => {
    const p = await person();
    const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    // The question's own read, after the cookie's lookup passed.
    pauseRead = { session: p.session.id, at: 1, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    // On a connection that closes after its answer, so the next test finds the HTTP class empty.
    const asked = plain("GET", campaign, p.session, false);
    await within(atRead, "the paused read");
    assert.equal(await call("DELETE", "/api/session", p.session), 204);
    resume();
    const { status, agent } = await asked;
    pauseRead = null;
    agent.destroy();
    assert.equal(status, 401);
  });

  test("a connection reset during either read leaves no seat", async () => {
    for (const at of [1, 2]) {
      const p = await person();
      const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
      await resetAt(p, campaign, at);
      await until(`a reset at read ${at} leaves no seat`, () => liveOf(app).registry.sessionCount(p.session.id) === 0);
      const s = await socket(p.session, campaign);
      s.ws.close();
      await s.closed;
    }
  });

  test("over random orders of opens, resets at each read, plain GETs and a sign-out, no seat is left once every connection closed", async () => {
    const { seed, runs } = runSettings(process.env);
    const step = fc.constantFrom("open", "reset at 1", "reset at 2", "plain GET", "sign-out") as fc.Arbitrary<"open" | "reset at 1" | "reset at 2" | "plain GET" | "sign-out">;
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 5 }), async (steps) => {
        const p = await person();
        const campaign = await seedCampaign(owner, [[p.account, "dm"]]);
        const sockets: TestSocket[] = [];
        for (const what of steps) {
          if (what === "open") {
            try {
              sockets.push(await socket(p.session, campaign));
            } catch {
              // Refused once the session ended: that takes no seat either.
            }
          } else if (what === "reset at 1" || what === "reset at 2") {
            await resetAt(p, campaign, what === "reset at 1" ? 1 : 2);
          } else if (what === "plain GET") {
            await plain("GET", campaign, p.session, false);
          } else {
            await call("DELETE", "/api/session", p.session);
          }
        }
        for (const s of sockets) s.ws.close();
        await Promise.all(sockets.map((s) => s.closed));
        await until("no seat left", () => liveOf(app).registry.sessionCount(p.session.id) === 0);
      }),
      { seed, numRuns: runs ?? 12 },
    );
  });
});
