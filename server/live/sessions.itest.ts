import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, afterEach, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import WebSocket from "ws";
import { CLOSE } from "#shared/live/limits.ts";
import { buildApp } from "../app.ts";
import { endSessions } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { insertSession, liveConfig, openSocket, refusedUpgrade, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { accountWithPassword, freshIp, linkToken, mailSettled, ownerPool, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * Sessions and members (docs/design/m5-coediting.md, section 5.9, section
 * 12's Sessions and members row, D-261222-14): each way a session ends
 * closes its sockets `4001` right after its commit, and each change of
 * membership reads the named members again, closing the sockets of one
 * who is no member any more and keeping a changed role's open. A sign-out
 * committed while an upgrade reads the session still keeps the socket
 * from serving. The admin command's own process, which no hook here
 * reaches, and previews come with the next commit's 60-second check and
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
 */
let pauseRead: { session: string; at?: number; afterQuery?: boolean; reached: () => void; resume: Promise<void> } | null = null;
/** Per session, the transactions that read it while a pause named it and have since ended. */
const readsEnded = new Map<string, number>();

/**
 * The app's pool, whose clients hold a named session's read, the upgrade's
 * second one after its seat is taken or a recheck's, until the test lets
 * it go.
 */
function pausing(inner: pg.Pool): pg.Pool {
  const reads = new Map<string, number>();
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
              if (!pause || typeof text !== "string" || !text.includes("from auth_sessions where id = $3") || values?.[2] !== pause.session) {
                return (c.query as (...a: unknown[]) => unknown).apply(c, args);
              }
              readOf = pause.session;
              const n = (reads.get(pause.session) ?? 0) + 1;
              reads.set(pause.session, n);
              const held = n === (pause.at ?? 2);
              if (held && !pause.afterQuery) {
                pause.reached();
                await pause.resume;
              }
              const answer = await (c.query as (...a: unknown[]) => unknown).apply(c, args);
              if (held && pause.afterQuery) {
                pause.reached();
                await pause.resume;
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
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

afterEach(async () => {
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
  const res = await app.inject({ method, url, headers: { ...SAME_ORIGIN, cookie: session.cookie }, payload: JSON.stringify(body) });
  return res.statusCode;
}

/** Closed 4001, as the hook does right after the commit. */
async function endedNow(s: TestSocket): Promise<void> {
  assert.equal((await s.closed).code, CLOSE.ended);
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
    await atRead;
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
    await atRead;
    // Made as the owner, so no change of membership is announced: the last read alone must find it.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, p.account]);
    resume();
    assert.deepEqual(await upgrade, { status: 404, error: "not_found" });
    pauseRead = null;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(p.session.id) === 0);
  });
});

describe("a change of membership reads the named members again", () => {
  async function party() {
    const dm = await person();
    const player = await person();
    const campaign = await seedCampaign(owner, [
      [dm.account, "dm"],
      [player.account, "player"],
    ]);
    return { dm, player, campaign, dmSocket: await socket(dm.session, campaign), playerSocket: await socket(player.session, campaign) };
  }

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

  test("one campaign's rechecks apply in the order of their commits, so the last applied holds the latest role", async () => {
    const { dm, player, campaign, dmSocket, playerSocket } = await party();
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let resume!: () => void;
    // The first change's recheck reads its role, then holds that answer while the second change commits.
    pauseRead = { session: player.session.id, at: 1, afterQuery: true, reached, resume: new Promise<void>((resolve) => (resume = resolve)) };
    const role = (to: string) => call("POST", `/api/campaigns/${campaign}/members/${player.account}/role`, dm.session, { role: to });
    assert.equal(await role("viewer"), 200);
    await atRead;
    assert.equal(await role("player"), 200);
    // Out of order, the second recheck would read and apply now: give it the time to.
    await until("a second recheck's read", () => (readsEnded.get(player.session.id) ?? 0) >= 1, 300).catch(() => undefined);
    resume();
    await until("both rechecks' reads", () => readsEnded.get(player.session.id) === 2);
    await new Promise((resolve) => setImmediate(resolve));
    pauseRead = null;
    assert.deepEqual(
      [...liveOf(app).sockets].filter((s) => s.account === player.account).map((s) => s.role),
      ["player"],
    );
    await stillOpen(playerSocket);
    for (const s of [dmSocket, playerSocket]) s.ws.close();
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
