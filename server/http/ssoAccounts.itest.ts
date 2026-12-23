import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import type { Account, SignupMode } from "#shared/accounts.ts";
import { mintInvite } from "../accounts/invites.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { limitKey, REDEEM_IP } from "../auth/budgets.ts";
import { SlowLimits } from "../auth/ratelimit.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import { seedCampaign, seedInvite } from "../campaigns/fixtures.ts";
import type { Config } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { startOidcProvider, type OidcProvider } from "../fixtures/oidcProvider.ts";
import { answerTrip, finishTrip, linkIdentity, ssoConfig, tripTo } from "../fixtures/ssoTrips.ts";
import { emailConfig, freshIp, insertAccount, ownerPool, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import { TRIP_SECONDS } from "../sso/trips.ts";
import { LogCapture } from "../testing.ts";

/**
 * The question a person nobody here is linked to gets, and the account a
 * yes makes (docs/design/sso.md, sections 3 and 3.1): which answer acts on
 * which question, who may make an account in each sign-up mode, and what
 * two answers at once leave behind. server/http/sso.itest.ts has the trip
 * itself.
 */

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let running: Awaited<ReturnType<typeof startOidcProvider>>;
let provider: OidcProvider;
const hasher = new TestHasher();
const log = new LogCapture();
/** Servers with this provider, by whether they send email and whether anyone may make an account. */
const apps = new Map<string, FastifyInstance>();
/** One without email that takes invites alone, as a server does by default. */
let app: FastifyInstance;

function configOf(opts: { email: boolean; autoCreate: boolean }, env: Record<string, string> = {}): Config {
  const { sso, passwordLogin } = ssoConfig(db.url, provider, { OIDC_AUTO_CREATE: String(opts.autoCreate) });
  const base = opts.email ? emailConfig(db.url, env) : ssoConfig(db.url, provider, env);
  return { ...base, sso, passwordLogin };
}

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  await prepareTestDatabase(db.url);
  running = await startOidcProvider();
  provider = running.provider;
  for (const email of [false, true]) {
    for (const autoCreate of [false, true]) {
      const transport = new FakeTransport();
      transport.auto = true;
      apps.set(`${email} ${autoCreate}`, await buildApp({ config: configOf({ email, autoCreate }), pool, log, dist: null, hasher, transport }));
    }
  }
  app = apps.get("false false")!;
});

beforeEach(async () => {
  someoneNew();
  await setSignupMode(owner, "invite");
});

after(async () => {
  for (const one of apps.values()) await one.close();
  await running?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

type Person = { sub: string; name: string; preferred_username: string; email: string; email_verified: boolean };

/** Has the provider sign in a person nobody here has met. */
function someoneNew(change: Partial<OidcProvider["person"]> = {}): Person {
  const name = `new-${randomUUID().slice(0, 8)}`;
  const person = { sub: `sub-${name}`, name: `Name ${name}`, preferred_username: `user-${name}`, email: `${name}@example.com`, email_verified: true };
  provider.person = { ...person, ...change };
  provider.lies = {};
  return person;
}

type Question = { token: string; returned: { state: string }; ask: { kind: string; label: string; name: string; email: string | null } };

/** A trip whose finish asks its question of whoever the provider signs in now. */
async function question(on: FastifyInstance = app): Promise<Question> {
  const trip = await tripTo(on, provider);
  const res = await finishTrip(on, trip);
  assert.equal(res.statusCode, 200, res.body);
  const ask = res.json<Question["ask"]>();
  assert.equal(ask.kind, "ask_new");
  return { token: trip.token, returned: trip.returned, ask };
}

const yes = (fields: Record<string, unknown> = {}) => ({ answer: "new", displayName: "Bree Tealeaf", ...fields });
const code = (res: LightMyRequestResponse): string => (res.statusCode === 200 ? "200" : `${res.statusCode} ${res.json<{ error: string }>().error}`);
const sessionOf = (res: LightMyRequestResponse): string | undefined => res.cookies.find((c) => c.name === "hoard")?.value;
const madeBy = (res: LightMyRequestResponse) => res.json<{ kind: string; account: Account; campaignId?: string }>();

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return (await owner.query<{ n: number }>(`select count(*)::int as n from ${sql}`, values)).rows[0]!.n;
}
const waits = async (q: { token: string }): Promise<boolean> => (await count("sso_flows where token_hash = $1 and subject is not null", [sha256(q.token)])) === 1;
const accountsAt = (email: string) => count("users where email = $1", [email]);
const linksOf = (sub: string) => count("sso_identities where issuer = $1 and subject = $2", [provider.issuer, sub]);
const slots = (key: string) => count("rate_events where key = $1", [key]);
const fill = (key: string, n: number) => owner.query("insert into rate_events (key, at) select $1, now() - interval '1 second' from generate_series(1, $2)", [key, n]);
const signupInvite = async (uses = 1): Promise<{ id: string; token: string }> => {
  const { invite, token } = await mintInvite(owner, { uses, days: 7, note: null });
  return { id: invite.id, token };
};
const usesOf = async (table: "signup_invites" | "campaign_invites", id: string): Promise<number> => (await owner.query<{ uses: number }>(`select uses from ${table} where id = $1`, [id])).rows[0]!.uses;

async function campaignWithInvite(opts: Parameters<typeof seedInvite>[3] = {}): Promise<{ campaign: string; invite: Awaited<ReturnType<typeof seedInvite>> }> {
  const maker = await insertAccount(owner);
  const campaign = await seedCampaign(owner, [[maker, "dm"]]);
  return { campaign, invite: await seedInvite(owner, campaign, maker, opts) };
}

/** An account with a session, as the browser that goes to the provider may hold one. */
async function signedIn(): Promise<{ session: string; account: string }> {
  const account = await insertAccount(owner);
  const session = randomToken();
  await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test', now() + interval '1 day')", [randomUUID(), account, sha256(session)]);
  return { session, account };
}

/** The lines the app wrote since `from`, but for the requests' own. */
const linesSince = (from: number): Record<string, unknown>[] => log.entries().slice(from).filter((l) => l.req === undefined && l.res === undefined);

/** Sends `work` while the owner's transaction holds what `hold` took, does `meanwhile` once it waits, and commits. */
async function whileHeld(hold: (tx: Queryable) => Promise<unknown>, work: () => Promise<LightMyRequestResponse>, meanwhile: (tx: Queryable) => Promise<unknown> = async () => undefined): Promise<LightMyRequestResponse> {
  let pending: Promise<LightMyRequestResponse> | undefined;
  await withTx(owner, async (tx) => {
    await hold(tx);
    pending = work();
    while ((await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    await meanwhile(tx);
  });
  return pending!;
}

describe("the account a yes makes", () => {
  test("has no password, the provider's address confirmed, the name the person gave and one link, and is signed in here", async () => {
    const person = someoneNew();
    const invite = await signupInvite();
    const q = await question();
    assert.deepEqual(q.ask, { kind: "ask_new", label: person.preferred_username, name: person.name, email: person.email });
    assert.deepEqual([await accountsAt(person.email), await linksOf(person.sub)], [0, 0], "the question alone binds nothing");
    const from = log.entries().length;
    const res = await answerTrip(app, q, yes({ invite: invite.token }));
    assert.equal(code(res), "200", res.body);
    const { kind, account } = madeBy(res);
    assert.deepEqual([kind, account.email, account.displayName], ["sign_in", person.email, "Bree Tealeaf"]);
    const { rows } = await owner.query("select u.password_hash, u.email_confirmed_at is not null as confirmed, i.issuer, i.subject, i.label from users u join sso_identities i on i.user_id = u.id where u.id = $1", [account.id]);
    assert.deepEqual(rows, [{ password_hash: null, confirmed: true, issuer: provider.issuer, subject: person.sub, label: person.preferred_username }]);
    const me = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${sessionOf(res)}` } });
    assert.equal(me.json<{ account: Account }>().account.id, account.id);
    assert.deepEqual([await usesOf("signup_invites", invite.id), await waits(q)], [1, false]);
    const session = (await owner.query<{ id: string }>("select id from auth_sessions where user_id = $1", [account.id])).rows[0]!.id;
    assert.deepEqual(
      linesSince(from).map(({ msg, accountId, inviteId, sessionId, method }) => ({ msg, accountId, inviteId, sessionId, method })),
      [
        { msg: "account created", accountId: account.id, inviteId: invite.id, sessionId: undefined, method: undefined },
        { msg: "signed in", accountId: account.id, inviteId: undefined, sessionId: session, method: "sso" },
      ],
    );
    assert.equal((await finishTrip(app, await tripTo(app, provider))).json<{ account: Account }>().account.id, account.id, "and the next trip signs in to it");
  });

  test("joins the campaign its invite is for, by link or code, with the invite's role", async () => {
    for (const by of ["link", "code"] as const) {
      const person = someoneNew();
      const { campaign, invite } = await campaignWithInvite({ role: "viewer" });
      const res = await answerTrip(app, await question(), yes({ ...(by === "link" ? { campaignInvite: invite.token } : { campaignCode: invite.code }), campaignId: campaign }));
      assert.equal(code(res), "200", by);
      const { account, campaignId } = madeBy(res);
      assert.deepEqual([account.email, campaignId], [person.email, campaign]);
      assert.equal(await count("campaign_members where campaign_id = $1 and account_id = $2 and role = 'viewer'", [campaign, account.id]), 1);
      assert.equal(await usesOf("campaign_invites", invite.id), 1);
    }
  });

  test("ends the sign-up links its address had waiting, and signs out whoever the browser was signed in as", async () => {
    const person = someoneNew();
    await owner.query("insert into email_tokens (token_hash, purpose, email, expires_at) values ($1, 'signup', $2, now() + interval '1 day')", [sha256(randomToken()), person.email]);
    const before = await signedIn();
    const res = await answerTrip(app, await question(), yes({ invite: (await signupInvite()).token }), { session: before.session });
    assert.equal(code(res), "200");
    assert.equal(await count("email_tokens where email = $1", [person.email]), 0);
    assert.equal(await count("auth_sessions where user_id = $1", [before.account]), 0);
  });

  test("takes its label and its suggested name from what the provider sends, cleaned, and never suggests an address as a name", async () => {
    const cases: [Partial<OidcProvider["person"]>, { label: string; name: string }][] = [
      [{ preferred_username: "bree", name: "Bree Tealeaf" }, { label: "bree", name: "Bree Tealeaf" }],
      [{ preferred_username: "\u202Ebr\u0000ee\u200B", name: " " }, { label: "bree", name: "" }],
      [{ preferred_username: "bree@example.com", name: "bree@example.com" }, { label: "bree@example.com", name: "" }],
      [{ preferred_username: "x".repeat(300), name: "y".repeat(300) }, { label: "x".repeat(200), name: "" }],
    ];
    for (const [change, expected] of cases) {
      someoneNew(change);
      const { ask } = await question();
      assert.deepEqual({ label: ask.label, name: ask.name }, expected);
    }
  });
});

describe("who may make one", () => {
  // docs/design/sso.md, section 3.1's table. A server without email reads open as invite, and `closed` alone stops the last column.
  const EXPECTED: Record<SignupMode, { signup: string; campaign: string; none: [string, string] }> = {
    invite: { signup: "200", campaign: "200", none: ["403 signup_closed", "200"] },
    open: { signup: "200", campaign: "200", none: ["403 signup_closed", "200"] },
    closed: { signup: "200", campaign: "403 signup_closed", none: ["403 signup_closed", "403 signup_closed"] },
  };
  for (const [mode, expected] of Object.entries(EXPECTED) as [SignupMode, (typeof EXPECTED)[SignupMode]][]) {
    for (const email of [false, true]) {
      test(`${mode} sign-up, on a server ${email ? "with" : "without"} email`, async () => {
        await setSignupMode(owner, mode);
        for (const autoCreate of [false, true]) {
          const on = apps.get(`${email} ${autoCreate}`)!;
          const shown = (await on.inject({ url: "/api/config" })).json<{ sso: unknown }>().sso;
          assert.deepEqual(shown, { name: "Test provider", newAccounts: expected.none[Number(autoCreate) as 0 | 1] === "200" });
          const { campaign, invite } = await campaignWithInvite();
          for (const [holds, fields, answer] of [
            ["a sign-up invite", { invite: (await signupInvite()).token }, expected.signup],
            ["a campaign invite", { campaignInvite: invite.token, campaignId: campaign }, expected.campaign],
            ["no invite", {}, expected.none[Number(autoCreate) as 0 | 1]],
          ] as const) {
            const person = someoneNew();
            const q = await question(on);
            const res = await answerTrip(on, q, yes(fields));
            assert.equal(code(res), answer, `${holds}, OIDC_AUTO_CREATE=${autoCreate}`);
            const made = answer === "200" ? 1 : 0;
            assert.deepEqual([await accountsAt(person.email), await linksOf(person.sub), await waits(q)], [made, made, made === 0], holds);
          }
          assert.equal(await usesOf("campaign_invites", invite.id), expected.campaign === "200" ? 1 : 0);
        }
      });
    }
  }

  test("an address the provider does not call verified makes no account, and the finish says so by leaving it out", async () => {
    for (const change of [{ email_verified: false }, { email_verified: "yes" }, { email: "not an address" }] as Partial<OidcProvider["person"]>[]) {
      const person = someoneNew(change);
      const q = await question();
      assert.equal(q.ask.email, null, JSON.stringify(change));
      const invite = await signupInvite();
      assert.equal(code(await answerTrip(app, q, yes({ invite: invite.token }))), "403 sso_no_email");
      assert.deepEqual([await linksOf(person.sub), await usesOf("signup_invites", invite.id), await accountsAt(person.email)], [0, 0, 0]);
    }
  });

  // A campaign takes 2 members at the least a server may allow, so the full one has a player beside its maker.
  test("an ended invite, a full campaign, another campaign's invite and a spent budget make nothing, and the question waits for another try", async () => {
    const person = someoneNew();
    const q = await question();
    const [ended, other, full] = [await campaignWithInvite({ ended: "revoked" }), await campaignWithInvite(), await campaignWithInvite()];
    await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'player')", [full.campaign, await insertAccount(owner)]);
    const revoked = await signupInvite();
    await owner.query("update signup_invites set revoked_at = now() where id = $1", [revoked.id]);
    const small = await buildApp({ config: configOf({ email: false, autoCreate: false }, { MEMBERS_PER_CAMPAIGN: "2" }), pool, log, dist: null, hasher });
    const ip = freshIp();
    await fill(limitKey.redeemIp(ip), REDEEM_IP.limit);
    try {
      for (const [what, on, fields, from, answer] of [
        ["an ended campaign invite", app, { campaignInvite: ended.invite.token, campaignId: ended.campaign }, {}, "410 invite_gone"],
        ["an ended sign-up invite", app, { invite: revoked.token }, {}, "410 invite_gone"],
        ["another campaign's", app, { campaignInvite: other.invite.token, campaignId: full.campaign }, {}, "410 invite_gone"],
        ["a full campaign", small, { campaignInvite: full.invite.token, campaignId: full.campaign }, {}, "409 campaign_full"],
        ["redeem:ip", app, { campaignInvite: other.invite.token, campaignId: other.campaign }, { ip }, "429 rate_limited"],
      ] as const) {
        const res = await answerTrip(on, q, yes(fields), from);
        assert.equal(code(res), answer, what);
        assert.deepEqual([await waits(q), await accountsAt(person.email), await linksOf(person.sub), sessionOf(res)], [true, 0, 0, undefined], what);
      }
    } finally {
      await small.close();
    }
    assert.equal(code(await answerTrip(app, q, yes({ campaignInvite: other.invite.token, campaignId: other.campaign }))), "200");
  });

  test("with no invite, open sign-up's daily budgets count, and with one they do not", async () => {
    const on = apps.get("false true")!;
    const ip = freshIp();
    assert.equal(code(await answerTrip(on, await question(on), yes(), { ip })), "200");
    assert.equal(await slots(limitKey.signupIp(ip)), 1);
    someoneNew();
    assert.equal(code(await answerTrip(on, await question(on), yes({ invite: (await signupInvite()).token }), { ip })), "200");
    assert.deepEqual([await slots(limitKey.signupIp(ip)), await slots(limitKey.redeemIp(ip))], [1, 1]);
    await fill(limitKey.signupIp(ip), 200);
    const person = someoneNew();
    const q = await question(on);
    const res = await answerTrip(on, q, yes(), { ip });
    assert.deepEqual(res.json(), { error: "rate_limited", limit: "signup:ip" });
    assert.deepEqual([await accountsAt(person.email), await waits(q)], [0, true]);
  });

  test("sign-up closed after the answer's first look still refuses it, and it leaves nothing", { timeout: 20_000 }, async () => {
    const { campaign, invite } = await campaignWithInvite();
    for (const [on, fields, held] of [
      [apps.get("false true")!, {}, limitKey.signupIp],
      [app, { campaignInvite: invite.token, campaignId: campaign }, limitKey.redeemIp],
    ] as const) {
      await setSignupMode(owner, "invite");
      const person = someoneNew();
      const q = await question(on);
      const ip = freshIp();
      const res = await whileHeld(
        (tx) => new SlowLimits(owner).lockedDelay(tx, held(ip)),
        () => answerTrip(on, q, yes(fields), { ip }),
        (tx) => setSignupMode(tx, "closed"),
      );
      assert.equal(code(res), "403 signup_closed");
      assert.deepEqual([await accountsAt(person.email), await slots(held(ip)), await waits(q)], [0, 0, true]);
    }
    assert.equal(await usesOf("campaign_invites", invite.id), 0);
  });
});

describe("an address an account here already has", () => {
  test("answers 409 sso_email_taken, binds nothing, spends no invite, counts as a failed sign-in and uses the question up", async () => {
    const person = someoneNew();
    const id = await insertAccount(owner, { email: person.email });
    const invite = await signupInvite();
    const ip = freshIp();
    const q = await question();
    const res = await answerTrip(app, q, yes({ invite: invite.token }), { ip });
    assert.equal(code(res), "409 sso_email_taken");
    assert.deepEqual([await linksOf(person.sub), await count("auth_sessions where user_id = $1", [id]), await usesOf("signup_invites", invite.id)], [0, 0, 0]);
    assert.deepEqual([await slots(limitKey.signinIp(ip)), await slots(limitKey.redeemIp(ip)), await waits(q)], [1, 0, false]);
    assert.equal(code(await answerTrip(app, q, yes({ invite: invite.token }), { ip })), "400 sso_expired");
  });

  test("past the free failures from one client address, an answer waits before it looks, and leaves the question", async () => {
    const person = someoneNew();
    await insertAccount(owner, { email: person.email });
    const ip = freshIp();
    await fill(limitKey.signinIp(ip), 25);
    const q = await question();
    assert.equal(code(await answerTrip(app, q, yes({ invite: (await signupInvite()).token }), { ip })), "429 rate_limited");
    assert.deepEqual([await waits(q), await slots(limitKey.signinIp(ip))], [true, 25]);
  });
});

describe("which answer acts on which question", () => {
  test("a wrong state, another browser's cookie, an answer before the finish and an old question all answer sso_expired and change nothing", async () => {
    const person = someoneNew();
    const invite = (await signupInvite()).token;
    const under = await tripTo(app, provider);
    assert.equal(code(await answerTrip(app, under, yes({ invite }))), "400 sso_expired", "before the finish");
    assert.equal(code(await finishTrip(app, under)), "200", "which still works");
    const [q, theirs] = [await question(), await question()];
    for (const [what, token, state] of [
      ["no cookie", null, q.returned.state],
      ["a wrong state", q.token, "x"],
      ["another trip's state", q.token, theirs.returned.state],
      ["another browser's cookie", theirs.token, q.returned.state],
      ["a cookie nobody was given", randomToken(), q.returned.state],
    ] as const) {
      for (const answer of [yes({ invite }), { answer: "cancel" }]) {
        const res = await answerTrip(app, { token, returned: { state } }, answer);
        assert.equal(code(res), "400 sso_expired", what);
        assert.deepEqual([res.cookies, await waits(q), await waits(theirs)], [[], true, true], what);
      }
    }
    await owner.query("update sso_flows set created_at = now() - make_interval(secs => $2) where token_hash = $1", [sha256(q.token), TRIP_SECONDS + 1]);
    assert.equal(code(await answerTrip(app, q, yes({ invite }))), "400 sso_expired", "past 10 minutes");
    assert.deepEqual([await accountsAt(person.email), await linksOf(person.sub)], [0, 0]);
  });

  test("an older tab's yes never lands on the person a newer tab asks about", async () => {
    const invite = (await signupInvite()).token;
    const first = someoneNew();
    const older = await question();
    const second = someoneNew();
    const newer = await question();
    // One browser holds one flow cookie, the newer trip's.
    assert.equal(code(await answerTrip(app, { token: newer.token, returned: older.returned }, yes({ invite }))), "400 sso_expired");
    assert.deepEqual([await linksOf(first.sub), await linksOf(second.sub), await waits(newer)], [0, 0, true]);
    assert.equal(madeBy(await answerTrip(app, newer, yes({ invite }))).account.email, second.email);
  });

  test("a second finish answers sso_expired and leaves the question, which keeps the trip's own 10 minutes", async () => {
    const trip = await tripTo(app, provider);
    await owner.query("update sso_flows set created_at = now() - interval '9 minutes' where token_hash = $1", [sha256(trip.token)]);
    const both = await Promise.all([finishTrip(app, trip), finishTrip(app, trip)]);
    assert.deepEqual(both.map(code).sort(), ["200", "400 sso_expired"]);
    assert.equal(code(await finishTrip(app, trip)), "400 sso_expired");
    assert.equal(await waits(trip), true);
    assert.equal(await count("sso_flows where token_hash = $1 and created_at < now() - interval '8 minutes'", [sha256(trip.token)]), 1);
    assert.equal(code(await answerTrip(app, trip, yes({ invite: (await signupInvite()).token }))), "200");
  });

  test("the row says what may be answered, so a yes for a new account never acts on a link's question", async () => {
    const { session, account } = await signedIn();
    const person = someoneNew();
    const q = await question();
    await owner.query("update sso_flows set kind = 'link', email = null, auth_epoch = 0, user_id = $2, session_id = (select id from auth_sessions where token_hash = $3) where token_hash = $1", [sha256(q.token), account, sha256(session)]);
    assert.equal(code(await answerTrip(app, q, yes({ invite: (await signupInvite()).token }), { session })), "400 sso_expired");
    assert.deepEqual([await linksOf(person.sub), await waits(q)], [0, true]);
  });

  test("a question from before the owner changed the provider answers sso_expired", async () => {
    const person = someoneNew();
    const q = await question();
    await owner.query("update sso_flows set issuer = 'https://old.example.com' where token_hash = $1", [sha256(q.token)]);
    assert.equal(code(await answerTrip(app, q, yes({ invite: (await signupInvite()).token }))), "400 sso_expired");
    assert.equal(await accountsAt(person.email), 0);
  });

  test("Cancel ends the question and nothing else, and a second one is quiet", async () => {
    const [q, other] = [await question(), await question()];
    const res = await answerTrip(app, q, { answer: "cancel" });
    assert.deepEqual([res.statusCode, res.body, res.cookies], [204, "", []]);
    assert.deepEqual([await waits(q), await waits(other)], [false, true]);
    assert.equal((await answerTrip(app, q, { answer: "cancel" })).statusCode, 204);
    assert.equal(code(await answerTrip(app, q, yes({ invite: (await signupInvite()).token }))), "400 sso_expired");
    const under = await tripTo(app, provider);
    assert.equal((await answerTrip(app, under, { answer: "cancel" })).statusCode, 204);
    assert.equal(code(await finishTrip(app, under)), "200", "a trip under way is no question");
  });

  test("a body that fails its schema answers invalid_body and leaves the question", async () => {
    const q = await question();
    for (const [body, field] of [
      [{ answer: "maybe" }, "answer"],
      [yes({ displayName: " " }), "displayName"],
      [yes({ displayName: undefined }), "displayName"],
      [yes({ invite: randomToken(), campaignInvite: randomToken(), campaignId: randomUUID() }), "invite"],
      [yes({ campaignInvite: randomToken() }), "campaignId"],
      [yes({ campaignId: randomUUID() }), "campaignId"],
      [yes({ state: undefined }), "state"],
    ] as [Record<string, unknown>, string][]) {
      assert.deepEqual((await answerTrip(app, q, body)).json(), { error: "invalid_body", field });
    }
    assert.equal(await waits(q), true);
  });
});

describe("two at once", () => {
  test("two first sign-ins of one person, in two tabs, make one account, spend one use and both sign in to it", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const person = someoneNew();
      const invite = await signupInvite(2);
      const tabs = [await question(), await question()];
      const both = await Promise.all(tabs.map((q) => answerTrip(app, q, yes({ invite: invite.token }))));
      assert.deepEqual(both.map(code), ["200", "200"]);
      assert.equal(new Set(both.map((res) => madeBy(res).account.id)).size, 1);
      assert.deepEqual([await accountsAt(person.email), await linksOf(person.sub), await usesOf("signup_invites", invite.id)], [1, 1, 1]);
      for (const q of tabs) assert.equal(await waits(q), false);
    }
  });

  test("two yeses to one question make one account, and the other answers sso_expired", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const person = someoneNew();
      const invite = await signupInvite(2);
      const q = await question();
      const both = await Promise.all([1, 2].map(() => answerTrip(app, q, yes({ invite: invite.token }))));
      assert.deepEqual(both.map(code).sort(), ["200", "400 sso_expired"]);
      assert.deepEqual([await accountsAt(person.email), await linksOf(person.sub), await usesOf("signup_invites", invite.id)], [1, 1, 1]);
    }
  });

  test("a link saved while the yes makes the account wins: no account, seat or use of the invite stays, and the person signs in to the linked account", { timeout: 20_000 }, async () => {
    const person = someoneNew();
    const linked = await insertAccount(owner);
    const { campaign, invite } = await campaignWithInvite();
    const q = await question();
    const ip = freshIp();
    const users = await count("users");
    // The link is not committed as the yes looks for one, so the yes meets the table's key alone.
    const res = await whileHeld(
      (tx) => tx.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, 'bree')", [provider.issuer, person.sub, linked]),
      () => answerTrip(app, q, yes({ campaignInvite: invite.token, campaignId: campaign }), { ip }),
    );
    assert.equal(code(res), "200", res.body);
    assert.deepEqual([madeBy(res).account.id, madeBy(res).campaignId], [linked, undefined]);
    assert.deepEqual([await count("users"), await accountsAt(person.email), await linksOf(person.sub)], [users, 0, 1]);
    assert.deepEqual([await usesOf("campaign_invites", invite.id), await count("campaign_members where campaign_id = $1", [campaign]), await waits(q)], [0, 1, false]);
    assert.equal(await slots(limitKey.redeemIp(ip)), 0);
    // The rollback put the question back, so the sign-in used it up itself.
    assert.equal(code(await answerTrip(app, q, yes({ campaignInvite: invite.token, campaignId: campaign }))), "400 sso_expired");
  });

  test("a yes for a person linked meanwhile signs in to that account and spends no invite", async () => {
    const q = await question();
    const linked = await insertAccount(owner);
    await linkIdentity(owner, provider, linked);
    const invite = await signupInvite();
    const res = await answerTrip(app, q, yes({ invite: invite.token }));
    assert.equal(madeBy(res).account.id, linked);
    assert.deepEqual([await usesOf("signup_invites", invite.id), await waits(q)], [0, false]);
    assert.equal(code(await answerTrip(app, q, yes({ invite: invite.token }))), "400 sso_expired");
  });
});
