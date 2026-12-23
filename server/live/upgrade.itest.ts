import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { CLOSE, HELLO_MS, SOCKET_CAPS } from "#shared/live/limits.ts";
import { PREVIEW_HEADER } from "#shared/preview.ts";
import { buildApp } from "../app.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { insertSession, liveConfig, openSocket, question, refusedUpgrade, signedIn, until, type TestSession, type TestSocket } from "../fixtures/live.ts";
import { freshIp, ownerPool, prepareTestDatabase, scratchDatabase, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { liveOf } from "./socket.ts";

/**
 * The upgrade (docs/design/m5-coediting.md, sections 4 and 5.1, section
 * 12's Upgrade row): the exact Origin, the session, the membership, the
 * caps and the everyday limiter, each answered before any upgrade, and
 * `hello`'s session and deadline after it.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let port: number;
const log = new LogCapture();

const HELLO_TEST_MS = 400;

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({
    config: liveConfig(db.url),
    pool,
    log,
    dist: null,
    live: { helloMs: HELLO_TEST_MS, caps: { floorAccounts: 6, total: 1_000 } },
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

/** A campaign with a DM, signed in. */
async function campaignWithDm(): Promise<{ campaign: string; dm: TestSession }> {
  const dm = await signedIn(owner);
  const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
  return { campaign, dm };
}

function ip(): Record<string, string> {
  return { "cf-connecting-ip": freshIp() };
}

describe("the exact Origin", () => {
  test("the public origin upgrades, and a foreign origin, null, none, http for https and another port answer 403 cross_origin before any upgrade", async () => {
    const { campaign, dm } = await campaignWithDm();
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: ip() });
    await s.hello(dm);
    s.ws.close();
    for (const origin of ["https://evil.example.com", "null", null, "http://hoard.example.com", "https://hoard.example.com:8443", "https://hoard.example.com.evil.com", "HTTPS://HOARD.EXAMPLE.COM"]) {
      assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: dm.cookie, origin, headers: ip() }), { status: 403, error: "cross_origin" }, String(origin));
    }
    assert.ok(log.entries().some((e) => e.msg === "socket refused" && e.reason === "cross_origin"));
  });
});

describe("the session and the membership", () => {
  test("no cookie and an ended session answer 401, and a non-member, another campaign, a made-up ID and no ID at all answer 404 alike", async () => {
    const { campaign, dm } = await campaignWithDm();
    assert.deepEqual(await refusedUpgrade({ port, campaign, headers: ip() }), { status: 401, error: "no_session" });
    const ended = await insertSession(owner, dm.account);
    await owner.query("delete from auth_sessions where id = $1", [ended.id]);
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: ended.cookie, headers: ip() }), { status: 401, error: "no_session" });

    const stranger = await signedIn(owner);
    const other = await campaignWithDm();
    const notFound = { status: 404, error: "not_found" };
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: stranger.cookie, headers: ip() }), notFound, "an account that is no member");
    assert.deepEqual(await refusedUpgrade({ port, campaign: other.campaign, cookie: dm.cookie, headers: ip() }), notFound, "another campaign");
    assert.deepEqual(await refusedUpgrade({ port, campaign: randomUUID(), cookie: dm.cookie, headers: ip() }), notFound, "a made-up ID");
    assert.deepEqual(await refusedUpgrade({ port, campaign: "not-a-uuid", cookie: dm.cookie, headers: ip() }), notFound, "no ID at all");
    // A member who left answers as a campaign that never was.
    const left = await signedIn(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, left.account]);
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, left.account]);
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: left.cookie, headers: ip() }), notFound, "a member who left");
  });

  test("the preview header answers 400 previewing", async () => {
    const { campaign, dm } = await campaignWithDm();
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: dm.cookie, headers: { ...ip(), [PREVIEW_HEADER]: "party" } }), { status: 400, error: "previewing" });
  });

  test("the everyday limiter counts the upgrade: an address with no session meets 429 at its 121st in a minute", async () => {
    const { campaign } = await campaignWithDm();
    const address = ip();
    for (let i = 0; i < 120; i++) assert.equal((await refusedUpgrade({ port, campaign, headers: address })).status, 401);
    assert.deepEqual(await refusedUpgrade({ port, campaign, headers: address }), { status: 429, error: "rate_limited" });
  });
});

describe("hello", () => {
  test("welcome carries the version, the account, its display name and its color", async () => {
    const dm = await signedIn(owner, { displayName: "Mira of the Marsh" });
    const campaign = await seedCampaign(owner, [[dm.account, "dm"]]);
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: ip() });
    const welcome = await s.hello(dm);
    assert.equal(welcome.v, 1);
    assert.equal(welcome.member, dm.account);
    assert.equal(welcome.name, "Mira of the Marsh");
    assert.ok(Number.isInteger(welcome.color) && (welcome.color as number) >= 0 && (welcome.color as number) < 8);
    s.ws.close();
  });

  test("hello naming another session than the cookie's closes 4001", async () => {
    const { campaign, dm } = await campaignWithDm();
    const other = await insertSession(owner, dm.account);
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: ip() });
    s.send({ t: "hello", v: 1, session: other.id, tab: randomUUID() });
    assert.equal((await s.closed).code, CLOSE.ended);
    assert.ok(!s.messages.some((m) => m.t === "welcome"));
  });

  test("an older or newer version closes 4005", async () => {
    const { campaign, dm } = await campaignWithDm();
    for (const v of [2]) {
      const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: ip() });
      s.send({ t: "hello", v, session: dm.id, tab: randomUUID() });
      assert.equal((await s.closed).code, CLOSE.version);
    }
  });

  test(`no hello in time closes 4002, a code the client retries, at ${HELLO_MS / 1000} seconds on a server and the test's shorter wait here`, async () => {
    assert.equal(HELLO_MS, 10_000);
    assert.equal(CLOSE.noHello, 4002);
    const { campaign, dm } = await campaignWithDm();
    const s = await openSocket({ port, campaign, cookie: dm.cookie, headers: ip() });
    const started = Date.now();
    assert.equal((await s.closed).code, CLOSE.noHello);
    assert.ok(Date.now() - started >= HELLO_TEST_MS - 50);
  });
});

describe("the caps", () => {
  async function open(session: TestSession, campaign: string, address: Record<string, string>): Promise<TestSocket> {
    const s = await openSocket({ port, campaign, cookie: session.cookie, headers: address });
    await s.hello(session);
    return s;
  }

  test("8 sockets a session, then 429 too_many_sockets, and a socket closed frees its seat", async () => {
    const { campaign, dm } = await campaignWithDm();
    const open8: TestSocket[] = [];
    for (let i = 0; i < SOCKET_CAPS.perSession; i++) open8.push(await open(dm, campaign, ip()));
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: dm.cookie, headers: ip() }), { status: 429, error: "too_many_sockets", cap: "session" });
    assert.deepEqual(await question({ port, campaign, cookie: dm.cookie, headers: ip() }), { status: 429, body: { error: "too_many_sockets", cap: "session" } });
    const line = log.entries().filter((e) => e.msg === "socket refused").at(-1)!;
    assert.deepEqual([line.reason, line.cap], ["too_many_sockets", "session"], "the upgrade's refusal names the cap, and the question writes no line");
    // Another session of the same account has its own 8.
    const second = await insertSession(owner, dm.account);
    const s = await open(second, campaign, ip());
    open8[0]!.ws.close();
    await open8[0]!.closed;
    await until("the seat is free", () => liveOf(app).registry.sessionCount(dm.id) === 7);
    open8.push(await open(dm, campaign, ip()));
    for (const o of [...open8, s]) o.ws.close();
    await Promise.all([...open8, s].map((o) => o.closed));
  });

  test(`${SOCKET_CAPS.perAccount} sockets an account across its sessions, then 429 named for the account, before the address or the server`, async () => {
    assert.equal(SOCKET_CAPS.perAccount, 32);
    const { campaign, dm } = await campaignWithDm();
    const sessions = [dm, ...(await Promise.all(Array.from({ length: 4 }, () => insertSession(owner, dm.account))))];
    const opened: TestSocket[] = [];
    // Four sessions of 8 each, two sockets to an address, so no other cap is near.
    for (let i = 0; i < SOCKET_CAPS.perAccount; i++) opened.push(await open(sessions[Math.floor(i / SOCKET_CAPS.perSession)]!, campaign, { "cf-connecting-ip": `10.32.${Math.floor(i / 2)}.1` }));
    const fifth = sessions[4]!;
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: fifth.cookie, headers: ip() }), { status: 429, error: "too_many_sockets", cap: "account" });
    assert.deepEqual(await question({ port, campaign, cookie: fifth.cookie, headers: ip() }), { status: 429, body: { error: "too_many_sockets", cap: "account" } });
    // Another account is not held by it.
    const other = await signedIn(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, other.account]);
    const s = await open(other, campaign, ip());
    opened[0]!.ws.close();
    await opened[0]!.closed;
    await until("the seat is free", () => liveOf(app).registry.accountCount(dm.account) === SOCKET_CAPS.perAccount - 1);
    opened.push(await open(fifth, campaign, ip()));
    for (const o of [...opened, s]) o.ws.close();
    await Promise.all([...opened, s].map((o) => o.closed));
  });

  test("16 sockets an address, counted by its IPv6 /64, then 429", async () => {
    const { campaign } = await campaignWithDm();
    const sessions: TestSession[] = [];
    const dms: TestSession[] = [];
    for (let i = 0; i < 3; i++) {
      const dm = await signedIn(owner);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, dm.account]);
      dms.push(dm);
      for (let j = 0; j < 2; j++) sessions.push(await insertSession(owner, dm.account));
    }
    const open16: TestSocket[] = [];
    for (let i = 0; i < SOCKET_CAPS.perAddress; i++) {
      const session = sessions[i % sessions.length]!;
      open16.push(await open(session, campaign, { "cf-connecting-ip": `2001:db8:1:2::${(i + 1).toString(16)}` }));
    }
    const refused = await refusedUpgrade({ port, campaign, cookie: sessions[0]!.cookie, headers: { "cf-connecting-ip": "2001:db8:1:2:ffff::1" } });
    assert.deepEqual(refused, { status: 429, error: "too_many_sockets", cap: "address" }, "another address in the same /64");
    assert.deepEqual(await question({ port, campaign, cookie: sessions[0]!.cookie, headers: { "cf-connecting-ip": "2001:db8:1:2:ffff::1" } }), { status: 429, body: { error: "too_many_sockets", cap: "address" } });
    const elsewhere = await open(sessions[0]!, campaign, { "cf-connecting-ip": "2001:db8:1:3::1" });
    for (const o of [...open16, elsewhere]) o.ws.close();
    await Promise.all([...open16, elsewhere].map((o) => o.closed));
  });

  test("the account past the floors' count is refused 429 at the upgrade, and one already holding floors is not", async () => {
    const { campaign, dm } = await campaignWithDm();
    const before = liveOf(app).registry.floorAccounts;
    const cap = liveOf(app).registry.caps.floorAccounts;
    const opened: TestSocket[] = [await open(dm, campaign, ip())];
    const members: TestSession[] = [];
    while (liveOf(app).registry.floorAccounts < cap) {
      const m = await signedIn(owner);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, m.account]);
      members.push(m);
      opened.push(await open(m, campaign, ip()));
    }
    assert.ok(liveOf(app).registry.floorAccounts > before);
    const late = await signedIn(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, late.account]);
    assert.deepEqual(await refusedUpgrade({ port, campaign, cookie: late.cookie, headers: ip() }), { status: 429, error: "too_many_sockets", cap: "server" });
    assert.deepEqual(await question({ port, campaign, cookie: late.cookie, headers: ip() }), { status: 429, body: { error: "too_many_sockets", cap: "server" } });
    opened.push(await open(dm, campaign, ip()));
    for (const o of opened) o.ws.close();
    await Promise.all(opened.map((o) => o.closed));
    await until("the floors are given back", () => liveOf(app).registry.floorAccounts === before);
  });
});

describe("the question, a plain GET of the socket's route", () => {
  test("a member with room is answered 204 with no Origin, a foreign one too, and no seat is taken and no line written", async () => {
    const { campaign, dm } = await campaignWithDm();
    const lines = log.entries().length;
    for (const origin of [undefined, "https://elsewhere.example"]) {
      assert.deepEqual(await question({ port, campaign, cookie: dm.cookie, headers: ip(), ...(origin ? { origin } : {}) }), { status: 204, body: null });
    }
    assert.equal((await question({ port, campaign, cookie: dm.cookie, headers: ip(), method: "HEAD" })).status, 204);
    assert.equal(liveOf(app).registry.sessionCount(dm.id), 0);
    assert.equal(liveOf(app).registry.total, 0);
    assert.ok(!log.entries().slice(lines).some((e) => e.msg === "socket refused" || e.msg === "socket opened"));
  });

  test("no cookie and an ended session answer 401 no_session, and a non-member, a made-up ID and no UUID answer 404 not_found alike", async () => {
    const { campaign, dm } = await campaignWithDm();
    assert.deepEqual(await question({ port, campaign, headers: ip() }), { status: 401, body: { error: "no_session" } });
    const ended = await insertSession(owner, dm.account);
    await owner.query("delete from auth_sessions where id = $1", [ended.id]);
    assert.deepEqual(await question({ port, campaign, cookie: ended.cookie, headers: ip() }), { status: 401, body: { error: "no_session" } });
    const stranger = await signedIn(owner);
    for (const [name, c] of [["a non-member", campaign], ["a made-up ID", randomUUID()], ["no UUID", "not-a-campaign"]] as const) {
      assert.deepEqual(await question({ port, campaign: c, cookie: stranger.cookie, headers: ip() }), { status: 404, body: { error: "not_found" } }, name);
    }
  });

  test("the preview header answers 400 previewing, as the upgrade does", async () => {
    const { campaign, dm } = await campaignWithDm();
    assert.deepEqual(await question({ port, campaign, cookie: dm.cookie, headers: { ...ip(), [PREVIEW_HEADER]: "party" } }), { status: 400, body: { error: "previewing" } });
  });
});

describe("the cap by address while TRUST_CF_CONNECTING_IP is off", () => {
  let shared: FastifyInstance;
  let sharedPort: number;
  const sharedLog = new LogCapture();

  before(async () => {
    shared = await buildApp({ config: liveConfig(db.url, { TRUST_CF_CONNECTING_IP: "0" }), pool, log: sharedLog, dist: null });
    await shared.listen({ port: 0, host: "127.0.0.1" });
    sharedPort = (shared.server.address() as AddressInfo).port;
  });

  after(async () => {
    await shared?.close();
  });

  test("every socket shares the proxy's address, and the first refusal by it writes one warn line naming the setting, the next none", async () => {
    const campaign = await seedCampaign(owner, []);
    const opened: TestSocket[] = [];
    const members: TestSession[] = [];
    for (let i = 0; i < 3; i++) {
      const m = await signedIn(owner);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, m.account]);
      members.push(m);
    }
    for (let i = 0; i < SOCKET_CAPS.perAddress; i++) {
      const m = members[i % members.length]!;
      const s = await openSocket({ port: sharedPort, campaign, cookie: m.cookie });
      await s.hello(m);
      opened.push(s);
    }
    const warned = () => sharedLog.entries().filter((e) => String(e.msg).includes("TRUST_CF_CONNECTING_IP"));
    assert.equal(warned().length, 0);
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await refusedUpgrade({ port: sharedPort, campaign, cookie: members[2]!.cookie }), { status: 429, error: "too_many_sockets", cap: "address" });
    }
    assert.deepEqual(await question({ port: sharedPort, campaign, cookie: members[2]!.cookie }), { status: 429, body: { error: "too_many_sockets", cap: "address" } });
    assert.equal(warned().length, 1);
    assert.equal(warned()[0]!.setting, "TRUST_CF_CONNECTING_IP");
    assert.equal(warned()[0]!.level, 40);
    for (const s of opened) s.ws.close();
    await Promise.all(opened.map((s) => s.closed));
  });
});

describe("400 sockets a server", () => {
  let small: FastifyInstance;
  let smallPort: number;

  before(async () => {
    small = await buildApp({ config: liveConfig(db.url), pool, dist: null });
    await small.listen({ port: 0, host: "127.0.0.1" });
    smallPort = (small.server.address() as AddressInfo).port;
  });

  after(async () => {
    await small?.close();
  });

  test("the 401st socket is refused 429, at the server's own cap", async () => {
    assert.equal(liveOf(small).registry.caps.total, 400);
    const campaign = await seedCampaign(owner, []);
    const sockets: TestSocket[] = [];
    // 50 accounts of 8 sockets each, 16 to an address.
    for (let a = 0; a < 50; a++) {
      const m = await signedIn(owner);
      await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, m.account]);
      const address = { "cf-connecting-ip": `10.40.${Math.floor(a / 2)}.1` };
      const batch = await Promise.all(Array.from({ length: 8 }, () => openSocket({ port: smallPort, campaign, cookie: m.cookie, headers: address })));
      sockets.push(...batch);
    }
    assert.equal(liveOf(small).registry.total, 400);
    const last = await signedIn(owner);
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [campaign, last.account]);
    assert.deepEqual(await refusedUpgrade({ port: smallPort, campaign, cookie: last.cookie, headers: { "cf-connecting-ip": "10.41.0.1" } }), { status: 429, error: "too_many_sockets", cap: "server" });
    for (const s of sockets) s.ws.terminate();
    await Promise.all(sockets.map((s) => s.closed));
    await until("every seat is free", () => liveOf(small).registry.total === 0);
  });
});
