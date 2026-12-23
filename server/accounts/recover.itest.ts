import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { SsoFinished } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import type { SessionLog } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { answerTrip, finishTrip, tripTo } from "../fixtures/ssoTrips.ts";
import { assertUnlogged, call, code, cookieSet, PASSWORD, startSsoBench, type Member, type SsoBench } from "../fixtures/ssoBench.ts";
import { linkToken, mailSettled } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { ADMIN_RESET_MINUTES, mintConfirmLink, mintEmailChangeLink, mintResetLink } from "./emailLinks.ts";
import { recoverAccount } from "./recover.ts";

/**
 * Taking an account back with the admin command's `recover`
 * (docs/design/sso.md, D-261223-517 and 518): what somebody else who gets
 * into the account holds, or is doing as it runs, is worth nothing after
 * it, and they can't end the link it made. With the person's own address,
 * the mailbox somebody moved the account to is worth nothing either.
 */

const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";

let bench: SsoBench;
/** Passwords on, passwords off, on with email, and without single sign-on. */
let on: FastifyInstance;
let off: FastifyInstance;
let mailing: Awaited<ReturnType<SsoBench["server"]>>;
let none: FastifyInstance;

before(async () => {
  bench = await startSsoBench();
  bench.canaries.push(NEW_PASSWORD);
  ({ app: on } = await bench.server());
  ({ app: off } = await bench.server({ passwordLogin: false }));
  mailing = await bench.server({ email: true });
  none = await buildApp({ config: { ...bench.configOf(), sso: null }, pool: bench.pool, log: new LogCapture(), dist: null, hasher: bench.hasher });
});

beforeEach(() => {
  bench.someoneNew();
});

after(async () => {
  await none?.close();
  await bench?.close();
});

/** The lines `recover` writes. */
const lines: Record<string, unknown>[] = [];
const log: SessionLog = { info: (fields, msg) => void lines.push({ msg, ...fields }) };
const recover = (who: Member, email?: string) => withTx(bench.owner, (tx) => recoverAccount(tx, who.id, ADMIN_RESET_MINUTES, log, { email }));
const newAddress = (): string => {
  const address = `own-${randomUUID().slice(0, 8)}@example.com`;
  bench.canaries.push(address);
  return address;
};
const epochOf = async (who: Member): Promise<number> => (await bench.owner.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1", [who.id])).rows[0]!.auth_epoch;
const sessionOf = async (who: Member): Promise<string> => (await bench.owner.query<{ id: string }>("select id from auth_sessions where user_id = $1 limit 1", [who.id])).rows[0]!.id;
const open = (app: FastifyInstance, token: string, purpose: "reset" | "confirm") => call(app, "POST", "/api/email-links/check", { body: { token, purpose } });
const reset = (app: FastifyInstance, token: string) => call(app, "POST", "/api/password/reset", { body: { token, password: NEW_PASSWORD } });
const forgot = (email: string) => call(mailing.app, "POST", "/api/password/forgot", { body: { email } });
const addressOf = async (who: Member): Promise<string> => (await bench.owner.query<{ email: string }>("select email from users where id = $1", [who.id])).rows[0]!.email;
const signIn = (app: FastifyInstance, who: Member, password = PASSWORD) => call(app, "POST", "/api/sign-in", { body: { email: who.email, password } });
const changeLink = async (who: Member): Promise<string> => {
  const change = { accountId: who.id, epoch: await epochOf(who), sessionId: await sessionOf(who) };
  return (await withTx(bench.pool, (tx) => mintEmailChangeLink(tx, change, `canary-${randomUUID().slice(0, 8)}@example.com`)))!;
};
const confirmLink = async (who: Member): Promise<string> => (await withTx(bench.pool, (tx) => mintConfirmLink(tx, who.id, who.email)))!;
const resetLinkOf = async (who: Member, byOwner = false): Promise<string> => (await withTx(bench.pool, (tx) => mintResetLink(tx, who.id, 30, { byOwner })))!.token;

/** What is left of the ways in: the password, links to a provider, sessions, trips, fresh sign-ins there, and links by email or printed. */
async function waysIn(who: Member): Promise<Record<string, number>> {
  const of = (table: string) => bench.count(`${table} where user_id = $1`, [who.id]);
  return {
    password: await bench.count("users where id = $1 and password_hash is not null", [who.id]),
    links: await of("sso_identities"),
    sessions: await of("auth_sessions"),
    trips: await of("sso_flows"),
    proofs: await of("sso_proofs"),
    emailed: await bench.count("email_tokens where user_id = $1 and not by_owner", [who.id]),
    printed: await bench.count("email_tokens where user_id = $1 and by_owner", [who.id]),
  };
}
const ONLY_THE_LINK = { password: 0, links: 0, sessions: 0, trips: 0, proofs: 0, emailed: 0, printed: 1 };

/** A fresh sign-in at the provider for a change, with passwords off, which an account with a password may use too. */
async function proofFor(session: string, change: "password" | "delete"): Promise<string> {
  const res = await finishTrip(off, await tripTo(off, bench.provider, { session, start: { kind: "confirm", change } }), { session });
  const proof = cookieSet(res, "hoard-sso-proof");
  assert.ok(proof, res.body);
  bench.canaries.push(proof);
  return proof;
}

test("nothing somebody else had of the account opens it any longer, whatever it had and however the server signs people in", async () => {
  for (const [password, linked] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const at = `password ${password}, linked ${linked}`;
    bench.someoneNew();
    const who = await bench.member({ password, linked });
    const sessions = [await bench.device(who), await bench.device(who)];
    const campaign = await seedCampaign(bench.owner, [[who.id, "dm"]]);
    const proof = linked ? await proofFor(sessions[0]!, "delete") : null;
    const trips = [
      ...(linked ? [await tripTo(off, bench.provider, { session: sessions[1]!, start: { kind: "confirm", change: "password" } })] : []),
      ...(password && !linked ? [await tripTo(on, bench.provider, { session: sessions[1]!, start: { kind: "link", password: PASSWORD } })] : []),
    ];
    const signingIn = await tripTo(on, bench.provider);
    const links = { reset: [await resetLinkOf(who)], confirm: [await confirmLink(who), await changeLink(who)] };
    const before = await waysIn(who);
    assert.deepEqual([before.password, before.links, before.sessions, before.proofs, before.emailed], [Number(password), Number(linked), 2, Number(linked), 3], at);

    lines.length = 0;
    const { token, devices } = await recover(who);
    bench.canaries.push(token);
    assert.equal(devices, 2, at);
    assert.deepEqual(await waysIn(who), ONLY_THE_LINK, at);
    assert.deepEqual(lines, [{ msg: "sessions ended", accountId: who.id, count: 2, reason: "recovered" }, { msg: "account recovered", accountId: who.id }], at);

    for (const [mode, app] of Object.entries({ on, off, none })) {
      const where = `${at}, ${mode}`;
      for (const session of sessions) assert.equal(code(await call(app, "GET", "/api/account", { session })), "401 no_session", where);
      assert.ok((await signIn(app, who)).statusCode >= 400, where);
      if (proof !== null) assert.equal(code(await call(app, "DELETE", "/api/account", { session: sessions[0], cookies: { "hoard-sso-proof": proof }, body: {} })), "401 no_session", where);
      assert.equal(code(await open(app, links.reset[0]!, "reset")), "410 link_gone", where);
      for (const link of links.confirm) assert.equal(code(await call(app, "POST", "/api/email/confirm", { body: { token: link } })), "410 link_gone", where);
      assert.equal(code(await open(app, token, "reset")), "200", where);
    }
    for (const trip of trips) assert.equal(code(await finishTrip(on, trip, { session: sessions[1]! })), "400 sso_expired", at);
    assert.equal((await finishTrip(on, signingIn)).json<SsoFinished>().kind, "ask_new", "the provider's person is nobody here");

    // The person sets a password, and has the account with everything in it.
    const app = linked ? off : on;
    const done = await reset(app, token);
    if (linked) assert.equal(code(await call(app, "GET", "/api/account", { session: cookieSet(done) })), "200", at);
    else assert.deepEqual([code(done), code(await signIn(app, who, NEW_PASSWORD))], ["204", "200"], at);
    assert.equal(await bench.count("campaign_members where campaign_id = $1 and account_id = $2", [campaign, who.id]), 1, at);
    assert.equal(code(await open(on, token, "reset")), "410 link_gone", "once");
  }
});

/** What somebody in the account may be doing as `recover` runs. Each has passed every check it makes before it waits for the account's row. */
const DOING: Record<string, { member: Parameters<SsoBench["member"]>[0]; begin: (who: Member, session: string) => Promise<() => Promise<LightMyRequestResponse>> }> = {
  "a sign-in with the password": { member: {}, begin: async (who) => () => signIn(on, who) },
  "a sign-in at the provider": {
    member: { password: false, linked: true },
    begin: async () => {
      const trip = await tripTo(on, bench.provider);
      return () => finishTrip(on, trip);
    },
  },
  "a new password, with the old one": { member: {}, begin: async (_who, session) => () => call(on, "POST", "/api/account/password", { session, body: { password: PASSWORD, newPassword: NEW_PASSWORD } }) },
  "a first password, with a fresh sign-in": {
    member: { password: false, linked: true },
    begin: async (_who, session) => {
      const proof = await proofFor(session, "password");
      return () => call(on, "POST", "/api/account/password", { session, cookies: { "hoard-sso-proof": proof }, body: { newPassword: NEW_PASSWORD } });
    },
  },
  "a fresh sign-in at the provider": {
    member: { password: false, linked: true },
    begin: async (_who, session) => {
      const trip = await tripTo(on, bench.provider, { session, start: { kind: "confirm", change: "password" } });
      return () => finishTrip(on, trip, { session });
    },
  },
  "a link to the provider": {
    member: {},
    begin: async (_who, session) => {
      const trip = await tripTo(on, bench.provider, { session, start: { kind: "link", password: PASSWORD } });
      assert.equal((await finishTrip(on, trip, { session })).json<SsoFinished>().kind, "ask_link");
      return () => answerTrip(on, trip, { answer: "link" }, { session });
    },
  },
  "an email change's link": {
    member: {},
    begin: async (who) => {
      const token = await changeLink(who);
      return () => call(on, "POST", "/api/email/confirm", { body: { token } });
    },
  },
  "a confirmation's link": {
    member: {},
    begin: async (who) => {
      const token = await confirmLink(who);
      return () => call(on, "POST", "/api/email/confirm", { body: { token } });
    },
  },
  "a reset by an earlier link": {
    member: {},
    begin: async (who) => {
      const token = await resetLinkOf(who);
      return () => reset(on, token);
    },
  },
  "a request to change the email address": {
    member: {},
    begin: async (_who, session) => () => call(mailing.app, "POST", "/api/account/email", { session, body: { email: `canary-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD } }),
  },
};

describe("what somebody in the account does as it runs", () => {
  /** Runs `first`, then `second`, each from where it waits for the account's row. */
  async function inTurn(who: Member, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<void> {
    const running: Promise<unknown>[] = [];
    await withTx(bench.owner, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [who.id]);
      for (const work of [first, second]) {
        running.push(work());
        const until = Date.now() + 10_000;
        while ((await bench.count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) < running.length) {
          assert.ok(Date.now() < until, "both wait for the account's row");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
    });
    await Promise.all(running);
    await mailSettled(mailing.app);
  }

  for (const [doing, { member, begin }] of Object.entries(DOING)) {
    test(`${doing}: before it or after it, only the owner's link is left`, { timeout: 60_000 }, async () => {
      for (const [before, moves] of [[true, false], [false, false], [true, true], [false, true]]) {
        bench.someoneNew();
        const who = await bench.member(member);
        const act = await begin(who, await bench.device(who));
        let token = "";
        const own = moves ? newAddress() : undefined;
        const recovering = async () => void ({ token } = await recover(who, own));
        await inTurn(who, before ? act : recovering, before ? recovering : act);
        bench.canaries.push(token);
        assert.deepEqual(await waysIn(who), ONLY_THE_LINK, before ? "it came first" : "it came second");
        assert.equal(code(await open(on, token, "reset")), "200");
        // Done once more with nothing in its way, it changes nothing either.
        await act();
        await mailSettled(mailing.app);
        assert.deepEqual([await waysIn(who), code(await open(on, token, "reset"))], [ONLY_THE_LINK, "200"], "again after it");
        if (own !== undefined) assert.equal(await addressOf(who), own, "and moves the address nowhere");
      }
    });
  }

  test("a request for a link by mail, from whoever reads the mail at the address it takes away", { timeout: 60_000 }, async () => {
    for (const before of [true, false]) {
      const who = await bench.member();
      const own = newAddress();
      let token = "";
      const act = async () => assert.equal(code(await forgot(who.email)), "202");
      const recovering = async () => void ({ token } = await recover(who, own));
      await inTurn(who, before ? act : recovering, before ? recovering : act);
      bench.canaries.push(token);
      const mailed = (await bench.mailTo(mailing, who.email)).map((mail) => linkToken(mail, "/reset"));
      bench.canaries.push(...mailed);
      assert.equal(mailed.length, before ? 1 : 0);
      for (const link of mailed) assert.equal(code(await open(on, link, "reset")), "410 link_gone");
      assert.deepEqual([await waysIn(who), code(await open(on, token, "reset"))], [ONLY_THE_LINK, "200"]);
    }
  });
});

test("with the person's own address, nobody at the old one can ask for a link, and the owner's opens the account at the new one", async () => {
  const who = await bench.member({ linked: true });
  const own = newAddress();
  lines.length = 0;
  const { token } = await recover(who, own);
  bench.canaries.push(token);
  assert.deepEqual(lines.map(({ msg }) => msg), ["email changed", "account recovered"]);
  assert.equal(await bench.count("users where id = $1 and email = $2 and email_confirmed_at is null", [who.id, own]), 1, "the owner alone vouches for it");
  assert.deepEqual([(await bench.mailTo(mailing, who.email)).length, (await bench.mailTo(mailing, own)).length], [0, 0], "nobody is told");

  // Whoever reads the mail at the old address is answered as anybody is who gives an address with no account.
  const unknown = newAddress();
  const [atOld, atUnknown] = [await forgot(who.email), await forgot(unknown)];
  assert.deepEqual([atOld.statusCode, atOld.body], [atUnknown.statusCode, atUnknown.body]);
  assert.deepEqual([(await bench.mailTo(mailing, who.email)).length, (await bench.mailTo(mailing, unknown)).length], [0, 0]);
  assert.deepEqual(await waysIn(who), ONLY_THE_LINK);

  assert.equal(code(await reset(mailing.app, token)), "204");
  assert.deepEqual([(await bench.mailTo(mailing, who.email)).length, (await bench.mailTo(mailing, own)).length], [0, 1], "the mail about the reset goes to the person");
  assert.equal(code(await signIn(on, who, NEW_PASSWORD)), "401 wrong_sign_in", "the old address signs nobody in");
  assert.equal(code(await signIn(on, { ...who, email: own }, NEW_PASSWORD)), "200");
});

test("an address another account uses, or a failure after the move, changes nothing at all and logs nothing", async () => {
  const [who, other] = [await bench.member({ linked: true }), await bench.member()];
  await bench.device(who);
  await resetLinkOf(who);
  const rowOf = async () => (await bench.owner.query("select * from users where id = $1", [who.id])).rows[0];
  const before = [await rowOf(), await waysIn(who)];
  lines.length = 0;
  await assert.rejects(recover(who, other.email), { code: "email_taken" });
  assert.deepEqual([await rowOf(), await waysIn(who), lines], [...before, []]);

  // Nor does one that fails at the very end, and the log tells of nothing that was rolled back.
  await assert.rejects(
    withTx(bench.owner, async (tx) => {
      await recoverAccount(tx, who.id, ADMIN_RESET_MINUTES, log, { email: newAddress() });
      throw new Error("the commit never came");
    }),
    { message: "the commit never came" },
  );
  assert.deepEqual([await rowOf(), await waysIn(who), lines], [...before, []]);
});

test("Forgot password, which anybody who knows the address can press, leaves the owner's link working beside the one it mails", async () => {
  const who = await bench.member();
  const { token } = await recover(who);
  bench.canaries.push(token);
  const mail = async (): Promise<string> => {
    assert.equal(code(await forgot(who.email)), "202");
    const mailed = linkToken((await bench.mailTo(mailing, who.email)).at(-1), "/reset");
    bench.canaries.push(mailed);
    return mailed;
  };
  const [first, second] = [await mail(), await mail()];
  const works = async () => Promise.all([token, first, second].map(async (link) => code(await open(on, link, "reset"))));
  assert.deepEqual(await works(), ["200", "410 link_gone", "200"], "a newer mail ends the one before it alone");
  assert.equal(code(await reset(on, second)), "204");
  assert.deepEqual(await works(), ["410 link_gone", "410 link_gone", "410 link_gone"], "and a reset ends them all");
  const printed = await resetLinkOf(who, true);
  const mailed = await mail();
  const newer = await resetLinkOf(who, true);
  bench.canaries.push(printed, newer);
  assert.deepEqual(await Promise.all([printed, mailed, newer].map(async (link) => code(await open(on, link, "reset")))), ["410 link_gone", "410 link_gone", "200"], "the owner's next link ends every one before it");
});

test("no line of the log holds a token, an address or a password", () => {
  assertUnlogged(bench.log, bench.canaries);
});
