import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { MockAgent } from "undici";
import { sha256 } from "#core/server/tokens.ts";
import type { Role } from "#shared/campaigns.ts";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { addressHmac, addressKey } from "../auth/addressKey.ts";
import { seedCampaign, seedInvite, type SeededInvite } from "../campaigns/fixtures.ts";
import { newInviteCode } from "../campaigns/invites.ts";
import { DEVELOPMENT_SECRET_KEY, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { emailConfig, freshIp, insertAccount, linkToken, mailSettled, ownerPool, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Sign-up from a campaign invite (docs/design/m2-campaigns.md, sections
 * 4, 5.3, 5.7, 5.8 and 7, and section 12's Sign-up from an invite, Code
 * guessing, Same answer, Races and Logs rows, as far as sign-up reaches):
 * the mode table on a server with email and on one without, the account
 * made and joined in one transaction, an invite that ended and a full
 * campaign making nothing, the link finishing on another device, an
 * existing account, the invite's mail budgets and its maker's, and the
 * guessing limits at both sign-up paths. Every request runs as the app's
 * own role, campaigns and invites are seeded as the owner, and two app
 * instances of each kind, each with its own pool, stand for two servers.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let pool2: pg.Pool;
let owner: pg.Pool;
/** Servers with email, each with its own queue and transport. */
let mail: FastifyInstance;
let mail2: FastifyInstance;
/** A server with email whose campaigns hold 2 members at most. */
let mailCap: FastifyInstance;
/** Servers without email. */
let plain: FastifyInstance;
let plain2: FastifyInstance;
let plainCap: FastifyInstance;
/** Servers with Turnstile, with email and without, whose Cloudflare is a stub: a token starting `solved` passes and any other fails. */
let mailTurnstile: FastifyInstance;
let plainTurnstile: FastifyInstance;
let cloudflare: MockAgent;
let transport: FakeTransport;
let transport2: FakeTransport;
let capTransport: FakeTransport;
const hasher = new TestHasher();
const log = new LogCapture();
const canaries: string[] = [PASSWORD];
const key = addressKey(DEVELOPMENT_SECRET_KEY);

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  pool2 = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  transport = new FakeTransport();
  transport2 = new FakeTransport();
  capTransport = new FakeTransport();
  for (const t of [transport, transport2, capTransport]) t.auto = true;
  mail = await buildApp({ config: emailConfig(db.url), pool, log, dist: null, hasher, transport });
  mail2 = await buildApp({ config: emailConfig(db.url), pool: pool2, log, dist: null, hasher, transport: transport2 });
  mailCap = await buildApp({ config: emailConfig(db.url, { MEMBERS_PER_CAMPAIGN: "2" }), pool, log, dist: null, hasher, transport: capTransport });
  const env = { NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE } as const;
  plain = await buildApp({ config: loadConfig(env), pool, log, dist: null, hasher });
  plain2 = await buildApp({ config: loadConfig(env), pool: pool2, log, dist: null, hasher });
  plainCap = await buildApp({ config: loadConfig({ ...env, MEMBERS_PER_CAMPAIGN: "2" }), pool, log, dist: null, hasher });
  cloudflare = new MockAgent();
  cloudflare.disableNetConnect();
  cloudflare
    .get("https://challenges.cloudflare.com")
    .intercept({ path: "/turnstile/v0/siteverify", method: "POST" })
    .reply((opts: { body?: unknown }) => {
      const token = new URLSearchParams(String(opts.body)).get("response");
      return { statusCode: 200, data: { success: token?.startsWith("solved") === true, hostname: "hoard.example.com" }, responseOptions: { headers: { "content-type": "application/json" } } };
    })
    .persist();
  const keys = { TURNSTILE_SITE_KEY: "1x00000000000000000000AA", TURNSTILE_SECRET: "test-secret" };
  const turnstileTransport = new FakeTransport();
  turnstileTransport.auto = true;
  mailTurnstile = await buildApp({ config: emailConfig(db.url, keys), pool, log, dist: null, hasher, transport: turnstileTransport, strict: cloudflare });
  plainTurnstile = await buildApp({ config: loadConfig({ ...env, ...keys }), pool, log, dist: null, hasher, strict: cloudflare });
});

after(async () => {
  for (const a of [mail, mail2, mailCap, plain, plain2, plainCap, mailTurnstile, plainTurnstile]) await a?.close();
  await cloudflare?.close();
  for (const p of [pool, pool2, owner]) await p?.end();
  await db?.drop();
});

beforeEach(async () => {
  await setSignupMode(owner, "invite");
});

afterEach(async () => {
  for (const t of [transport, transport2, capTransport]) {
    t.auto = true;
    while (t.release()) {
      // Every held send goes, so no test leaves a worker waiting.
    }
  }
  for (const a of [mail, mail2, mailCap]) await mailSettled(a);
  // The server-wide counts are shared by every test here, so each test that fills one empties it again.
  await owner.query("delete from rate_events where key in ('invite:site', 'mail:campaign-invited', 'mail:invited')");
});

function address(): string {
  const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
  canaries.push(email, addressHmac(key, email));
  return email;
}

function name(): string {
  const displayName = `Canary ${randomUUID().slice(0, 8)}`;
  canaries.push(displayName);
  return displayName;
}

/** An account to be a campaign's DM, which signs in nowhere here. */
async function dm(): Promise<string> {
  return insertAccount(pool, { email: address(), displayName: name() });
}

/** A campaign whose DM is `maker`, with `others` as Players, and its name. */
async function campaign(maker: string, opts: { others?: string[]; archived?: boolean } = {}): Promise<{ id: string; name: string }> {
  const campaignName = `Canary campaign ${randomUUID().slice(0, 8)}`;
  canaries.push(campaignName);
  const members: Array<readonly [string, Role]> = [[maker, "dm"], ...(opts.others ?? []).map((id) => [id, "player"] as const)];
  return { id: await seedCampaign(owner, members, { name: campaignName, archived: opts.archived ?? false }), name: campaignName };
}

async function invite(campaignId: string, maker: string, opts: Parameters<typeof seedInvite>[3] = {}): Promise<SeededInvite> {
  const made = await seedInvite(owner, campaignId, maker, opts);
  canaries.push(made.token);
  if (made.code) canaries.push(made.code);
  return made;
}

/** A campaign with its DM and a live invite of `role`. */
async function world(opts: { role?: Role; maxUses?: number; others?: string[] } = {}): Promise<{ maker: string; campaign: { id: string; name: string }; invite: SeededInvite }> {
  const maker = await dm();
  const made = await campaign(maker, { others: opts.others ?? [] });
  return { maker, campaign: made, invite: await invite(made.id, maker, { role: opts.role ?? "viewer", ...(opts.maxUses ? { maxUses: opts.maxUses } : {}) }) };
}

function post(on: FastifyInstance, url: string, body: unknown, opts: { ip?: string; cookie?: string; headers?: Record<string, string> } = {}): Promise<LightMyRequestResponse> {
  return on.inject({
    method: "POST",
    url,
    remoteAddress: opts.ip ?? freshIp(),
    headers: { ...SAME_ORIGIN, ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}), ...opts.headers },
    payload: JSON.stringify(body),
  });
}

/** Sign-up by email, then every job it queued. */
async function signUp(body: Record<string, unknown>, opts: { ip?: string; on?: FastifyInstance } = {}): Promise<LightMyRequestResponse> {
  const on = opts.on ?? mail;
  const res = await post(on, "/api/sign-up", body, opts);
  await mailSettled(on);
  return res;
}

function transportOf(on: FastifyInstance): FakeTransport {
  return on === mail2 ? transport2 : on === mailCap ? capTransport : transport;
}

/** The token of the newest sign-up link sent to `to`. */
function linkTo(to: string, on: FastifyInstance = mail): string {
  const token = linkToken(
    transportOf(on)
      .sent.filter((m) => m.to === to)
      .at(-1),
    "/welcome",
  );
  canaries.push(token);
  return token;
}

function finish(token: string, opts: { ip?: string; on?: FastifyInstance; displayName?: string } = {}): Promise<LightMyRequestResponse> {
  return post(opts.on ?? mail, "/api/sign-up/finish", { token, displayName: opts.displayName ?? name(), password: PASSWORD }, opts);
}

const checkLink = (token: string, on: FastifyInstance = mail) => post(on, "/api/email-links/check", { token, purpose: "signup" });

/** Sign-up on a server without email, from a campaign invite. */
function signUpNow(secret: { campaignInvite: string } | { campaignCode: string }, campaignId: string, opts: { ip?: string; on?: FastifyInstance; email?: string } = {}): Promise<LightMyRequestResponse> {
  return post(opts.on ?? plain, "/api/sign-up/invite", { ...secret, campaignId, email: opts.email ?? address(), displayName: name(), password: PASSWORD }, opts);
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(`select count(*)::int as n from (${sql}) as q`, values);
  return rows[0]?.n ?? 0;
}

const rows = (k: string) => count("select 1 from rate_events where key = $1", [k]);
const accounts = (email: string) => count("select 1 from users where email = $1", [email]);
const signupLinks = (email: string) => count("select 1 from email_tokens where email = $1 and purpose = 'signup'", [email]);
const members = (campaignId: string) => count("select 1 from campaign_members where campaign_id = $1", [campaignId]);

async function fill(k: string, n: number): Promise<void> {
  await owner.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2)", [k, n]);
}

async function roleIn(campaignId: string, accountId: string): Promise<Role | undefined> {
  return (await owner.query<{ role: Role }>("select role from campaign_members where campaign_id = $1 and account_id = $2", [campaignId, accountId])).rows[0]?.role;
}

async function usesOf(inviteId: string): Promise<number> {
  return (await owner.query<{ uses: number }>("select uses from campaign_invites where id = $1", [inviteId])).rows[0]!.uses;
}

function cookieOf(res: LightMyRequestResponse): string {
  const cookie = res.cookies.find((c) => c.name === "hoard");
  assert.ok(cookie, "the answer sets the session cookie");
  canaries.push(cookie.value);
  return cookie.value;
}

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

function linesSince(from: number): Record<string, unknown>[] {
  return log.entries().slice(from);
}

/**
 * Holds the next password hash until `release()`, so a test can change
 * something after a route's reads and before its transaction. `reached`
 * resolves once the hash has started.
 */
function holdNextHash(): { reached: Promise<void>; release: () => void; restore: () => void } {
  const hold = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const original = hasher.hash.bind(hasher);
  hasher.hash = async (password: string) => {
    hasher.hash = original;
    reached.resolve();
    await hold.promise;
    return original(password);
  };
  return { reached: reached.promise, release: () => hold.resolve(), restore: () => (hasher.hash = original) };
}

/**
 * Deletes the sign-up link `token` just before the pool's next read of
 * its campaign invite, as the other of two finishes of one link spends it
 * between a route's first read of the link and that one. Real requests
 * meet that window too rarely to test it. Returns the undo.
 */
function spendBeforeInviteRead(token: string): () => void {
  const original = pool.query;
  const read = (...args: unknown[]): unknown => (original as (...a: unknown[]) => unknown).apply(pool, args);
  pool.query = (async (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("hoard_signup_invite_preview")) {
      pool.query = original;
      await owner.query("delete from email_tokens where token_hash = $1", [sha256(token)]);
    }
    return read(...args);
  }) as typeof pool.query;
  return () => (pool.query = original);
}

const secretsOf = (made: SeededInvite) =>
  [
    ["link", { campaignInvite: made.token }],
    ["code", { campaignCode: made.code! }],
  ] as const;

type Made = { account: { id: string; email: string; emailConfirmed: boolean | null }; campaignId: string };

describe("the mode table, with email", () => {
  test("in invite and open mode, by link or code, a new address's link names the campaign, then makes a confirmed account that joins with the invite's role and answers its campaign", async () => {
    for (const mode of ["invite", "open"] as const) {
      await setSignupMode(owner, mode);
      const { campaign: c, invite: made } = await world({ role: "viewer", maxUses: 2 });
      for (const [kind, secret] of secretsOf(made)) {
        const email = address();
        const ip = freshIp();
        const res = await signUp({ email, ...secret }, { ip });
        assert.equal(res.statusCode, 202, `${mode} ${kind}`);
        assert.equal(res.body, "{}");
        assert.equal(await accounts(email), 0, "no account until the link is opened");
        assert.equal(await usesOf(made.id), kind === "link" ? 0 : 1, "the sign-up spends nothing");
        const link = linkTo(email);
        assert.deepEqual((await checkLink(link)).json(), { email, invite: true, campaign: c });

        const from = log.entries().length;
        const res2 = await finish(link, { ip });
        assert.equal(res2.statusCode, 201, res2.body);
        const done = res2.json<Made>();
        assert.equal(done.campaignId, c.id);
        assert.equal(done.account.email, email);
        assert.equal(done.account.emailConfirmed, true, "the link proved the address");
        cookieOf(res2);
        assert.equal(await roleIn(c.id, done.account.id), "viewer", "the invite's own role");
        assert.equal(await usesOf(made.id), kind === "link" ? 1 : 2);
        assert.equal(await signupLinks(email), 0, "the spent link is gone");
        assert.equal(await rows(`redeem:ip:${ip}`), 1);
        assert.equal(await rows(`join:ip:${ip}`), 1);
        assert.equal(await rows(`signup:ip:${ip}`), 0, "never an open sign-up");
        const lines = linesSince(from).filter((l) => typeof l.msg === "string" && ["account created", "member joined", "signed in"].includes(l.msg));
        assert.deepEqual(
          lines.map((l) => [l.msg, l.accountId, l.campaignInviteId ?? l.inviteId ?? null, l.campaignId ?? null, l.role ?? null]),
          [
            ["account created", done.account.id, made.id, null, null],
            ["member joined", done.account.id, made.id, c.id, "viewer"],
            ["signed in", done.account.id, null, null, null],
          ],
        );
        assert.equal(linesSince(from).find((l) => l.msg === "account created")?.inviteId, undefined, "a campaign invite is not a sign-up invite");
      }
    }
  });

  test("closed answers 403 signup_closed before the invite or the address is read, and a link sent before closing makes nothing", async () => {
    const { campaign: c, invite: made } = await world();
    const before = address();
    assert.equal((await signUp({ email: before, campaignInvite: made.token })).statusCode, 202);
    const link = linkTo(before);
    await setSignupMode(owner, "closed");
    const sent = transport.sent.length;
    for (const body of [{ campaignInvite: made.token }, { campaignCode: made.code! }, { campaignCode: "not a code" }, { campaignInvite: "x" }]) {
      const ip = freshIp();
      const res = await signUp({ email: address(), ...body }, { ip });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "signup_closed" });
      assert.equal(await rows(`invite:ip:${ip}`), 0, "the invite is never read");
      assert.equal(await rows(`mail:ip:${ip}`), 0, "nor the mail budget");
    }
    assert.equal(await rows("invite:site"), 0);
    assert.equal(transport.sent.length, sent, "nothing queued");
    const hashes = hasher.hashes;
    const res = await finish(link);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(res.json(), { error: "signup_closed" });
    assert.equal(hasher.hashes, hashes, "before the hash");
    assert.equal(await accounts(before), 0);
    assert.equal(await members(c.id), 1);
    assert.equal(await signupLinks(before), 1, "the link is not spent");
    // An owner's sign-up invite still makes an account while closed (D-261129-13).
    const email = address();
    assert.equal((await signUp({ email, invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token })).statusCode, 202);
    assert.equal((await finish(linkTo(email))).statusCode, 201);
  });

  test("an address with an account answers the same bytes and gets milestone 1's email saying so, charged to the invite's budgets, and joins nothing", async () => {
    const { maker, campaign: c, invite: made } = await world({ maxUses: 5 });
    const taken = address();
    await insertAccount(pool, { email: taken, displayName: name() });
    const fresh = await signUp({ email: address(), campaignInvite: made.token });
    const existing = await signUp({ email: taken, campaignInvite: made.token });
    assert.deepEqual(answer(existing), answer(fresh));
    const sent = transport.sent.filter((m) => m.to === taken).at(-1);
    assert.equal(sent?.email.subject, "You already have a Raccoon Hoard account");
    assert.equal(await members(c.id), 1, "the account joins only once it signs in and joins");
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await rows(`mail:invite:${made.id}`), 2);
    assert.equal(await rows(`mail:invited-by:${maker}`), 2);
    assert.equal(await rows("mail:campaign-invited"), 2);
    assert.equal(await rows("mail:invited"), 0, "never the owner's own invitees' budget");
  });
});

describe("sign-up closed midway", () => {
  test("sign-up closed while a finish hashes, with email or without, refuses it in the transaction and makes nothing", async () => {
    for (const path of ["email", "plain"] as const) {
      await setSignupMode(owner, "invite");
      const { campaign: c, invite: made } = await world();
      const email = address();
      let link = "";
      if (path === "email") {
        assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
        link = linkTo(email);
      }
      const held = holdNextHash();
      try {
        const pending = path === "email" ? finish(link) : signUpNow({ campaignInvite: made.token }, c.id, { email });
        assert.equal(await Promise.race([held.reached.then(() => "hashing"), pending.then(() => "answered")]), "hashing", path);
        await setSignupMode(owner, "closed");
        held.release();
        const res = await pending;
        assert.equal(res.statusCode, 403, path);
        assert.deepEqual(res.json(), { error: "signup_closed" });
      } finally {
        held.restore();
      }
      assert.equal(await accounts(email), 0, path);
      assert.equal(await members(c.id), 1, path);
      assert.equal(await usesOf(made.id), 0, path);
    }
  });
});

describe("the mode table, without email", () => {
  test("in invite mode, and open read as invite, by link or code, makes the account, signs in and joins with the invite's role, answering its campaign", async () => {
    for (const mode of ["invite", "open"] as const) {
      await setSignupMode(owner, mode);
      const { campaign: c, invite: made } = await world({ role: "player", maxUses: 2 });
      for (const [kind, secret] of secretsOf(made)) {
        const ip = freshIp();
        const from = log.entries().length;
        const res = await signUpNow(secret, c.id, { ip });
        assert.equal(res.statusCode, 201, `${mode} ${kind} ${res.body}`);
        const done = res.json<Made>();
        assert.equal(done.campaignId, c.id);
        assert.equal(done.account.emailConfirmed, null, "a server without email confirms nothing");
        const me = await plain.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${cookieOf(res)}` } });
        assert.equal(me.statusCode, 200);
        assert.equal(await roleIn(c.id, done.account.id), "player");
        assert.equal(await rows(`redeem:ip:${ip}`), 1);
        assert.equal(await rows(`join:ip:${ip}`), 1);
        assert.equal(await rows(`join:campaign:${c.id}`), kind === "link" ? 1 : 2);
        const lines = linesSince(from);
        assert.ok(lines.some((l) => l.msg === "account created" && l.accountId === done.account.id && l.campaignInviteId === made.id && l.inviteId === undefined));
        assert.ok(lines.some((l) => l.msg === "member joined" && l.accountId === done.account.id && l.campaignId === c.id && l.role === "player" && l.inviteId === made.id));
        assert.ok(lines.some((l) => l.msg === "signed in" && l.accountId === done.account.id));
      }
      assert.equal(await usesOf(made.id), 2);
    }
  });

  test("closed answers 403 signup_closed before the invite or the address is read", async () => {
    const { campaign: c, invite: made } = await world();
    await setSignupMode(owner, "closed");
    for (const secret of [{ campaignInvite: made.token }, { campaignCode: made.code! }, { campaignCode: newInviteCode() }]) {
      const ip = freshIp();
      const res = await signUpNow(secret, c.id, { ip });
      assert.equal(res.statusCode, 403);
      assert.deepEqual(res.json(), { error: "signup_closed" });
      assert.equal(await rows(`invite:ip:${ip}`), 0);
      assert.equal(await rows(`signin:ip:${ip}`), 0);
    }
    assert.equal(await members(c.id), 1);
    assert.equal(await usesOf(made.id), 0);
  });

  test("an address with an account answers 409 email_taken, counted under signin:ip, and spends nothing and joins nothing", async () => {
    const { campaign: c, invite: made } = await world();
    const taken = address();
    await insertAccount(pool, { email: taken, displayName: name() });
    const ip = freshIp();
    const hashes = hasher.hashes;
    const res = await signUpNow({ campaignInvite: made.token }, c.id, { ip, email: taken.toUpperCase() });
    assert.equal(hasher.hashes, hashes, "before the hash");
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "email_taken" });
    assert.equal(await rows(`signin:ip:${ip}`), 1);
    assert.equal(await rows(`join:ip:${ip}`), 0);
    assert.equal(await members(c.id), 1);
    assert.equal(await usesOf(made.id), 0);
  });

  test("a campaignId that is not the invite's answers 410 with one failure row, before any join budget is read, and the body must carry one", async () => {
    const { campaign: c, invite: made } = await world();
    const other = await campaign(await dm());
    await fill(`join:campaign:${other.id}`, 60);
    const ip = freshIp();
    const email = address();
    const res = await signUpNow({ campaignInvite: made.token }, other.id, { ip, email });
    assert.equal(res.statusCode, 410);
    assert.deepEqual(res.json(), { error: "invite_gone" });
    assert.equal(await rows(`invite:ip:${ip}`), 1);
    assert.equal(await accounts(email), 0);
    assert.equal(await usesOf(made.id), 0);
    for (const body of [{ campaignInvite: made.token }, { campaignInvite: made.token, campaignCode: made.code, campaignId: c.id }, { invite: "x", campaignInvite: made.token, campaignId: c.id }, { invite: "x", campaignId: c.id }]) {
      const bad = await post(plain, "/api/sign-up/invite", { ...body, email: address(), displayName: name(), password: PASSWORD });
      assert.equal(bad.statusCode, 400, JSON.stringify(body));
      assert.equal(bad.json<{ error: string }>().error, "invalid_body");
    }
  });
});

describe("an invite that ended, and a full campaign", () => {
  for (const ending of ["revoked", "expired", "used up", "archived"] as const) {
    test(`an invite ${ending} while its link waits answers 410 invite_gone at the check and the finish, before the hash, and makes nothing`, async () => {
      const { campaign: c, invite: made } = await world({ maxUses: 2 });
      const email = address();
      assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
      const link = linkTo(email);
      if (ending === "revoked") await owner.query("update campaign_invites set revoked_at = now() where id = $1", [made.id]);
      if (ending === "expired") await owner.query("update campaign_invites set expires_at = now() - interval '1 minute' where id = $1", [made.id]);
      if (ending === "used up") await owner.query("update campaign_invites set uses = max_uses where id = $1", [made.id]);
      if (ending === "archived") await owner.query("update campaigns set archived_at = now() where id = $1", [c.id]);
      const checked = await checkLink(link);
      assert.equal(checked.statusCode, 410);
      assert.deepEqual(checked.json(), { error: "invite_gone", campaign: true });
      const hashes = hasher.hashes;
      const res = await finish(link);
      assert.equal(res.statusCode, 410);
      assert.deepEqual(res.json(), { error: "invite_gone" });
      assert.equal(hasher.hashes, hashes);
      assert.equal(await accounts(email), 0);
      assert.equal(await members(c.id), 1);
    });
  }

  test("an invite that ends between the finish's first read and its transaction rolls everything back, the account included", async () => {
    const { campaign: c, invite: made } = await world();
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
    const link = linkTo(email);
    // Ended while the password is hashed, after the read that let it through.
    const held = holdNextHash();
    try {
      const pending = finish(link);
      assert.equal(await Promise.race([held.reached.then(() => "hashing"), pending.then(() => "answered")]), "hashing");
      await owner.query("update campaign_invites set revoked_at = now() where id = $1", [made.id]);
      held.release();
      const res = await pending;
      assert.equal(res.statusCode, 410);
      assert.deepEqual(res.json(), { error: "invite_gone" });
    } finally {
      held.restore();
    }
    assert.equal(await accounts(email), 0, "no account without the join");
    assert.equal(await signupLinks(email), 1, "nor a spent link");
    assert.equal(await members(c.id), 1);
  });

  test("a full campaign answers 409 campaign_full at the finish with the server's number and makes no account, and the link still works once a place frees", async () => {
    const player = await dm();
    const { campaign: c, invite: made } = await world({ others: [player] });
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: made.token }, { on: mailCap })).statusCode, 202);
    const link = linkTo(email, mailCap);
    const ip = freshIp();
    const res = await finish(link, { on: mailCap, ip });
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "campaign_full", max: 2 });
    assert.equal(await accounts(email), 0);
    assert.equal(await usesOf(made.id), 0);
    assert.equal(await signupLinks(email), 1);
    assert.equal(await rows(`join:ip:${ip}`), 0, "the refused finish took no join slot");
    assert.equal(res.headers["set-cookie"], undefined);
    // A removed member holds a seat until the purge (docs/design/m3-pages.md, section 5.11), so the place frees once its departure goes too.
    await owner.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [c.id, player]);
    await owner.query("delete from page_owner_departures where campaign_id = $1 and account_id = $2", [c.id, player]);
    const again = await finish(link, { on: mailCap });
    assert.equal(again.statusCode, 201, again.body);
    assert.equal(await members(c.id), 2);
  });

  test("without email, an invite that ended answers 410 and a full campaign 409 campaign_full, each making no account", async () => {
    const player = await dm();
    const { campaign: c, invite: made } = await world({ others: [player] });
    const email = address();
    const full = await signUpNow({ campaignInvite: made.token }, c.id, { on: plainCap, email });
    assert.equal(full.statusCode, 409);
    assert.deepEqual(full.json(), { error: "campaign_full", max: 2 });
    assert.equal(await accounts(email), 0);
    await owner.query("update campaign_invites set revoked_at = now() where id = $1", [made.id]);
    const ip = freshIp();
    const gone = await signUpNow({ campaignInvite: made.token }, c.id, { ip, email });
    assert.equal(gone.statusCode, 410);
    assert.deepEqual(gone.json(), { error: "invite_gone" });
    assert.equal(await rows(`invite:ip:${ip}`), 1);
    assert.equal(await accounts(email), 0);
  });

  test("the sign-up job sends nothing for an invite that ended while it waited, and writes no link", async () => {
    const { maker, invite: made } = await world();
    transport.auto = false;
    const held = address();
    await post(mail, "/api/sign-up", { email: held, invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token });
    await transport.started();
    const email = address();
    const from = log.entries().length;
    assert.equal((await post(mail, "/api/sign-up", { email, campaignInvite: made.token })).statusCode, 202);
    await owner.query("update campaign_invites set revoked_at = now() where id = $1", [made.id]);
    transport.auto = true;
    while (transport.release()) {
      // The held send goes, then the job runs.
    }
    await mailSettled(mail);
    assert.equal(transport.sent.filter((m) => m.to === email).length, 0);
    assert.equal(await signupLinks(email), 0);
    assert.ok(linesSince(from).some((l) => l.msg === "email dropped" && l.kind === "signup" && l.reason === "nothing_to_send"));
    assert.equal(await rows(`mail:invite:${made.id}`), 0, "nothing charged");
    assert.equal(await rows(`mail:invited-by:${maker}`), 0);
  });
});

describe("the link on another device", () => {
  test("finishes from another address, on another instance, with no cookie, after the code it was asked with was replaced", async () => {
    const { campaign: c, invite: made } = await world();
    const email = address();
    assert.equal((await signUp({ email, campaignCode: made.code! }, { ip: freshIp() })).statusCode, 202);
    const link = linkTo(email);
    // New code: the old one stops working at once.
    const fresh = newInviteCode();
    await owner.query("update campaign_invites set code_hash = $2 where id = $1", [made.id, sha256(fresh)]);
    assert.equal((await post(mail, "/api/campaign-invites/check", { code: made.code })).statusCode, 410);
    assert.deepEqual((await checkLink(link, mail2)).json(), { email, invite: true, campaign: c });
    const res = await finish(link, { on: mail2, ip: freshIp() });
    assert.equal(res.statusCode, 201, res.body);
    assert.equal(res.json<Made>().campaignId, c.id);
    assert.equal(await roleIn(c.id, res.json<Made>().account.id), "viewer");
  });
});

describe("the mail budgets", () => {
  test("mail:invite stops one invite's sign-up mail at 3 a day for each of its uses, answered 429 naming it before any email, while another invite still mails", async () => {
    const { maker, campaign: c, invite: made } = await world({ maxUses: 1 });
    await fill(`mail:invite:${made.id}`, 3);
    const sent = transport.sent.length;
    const ip = freshIp();
    const res = await signUp({ email: address(), campaignInvite: made.token }, { ip });
    assert.equal(res.statusCode, 429);
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:invite" });
    assert.ok(Number(res.headers["retry-after"]) > 80_000);
    assert.equal(await rows(`mail:ip:${ip}`), 0, "refused before the client address's mail budget");
    assert.equal(transport.sent.length, sent);
    const other = await invite(c.id, maker);
    assert.equal((await signUp({ email: address(), campaignInvite: other.token })).statusCode, 202);
    assert.equal(transport.sent.length, sent + 1);
  });

  test("mail:invited-by stops the sign-up mail of every invite one DM made at 50 a day, answered as the invite's own, while another DM's invites still mail (D-261201-104)", async () => {
    const { maker, campaign: c, invite: made } = await world();
    await fill(`mail:invited-by:${maker}`, 50);
    const second = await invite(c.id, maker);
    for (const token of [made.token, second.token]) {
      const res = await signUp({ email: address(), campaignInvite: token });
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "mail:invite" });
    }
    const otherDm = await dm();
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [c.id, otherDm]);
    const theirs = await invite(c.id, otherDm);
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: theirs.token })).statusCode, 202);
    assert.equal(transport.sent.filter((m) => m.to === email).length, 1);
  });

  test("a send charges mail:to, mail:invite, mail:invited-by and mail:campaign-invited, never mail:invited, and a spent mail:campaign-invited skips the send with the same answer while the owner's invites still mail", async () => {
    const { maker, invite: made } = await world();
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
    assert.equal(await rows(`mail:to:${addressHmac(key, email)}`), 1);
    assert.equal(await rows(`mail:invite:${made.id}`), 1);
    assert.equal(await rows(`mail:invited-by:${maker}`), 1);
    assert.equal(await rows("mail:campaign-invited"), 1);
    assert.equal(await rows("mail:invited"), 0);

    await fill("mail:campaign-invited", 99);
    const skipped = address();
    const from = log.entries().length;
    const res = await signUp({ email: skipped, campaignInvite: made.token });
    assert.equal(res.statusCode, 202);
    assert.equal(res.body, "{}");
    assert.equal(transport.sent.filter((m) => m.to === skipped).length, 0);
    assert.ok(linesSince(from).some((l) => l.msg === "email skipped" && l.kind === "signup" && l.limit === "mail:campaign-invited"));
    assert.equal(await signupLinks(skipped), 0, "a skip writes nothing");
    const owners = address();
    assert.equal((await signUp({ email: owners, invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token })).statusCode, 202);
    assert.equal(transport.sent.filter((m) => m.to === owners).length, 1, "the owner's own invites keep their budget");
  });

  test("the finish reads redeem:ip, join:ip and join:campaign before the hash, and answers 429 naming each", async () => {
    for (const limit of ["redeem:ip", "join:ip", "join:campaign"] as const) {
      const { campaign: c, invite: made } = await world();
      const email = address();
      assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
      const link = linkTo(email);
      const ip = freshIp();
      if (limit === "redeem:ip") await fill(`redeem:ip:${ip}`, 30);
      if (limit === "join:ip") await fill(`join:ip:${ip}`, 30);
      if (limit === "join:campaign") await fill(`join:campaign:${c.id}`, 60);
      const hashes = hasher.hashes;
      const res = await finish(link, { ip });
      assert.equal(res.statusCode, 429, limit);
      assert.deepEqual(res.json(), { error: "rate_limited", limit });
      assert.equal(hasher.hashes, hashes, `${limit} before the hash`);
      assert.equal(await accounts(email), 0);
    }
  });

  test("without email, redeem:ip, join:ip and join:campaign are read before the hash", async () => {
    for (const limit of ["redeem:ip", "join:ip", "join:campaign"] as const) {
      const { campaign: c, invite: made } = await world();
      const ip = freshIp();
      if (limit === "redeem:ip") await fill(`redeem:ip:${ip}`, 30);
      if (limit === "join:ip") await fill(`join:ip:${ip}`, 30);
      if (limit === "join:campaign") await fill(`join:campaign:${c.id}`, 60);
      const hashes = hasher.hashes;
      const res = await signUpNow({ campaignInvite: made.token }, c.id, { ip });
      assert.equal(res.statusCode, 429, limit);
      assert.deepEqual(res.json(), limit === "redeem:ip" ? { error: "rate_limited" } : { error: "rate_limited", limit });
      assert.equal(hasher.hashes, hashes, limit);
      assert.equal(await members(c.id), 1);
    }
  });
});

describe("code guessing at both sign-up paths", () => {
  test("a refused invite records one invite:ip row, a refused code one invite:site row too, and the line names its kind alone", async () => {
    const { campaign: c } = await world();
    for (const path of ["email", "plain"] as const) {
      for (const [kind, secret] of [
        ["link", { campaignInvite: "x".repeat(43) }],
        ["code", { campaignCode: newInviteCode() }],
      ] as const) {
        const ip = freshIp();
        const site = await rows("invite:site");
        const from = log.entries().length;
        const res = path === "email" ? await signUp({ email: address(), ...secret }, { ip }) : await signUpNow(secret, c.id, { ip });
        assert.equal(res.statusCode, 410, `${path} ${kind}`);
        assert.deepEqual(res.json(), { error: "invite_gone" });
        assert.equal(await rows(`invite:ip:${ip}`), 1);
        assert.equal(await rows("invite:site"), site + (kind === "code" ? 1 : 0));
        const refused = linesSince(from).filter((l) => l.msg === "campaign invite refused");
        assert.deepEqual(
          refused.map((l) => Object.keys(l).filter((k) => !["level", "time", "pid", "hostname", "reqId", "msg"].includes(k))),
          [["kind"]],
        );
        assert.equal(refused[0]?.kind, kind);
      }
    }
  });

  test("past invite:ip's free 20, both sign-up paths answer 429 before the lookup, as the check does", async () => {
    const { campaign: c, invite: made } = await world();
    const ip = freshIp();
    await fill(`invite:ip:${ip}`, 20);
    for (const res of [await signUp({ email: address(), campaignInvite: made.token }, { ip }), await signUpNow({ campaignInvite: made.token }, c.id, { ip })]) {
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "invite:ip" });
    }
    assert.equal(await rows(`invite:ip:${ip}`), 20);
  });

  test("parallel refused codes at 19 over two app instances let exactly one more through, at sign-up by email and without email", async () => {
    for (const via of ["email", "plain"] as const) {
      const ip = freshIp();
      await fill(`invite:ip:${ip}`, 19);
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => {
          const secret = { campaignCode: newInviteCode() };
          if (via === "email") return post(i % 2 === 0 ? mail : mail2, "/api/sign-up", { email: address(), ...secret }, { ip });
          return signUpNow(secret, randomUUID(), { ip, on: i % 2 === 0 ? plain : plain2 });
        }),
      );
      assert.deepEqual(
        results.map((r) => r.statusCode).sort(),
        [410, 429, 429, 429, 429, 429, 429, 429],
        via,
      );
      assert.equal(await rows(`invite:ip:${ip}`), 20, via);
    }
  });

  test("past invite:site, a server with Turnstile needs a solved check for a code at both sign-up paths, before the lookup, and none for a link", async () => {
    const { campaign: c, invite: made } = await world({ maxUses: 4 });
    await fill("invite:site", 1_000);
    const ip = freshIp();
    const byEmail = (body: Record<string, unknown>) => post(mailTurnstile, "/api/sign-up", { email: address(), ...body }, { ip });
    const now = (body: Record<string, unknown>) => post(plainTurnstile, "/api/sign-up/invite", { ...body, campaignId: c.id, email: address(), displayName: name(), password: PASSWORD }, { ip });
    for (const send of [byEmail, now]) {
      assert.deepEqual((await send({ campaignCode: made.code })).json(), { error: "turnstile_required" });
      assert.deepEqual((await send({ campaignCode: made.code, turnstileToken: "refused" })).json(), { error: "turnstile_failed" });
    }
    assert.equal(await rows(`invite:ip:${ip}`), 0, "no lookup without a solved check");
    assert.equal((await byEmail({ campaignCode: made.code, turnstileToken: "solved-1" })).statusCode, 202);
    assert.equal((await now({ campaignCode: made.code, turnstileToken: "solved-2" })).statusCode, 201);
    assert.equal((await byEmail({ campaignInvite: made.token })).statusCode, 202, "a link needs no check");
    assert.equal((await now({ campaignInvite: made.token })).statusCode, 201);
  });

  test("past invite:site, a server without Turnstile refuses codes at both sign-up paths, naming invite:site, while links still sign up", async () => {
    const { campaign: c, invite: made } = await world({ maxUses: 2 });
    await fill("invite:site", 1_000);
    const ip = freshIp();
    for (const res of [await signUp({ email: address(), campaignCode: made.code! }, { ip }), await signUpNow({ campaignCode: made.code! }, c.id, { ip })]) {
      assert.equal(res.statusCode, 429);
      assert.deepEqual(res.json(), { error: "rate_limited", limit: "invite:site" });
    }
    assert.equal(await rows(`invite:ip:${ip}`), 0);
    assert.equal((await signUp({ email: address(), campaignInvite: made.token })).statusCode, 202);
    assert.equal((await signUpNow({ campaignInvite: made.token }, c.id)).statusCode, 201);
  });
});

describe("the same answer", () => {
  test("both sign-up paths answer one 410 for every reason an invite is refused, with one failure row each, whether or not the address has an account", async () => {
    const maker = await dm();
    const c = await campaign(maker);
    const archived = await campaign(maker, { archived: true });
    const replaced = await invite(c.id, maker);
    await owner.query("update campaign_invites set code_hash = $2 where id = $1", [replaced.id, sha256(newInviteCode())]);
    const reasons: Array<[string, Record<string, string>]> = [
      ["an unknown link", { campaignInvite: "A".repeat(43) }],
      ["a malformed link", { campaignInvite: "not a token" }],
      ["an unknown code", { campaignCode: newInviteCode() }],
      ["a code of no shape", { campaignCode: "!!" }],
      ["an expired invite", { campaignInvite: (await invite(c.id, maker, { ended: "expired" })).token }],
      ["a used-up invite", { campaignInvite: (await invite(c.id, maker, { ended: "used" })).token }],
      ["a revoked invite", { campaignInvite: (await invite(c.id, maker, { ended: "revoked" })).token }],
      ["an expired code", { campaignCode: (await invite(c.id, maker, { codeEnded: true })).code! }],
      ["a replaced code", { campaignCode: replaced.code! }],
      ["an archived campaign's invite", { campaignInvite: (await invite(archived.id, maker)).token }],
    ];
    const taken = address();
    await insertAccount(pool, { email: taken, displayName: name() });
    const answers: Array<ReturnType<typeof answer>> = [];
    for (const [what, secret] of reasons) {
      for (const email of [address(), taken]) {
        const ip = freshIp();
        const res = await signUp({ email, ...secret }, { ip });
        assert.equal(res.statusCode, 410, what);
        answers.push(answer(res));
        assert.equal(await rows(`invite:ip:${ip}`), 1, what);
      }
    }
    for (const a of answers) assert.deepEqual(a, answers[0]);
    assert.equal(transport.sent.filter((m) => m.to === taken).length, 0, "nothing reads the address");

    // Without email, the same for each reason, whatever the address, which is read only after the invite.
    const now: Array<ReturnType<typeof answer>> = [];
    for (const [what, secret] of reasons) {
      for (const email of [address(), taken]) {
        const ip = freshIp();
        const res = await signUpNow(secret as { campaignInvite: string }, c.id, { ip, email });
        assert.equal(res.statusCode, 410, what);
        now.push(answer(res));
        assert.equal(await rows(`invite:ip:${ip}`), 1, what);
        assert.equal(await rows(`signin:ip:${ip}`), 0, `${what}: the address is never read`);
      }
    }
    for (const a of now) assert.deepEqual(a, now[0]);
  });
});

describe("races", () => {
  test("two finishes at an invite's last use, on two instances, make one account and member, and the other answers 410 and makes no account", async () => {
    const { campaign: c, invite: made } = await world({ maxUses: 2 });
    await owner.query("update campaign_invites set uses = 1 where id = $1", [made.id]);
    const emails = [address(), address()];
    assert.equal((await signUp({ email: emails[0], campaignInvite: made.token })).statusCode, 202);
    assert.equal((await signUp({ email: emails[1], campaignInvite: made.token }, { on: mail2 })).statusCode, 202);
    const links = [linkTo(emails[0]!), linkTo(emails[1]!, mail2)];
    const results = await Promise.all([finish(links[0]!), finish(links[1]!, { on: mail2 })]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 410]);
    assert.deepEqual(results.find((r) => r.statusCode === 410)?.json(), { error: "invite_gone" });
    assert.equal((await accounts(emails[0]!)) + (await accounts(emails[1]!)), 1);
    assert.equal(await members(c.id), 2);
    assert.equal(await usesOf(made.id), 2);
  });

  test("two finishes at the campaign's last place make one member, and the other answers 409 campaign_full and makes no account", async () => {
    const { campaign: c, invite: made } = await world();
    const emails = [address(), address()];
    for (const email of emails) assert.equal((await signUp({ email, campaignInvite: made.token }, { on: mailCap })).statusCode, 202);
    const links = emails.map((e) => linkTo(e, mailCap));
    const results = await Promise.all(links.map((l) => finish(l, { on: mailCap })));
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 409]);
    assert.equal((await accounts(emails[0]!)) + (await accounts(emails[1]!)), 1);
    assert.equal(await members(c.id), 2);
    assert.equal(await usesOf(made.id), 1);
  });

  test("two finishes of one link, on two instances, make one account, and the other answers link_gone", async () => {
    const { campaign: c, invite: made } = await world();
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
    const link = linkTo(email);
    const results = await Promise.all([finish(link), finish(link, { on: mail2 })]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 410]);
    assert.deepEqual(results.find((r) => r.statusCode === 410)?.json(), { error: "link_gone" });
    assert.equal(await accounts(email), 1);
    assert.equal(await members(c.id), 2);
    assert.equal(await usesOf(made.id), 1);
  });

  test("a link spent between a route's first read and its invite's answers link_gone, at the finish and at the link check, and makes nothing", async () => {
    const { campaign: c, invite: made } = await world();
    for (const route of ["finish", "check"] as const) {
      const email = address();
      assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
      const link = linkTo(email);
      const undo = spendBeforeInviteRead(link);
      try {
        const res = route === "finish" ? await finish(link) : await checkLink(link);
        assert.equal(res.statusCode, 410, route);
        assert.deepEqual(res.json(), { error: "link_gone" }, route);
      } finally {
        undo();
      }
      assert.equal(await accounts(email), 0, route);
      assert.equal(await signupLinks(email), 0, route);
    }
    assert.equal(await members(c.id), 1);
    assert.equal(await usesOf(made.id), 0);
  });

  test("an address that gained an account since its link went out answers 409 email_taken and joins nothing", async () => {
    const { campaign: c, invite: made } = await world();
    const email = address();
    assert.equal((await signUp({ email, campaignInvite: made.token })).statusCode, 202);
    const link = linkTo(email);
    await insertAccount(pool, { email, displayName: name() });
    const res = await finish(link);
    assert.equal(res.statusCode, 409);
    assert.deepEqual(res.json(), { error: "email_taken" });
    assert.equal(await members(c.id), 1);
    assert.equal(await usesOf(made.id), 0);
  });

  test("without email, two sign-ups at an invite's last use, on two instances, make one account and one 410", async () => {
    const { campaign: c, invite: made } = await world({ maxUses: 1 });
    const emails = [address(), address()];
    const results = await Promise.all([signUpNow({ campaignInvite: made.token }, c.id, { email: emails[0]! }), signUpNow({ campaignInvite: made.token }, c.id, { email: emails[1]!, on: plain2 })]);
    assert.deepEqual(results.map((r) => r.statusCode).sort(), [201, 410]);
    assert.equal((await accounts(emails[0]!)) + (await accounts(emails[1]!)), 1);
    assert.equal(await members(c.id), 2);
  });
});

describe("the log", () => {
  test("holds no address, token, code, campaign name, display name, password or address HMAC from any test above", () => {
    const text = log.text;
    assert.ok(text.length > 0);
    for (const canary of canaries) assert.ok(!text.includes(canary), `the log holds ${canary.slice(0, 12)}…`);
  });
});
