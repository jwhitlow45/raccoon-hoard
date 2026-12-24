import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { sha256 } from "#core/server/tokens.ts";
import type { Account, AccountSso, SsoFinished } from "#shared/accounts.ts";
import { mintInvite } from "../accounts/invites.ts";
import { limitKey, SSO_START } from "../auth/budgets.ts";
import { mintResetLink } from "../accounts/emailLinks.ts";
import { withTx } from "../auth/tx.ts";
import { assertUnlogged, call, code, cookieSet, PASSWORD, startSsoBench, type Member, type SsoBench } from "../fixtures/ssoBench.ts";
import { answerTrip, finishTrip, linkIdentity, pageOf, startTrip, tripTo } from "../fixtures/ssoTrips.ts";
import { freshIp, linkToken } from "../itesting.ts";
import { tripSecrets } from "../sso/trips.ts";

/**
 * Linking an account to its person at the provider, unlinking it, and what
 * a password change and a reset do to the link (docs/design/sso.md,
 * sections 3.2 and 7).
 */

const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";

let bench: SsoBench;
let app: FastifyInstance;

before(async () => {
  bench = await startSsoBench();
  bench.canaries.push(NEW_PASSWORD);
  ({ app } = await bench.server());
});

beforeEach(() => {
  bench.someoneNew();
});

after(async () => {
  await bench?.close();
});

type Browser = { session: string };
type Question = { token: string; returned: { state: string }; ask: Extract<SsoFinished, { kind: "ask_link" }> };

const linkStart = (password = PASSWORD) => ({ kind: "link", password });
const yes = { answer: "link" };

/** An account with a password and the device its person holds. */
async function someone(opts: Parameters<SsoBench["member"]>[0] = {}): Promise<Browser & { who: Member }> {
  const who = await bench.member(opts);
  return { who, session: await bench.device(who) };
}

async function linkTrip({ session }: Browser, on = app): ReturnType<typeof tripTo> {
  const trip = await tripTo(on, bench.provider, { session, start: linkStart() });
  const { state, nonce, verifier } = tripSecrets(trip.token);
  bench.canaries.push(trip.token, state, nonce, verifier, trip.returned.code ?? "");
  return trip;
}

/** A link's trip as far as its question. */
async function question(browser: Browser, on = app): Promise<Question> {
  const trip = await linkTrip(browser, on);
  const res = await finishTrip(on, trip, browser);
  assert.equal(res.statusCode, 200, res.body);
  const ask = res.json<SsoFinished>();
  assert.equal(ask.kind, "ask_link");
  return { token: trip.token, returned: trip.returned, ask: ask as Question["ask"] };
}

const waits = async (q: { token: string }): Promise<boolean> => (await bench.count("sso_flows where token_hash = $1 and subject is not null", [sha256(q.token)])) === 1;
const shown = async ({ session }: Browser): Promise<AccountSso["link"]> => (await call(app, "GET", "/api/account/sso", { session })).json<AccountSso>().link;
const changePassword = (session: string, on = app) => call(on, "POST", "/api/account/password", { session, body: { password: PASSWORD, newPassword: NEW_PASSWORD } });
const signIn = async (on = app): Promise<LightMyRequestResponse> => finishTrip(on, await tripTo(on, bench.provider));
const dropLink = (browser: Browser, password = PASSWORD, on = app) => call(on, "DELETE", "/api/account/sso", { session: browser.session, body: { password } });

describe("linking", () => {
  test("asks for the password, then a sign-in a minute old, then a yes, and only the yes binds the person", async () => {
    const browser = await someone();
    const other = await bench.device(browser.who);
    assert.equal(await shown(browser), null);

    const trip = await linkTrip(browser);
    const asked = new URL(trip.url).searchParams;
    assert.deepEqual([asked.get("max_age"), asked.get("claims"), asked.get("prompt")], ["60", null, null]);
    const finished = await finishTrip(app, trip, browser);
    const { sub, preferred_username: label, email } = bench.provider.person;
    assert.deepEqual(finished.json(), { kind: "ask_link", label, email });
    assert.deepEqual(finished.cookies, [], "no answer touches a cookie");
    assert.deepEqual(await bench.linksOf(browser.who), [], "nothing is bound before the yes");
    assert.equal((await signIn()).json<SsoFinished>().kind, "ask_new", "and the person signs in to nothing yet");

    const from = bench.log.entries().length;
    const res = await answerTrip(app, trip, yes, browser);
    assert.deepEqual([code(res), res.json(), res.cookies], ["200", { kind: "link" }, []]);
    assert.deepEqual(await bench.linksOf(browser.who), [sub]);
    assert.deepEqual(
      bench.linesSince(from).map(({ msg, accountId }) => ({ msg, accountId })),
      [{ msg: "sso linked", accountId: browser.who.id }],
    );
    const link = await shown(browser);
    assert.ok(link);
    assert.equal(link.label, label);
    assert.ok(Math.abs(Date.parse(link.linkedAt) - Date.now()) < 60_000);
    assert.deepEqual([await bench.lives(browser.session), await bench.lives(other)], [true, true], "linking ends no session");

    const signedIn = await signIn();
    assert.equal(signedIn.json<{ account: { id: string } }>().account.id, browser.who.id);
    const byPassword = await call(app, "POST", "/api/sign-in", { body: { email: browser.who.email, password: PASSWORD } });
    assert.equal(code(byPassword), "200", "the password keeps working too");
  });

  test("the question gives the provider's address as the person's to read, verified or not, and nothing without one", async () => {
    const browser = await someone();
    bench.someoneNew({ email_verified: false });
    assert.equal((await question(browser)).ask.email, bench.provider.person.email);
    const person = bench.someoneNew();
    bench.provider.person = { sub: person.sub, preferred_username: person.preferred_username! };
    assert.equal((await question(browser)).ask.email, null);
    bench.someoneNew({ email: "bree\u202e@example.com" });
    assert.equal((await question(browser)).ask.email, "bree@example.com", "without characters that turn the text around them");
    const longest = `${"b".repeat(64)}@${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(57)}.org`;
    assert.equal(longest.length, 254);
    bench.someoneNew({ email: longest });
    assert.equal((await question(browser)).ask.email, longest, "whole, as long as an address may be");
    bench.someoneNew({ email: `b${longest}` });
    assert.equal((await question(browser)).ask.email, null, "and none cut short");
  });

  test("starts only with a session and its account's password, which counts as any other try of it", async () => {
    assert.equal(code(await startTrip(app, {}, linkStart())), "401 no_session");
    const browser = await someone();
    const wrong = await startTrip(app, browser, linkStart("not-the-password-of-this-one"));
    assert.deepEqual([code(wrong), wrong.cookies], ["403 wrong_password", []]);
    assert.equal(await bench.count("rate_events where key = $1", [limitKey.reauthTry(browser.who.id)]), 1);
    assert.equal(await bench.count("rate_events where key = $1", [limitKey.reauth(browser.who.id)]), 1);
    const none = await someone({ password: false });
    assert.equal(code(await startTrip(app, none, linkStart())), "403 wrong_password");
    assert.equal((await startTrip(app, browser, { kind: "link" })).json<{ field: string }>().field, "password");
    assert.equal(await bench.count("sso_flows where user_id = any($1)", [[browser.who.id, none.who.id]]), 0);
  });

  test("an account with a link is told so before its password costs a try, at the finish and at the yes too", async () => {
    const browser = await someone({ linked: true });
    assert.equal(code(await startTrip(app, browser, linkStart("whatever"))), "409 sso_linked");
    assert.equal(await bench.count("rate_events where key = $1", [limitKey.reauthTry(browser.who.id)]), 0);

    const other = await someone();
    bench.someoneNew();
    const [first, second] = [await question(other), await linkTrip(other)];
    assert.equal(code(await answerTrip(app, first, yes, other)), "200");
    bench.someoneNew();
    assert.equal(code(await finishTrip(app, second, other)), "409 sso_linked");

    const third = await someone();
    const [q1, q2] = [await question(third), await question(third)];
    assert.equal(code(await answerTrip(app, q1, yes, third)), "200");
    assert.equal(code(await answerTrip(app, q2, yes, third)), "409 sso_linked");
    assert.equal((await bench.linksOf(third.who)).length, 1);
  });

  test("a person another account has is refused by name, at the finish and at the yes, and that account keeps them", async () => {
    const holder = await bench.member({ linked: true });
    const { sub, preferred_username: label } = bench.provider.person;
    const browser = await someone();
    const trip = await linkTrip(browser);
    const early = await finishTrip(app, trip, browser);
    assert.deepEqual([early.statusCode, early.json()], [409, { error: "sso_taken", label }]);
    assert.equal(await waits(trip), false);

    bench.someoneNew();
    const q = await question(browser);
    const quicker = await bench.member({ linked: true });
    const late = await answerTrip(app, q, yes, browser);
    assert.deepEqual([late.statusCode, late.json()], [409, { error: "sso_taken", label: bench.provider.person.preferred_username }]);
    assert.deepEqual([await bench.linksOf(holder), await bench.linksOf(quicker), await bench.linksOf(browser.who)], [[sub], [bench.provider.person.sub], []]);
  });

  test("a link at an earlier provider counts for nothing and goes when a new one is saved", async () => {
    const browser = await someone();
    await bench.owner.query("insert into sso_identities (issuer, subject, user_id, label) values ('https://old.example.com', 'old', $1, 'old')", [browser.who.id]);
    assert.equal(await shown(browser), null);
    assert.equal(code(await answerTrip(app, await question(browser), yes, browser)), "200");
    assert.deepEqual(await bench.linksOf(browser.who), [bench.provider.person.sub]);
  });
});

describe("whose trip it is", () => {
  test("only the session that began it finishes it and says yes, whoever holds the trip's cookie", async () => {
    const browser = await someone();
    const same = { session: await bench.device(browser.who) };
    const stranger = await someone();
    for (const from of [{}, same, stranger]) {
      assert.equal(code(await finishTrip(app, await linkTrip(browser), from)), "400 sso_expired");
      const q = await question(browser);
      assert.equal(code(await answerTrip(app, q, yes, from)), "400 sso_expired");
      assert.equal(await waits(q), true, "the question waits for its own session");
    }
    assert.deepEqual([await bench.linksOf(browser.who), await bench.linksOf(stranger.who)], [[], []]);
  });

  test("a session that ends takes its trips and questions with it", async () => {
    const browser = await someone();
    const [trip, q] = [await linkTrip(browser), await question(browser)];
    assert.equal(code(await call(app, "DELETE", "/api/session", { session: browser.session })), "204");
    assert.equal(await bench.count("sso_flows where user_id = $1", [browser.who.id]), 0);
    assert.deepEqual([code(await finishTrip(app, trip, browser)), code(await answerTrip(app, q, yes, browser))], ["400 sso_expired", "400 sso_expired"]);
  });

  test("a sign-out in the browser of a trip whose finish waits for the provider leaves no question, though the session goes on", async () => {
    const browser = await someone();
    const trip = await linkTrip(browser);
    // The sign-out holds the trip's cookie alone, as when another sign-in there took the session's place.
    const res = await bench.provider.whileAsked("/token", () => finishTrip(app, trip, browser), () => call(app, "DELETE", "/api/session", { cookies: { "hoard-sso": trip.token } }));
    assert.deepEqual([code(res), await waits(trip), await bench.lives(browser.session)], ["400 sso_expired", false, true]);
  });

  test("a password change since the start voids both, though the session goes on", async () => {
    const browser = await someone();
    const [trip, q] = [await linkTrip(browser), await question(browser)];
    const changed = await changePassword(browser.session);
    assert.equal(code(changed), "200");
    const now = { session: cookieSet(changed)! };
    assert.deepEqual([code(await finishTrip(app, trip, now)), code(await answerTrip(app, q, yes, now))], ["400 sso_expired", "400 sso_expired"]);
    assert.deepEqual(await bench.linksOf(browser.who), []);
  });

  test("a password change that commits while the yes waits for the account wins", { timeout: 20_000 }, async () => {
    const browser = await someone();
    const q = await question(browser);
    const res = await bench.whileHeld(
      (tx) => tx.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [browser.who.id]),
      () => answerTrip(app, q, yes, browser),
    );
    assert.equal(code(res), "400 sso_expired");
    assert.deepEqual(await bench.linksOf(browser.who), []);
  });

  test("a yes to a link never answers a sign-in's question, with a session there or without", async () => {
    const browser = await someone();
    const trip = await tripTo(app, bench.provider, browser);
    assert.equal((await finishTrip(app, trip, browser)).json<SsoFinished>().kind, "ask_new");
    for (const from of [browser, {}]) assert.equal(code(await answerTrip(app, trip, yes, from)), "400 sso_expired");
    assert.deepEqual([await bench.linksOf(browser.who), await waits(trip)], [[], true]);
  });

  test("a yes for a new account never answers a link's question", async () => {
    const browser = await someone();
    const q = await question(browser);
    const { token: invite } = await mintInvite(bench.owner, { uses: 1, days: 7, note: null });
    assert.equal(code(await answerTrip(app, q, { answer: "new", displayName: "Bree", invite }, browser)), "400 sso_expired");
    assert.deepEqual([await bench.count("users where email = $1", [bench.provider.person.email]), await waits(q)], [0, true]);
  });

  test("a sign-out while the start waits for the account leaves no trip", { timeout: 20_000 }, async () => {
    const browser = await someone();
    const res = await bench.whileHeld(
      (tx) => tx.query("select 1 from users where id = $1 for update", [browser.who.id]),
      () => startTrip(app, browser, linkStart()),
      (tx) => tx.query("delete from auth_sessions where user_id = $1", [browser.who.id]),
    );
    assert.deepEqual([code(res), res.cookies], ["401 no_session", []]);
    assert.equal(await bench.count("sso_flows where user_id = $1", [browser.who.id]), 0);
  });

  test("a start past its address's budget never tries the password", async () => {
    const browser = await someone();
    const ip = freshIp();
    await bench.owner.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2::int)", [limitKey.ssoStart(ip), SSO_START.limit]);
    assert.equal(code(await startTrip(app, { ...browser, ip }, linkStart())), "429 rate_limited");
    assert.equal(await bench.count("rate_events where key = $1", [limitKey.reauthTry(browser.who.id)]), 0);
  });

  for (const start of [linkStart(), { kind: "confirm", change: "email" }]) {
    test(`a start from a tab left open under another sign-in takes none of its address's budget, and is told so when that is spent: ${start.kind}`, async () => {
      const [before, since] = [await someone(), await someone()];
      const ip = freshIp();
      const starts = () => bench.count("rate_events where key = $1", [limitKey.ssoStart(ip)]);
      const oldTab = async () => app.inject({ method: "POST", url: "/api/sso/start", remoteAddress: ip, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `hoard=${since.session}`, ...(await pageOf(app, before.session)) }, payload: JSON.stringify(start) });
      assert.deepEqual([code(await oldTab()), await starts()], ["409 session_changed", 0]);
      await bench.owner.query("insert into rate_events (key, at) select $1, now() from generate_series(1, $2::int)", [limitKey.ssoStart(ip), SSO_START.limit]);
      assert.deepEqual([code(await oldTab()), await starts()], ["409 session_changed", SSO_START.limit]);
      // The page of the account that is signed in now still meets the budget.
      assert.equal(code(await startTrip(app, { ...since, ip }, start)), "429 rate_limited");
    });
  }
});

describe("two at once", () => {
  test("two accounts that link one person: one has them, and the other is told by name", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const { sub, preferred_username: label } = bench.someoneNew();
      const both = [await someone(), await someone()];
      const asked = await Promise.all(both.map((browser) => question(browser)));
      const answers = await Promise.all(both.map((browser, i) => answerTrip(app, asked[i]!, yes, browser)));
      assert.deepEqual(answers.map(code).sort(), ["200", "409 sso_taken"]);
      assert.equal(answers.find((res) => res.statusCode === 409)!.json<{ label: string }>().label, label);
      assert.equal(await bench.count("sso_identities where subject = $1", [sub]), 1);
    }
  });

  test("the key decides between them even when neither sees the other's link", { timeout: 20_000 }, async () => {
    const browser = await someone();
    const quicker = await bench.member();
    const q = await question(browser);
    const res = await bench.whileHeld(
      (tx) => tx.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, 'bree')", [bench.provider.issuer, bench.provider.person.sub, quicker.id]),
      () => answerTrip(app, q, yes, browser),
    );
    assert.equal(code(res), "409 sso_taken");
    assert.deepEqual([await bench.linksOf(quicker), await bench.linksOf(browser.who)], [[bench.provider.person.sub], []]);
  });

  test("a link and a new account for one person: one account has them, and no use of the invite or account is left over", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const { sub, email } = bench.someoneNew();
      const browser = await someone();
      const { invite, token } = await mintInvite(bench.owner, { uses: 2, days: 7, note: null });
      const [link, trip] = [await question(browser), await tripTo(app, bench.provider)];
      await finishTrip(app, trip);
      const [linked, made] = await Promise.all([answerTrip(app, link, yes, browser), answerTrip(app, trip, { answer: "new", displayName: "Bree", invite: token })]);
      assert.equal(code(made!), "200");
      const { id } = made!.json<{ account: { id: string } }>().account;
      const [accounts, uses] = [await bench.count("users where email = $1", [email]), (await bench.owner.query<{ uses: number }>("select uses from signup_invites where id = $1", [invite.id])).rows[0]!.uses];
      if (code(linked!) === "200") assert.deepEqual([id, accounts, uses], [browser.who.id, 0, 0]);
      else assert.deepEqual([code(linked!), id === browser.who.id, accounts, uses], ["409 sso_taken", false, 1, 1]);
      assert.equal(await bench.count("sso_identities where subject = $1", [sub]), 1);
    }
  });

  test("two yeses to one question link once, and the other answers sso_expired", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      bench.someoneNew();
      const browser = await someone();
      const q = await question(browser);
      const both = await Promise.all([1, 2].map(() => answerTrip(app, q, yes, browser)));
      assert.deepEqual(both.map(code).sort(), ["200", "400 sso_expired"]);
      assert.deepEqual(await bench.linksOf(browser.who), [bench.provider.person.sub]);
    }
  });
});

describe("unlinking", () => {
  test("takes the password, ends every other session with the link, and leaves the password as the way in", async () => {
    const browser = await someone({ linked: true });
    const other = await bench.device(browser.who);
    assert.equal(code(await dropLink(browser, "not-the-password-of-this-one")), "403 wrong_password");
    assert.equal((await bench.linksOf(browser.who)).length, 1);
    assert.equal(await bench.lives(other), true);

    const from = bench.log.entries().length;
    const res = await dropLink(browser);
    assert.deepEqual([code(res), res.body, res.cookies], ["204", "", []]);
    assert.deepEqual([await bench.linksOf(browser.who), await bench.lives(browser.session), await bench.lives(other), await shown(browser)], [[], true, false, null]);
    assert.deepEqual(
      bench.linesSince(from).map(({ msg, accountId, reason, count }) => ({ msg, accountId, reason, count })),
      [
        { msg: "sessions ended", accountId: browser.who.id, reason: "unlinked", count: 1 },
        { msg: "sso unlinked", accountId: browser.who.id, reason: undefined, count: undefined },
      ],
    );
    assert.equal((await signIn()).json<SsoFinished>().kind, "ask_new");
    assert.equal(code(await call(app, "POST", "/api/sign-in", { body: { email: browser.who.email, password: PASSWORD } })), "200");
  });

  test("is refused where it would leave no way in: without a password, and with passwords off", async () => {
    const none = await someone({ linked: true, password: false });
    assert.equal(code(await dropLink(none)), "409 sso_only_way_in");
    bench.someoneNew();
    const off = await bench.server({ passwordLogin: false });
    const browser = await someone({ linked: true });
    assert.equal(code(await dropLink(browser, PASSWORD, off.app)), "409 sso_only_way_in");
    assert.deepEqual([(await bench.linksOf(none.who)).length, (await bench.linksOf(browser.who)).length], [1, 1]);
    assert.equal(await bench.count("rate_events where key = any($1)", [[limitKey.reauthTry(none.who.id), limitKey.reauthTry(browser.who.id)]]), 0);
  });

  test("of an account with no link does nothing, so no device is signed out for it", async () => {
    const browser = await someone();
    const other = await bench.device(browser.who);
    const from = bench.log.entries().length;
    assert.equal(code(await dropLink(browser)), "204");
    assert.deepEqual([await bench.lives(other), bench.linesSince(from)], [true, []]);
  });

  test("needs a session, and a password change while it waits wins", { timeout: 20_000 }, async () => {
    assert.equal(code(await call(app, "DELETE", "/api/account/sso", { body: { password: PASSWORD } })), "401 no_session");
    assert.equal(code(await call(app, "GET", "/api/account/sso")), "401 no_session");
    const browser = await someone({ linked: true });
    const res = await bench.whileHeld(
      (tx) => tx.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [browser.who.id]),
      () => dropLink(browser),
    );
    assert.equal(code(res), "403 wrong_password");
    assert.equal((await bench.linksOf(browser.who)).length, 1);
  });
});

describe("the link and the password", () => {
  /** A reset link for the account, as the server's owner prints one. */
  const resetLink = async (who: Member): Promise<string> => (await withTx(bench.pool, (tx) => mintResetLink(tx, who.id, 30)))!.token;
  const check = (token: string) => call(app, "POST", "/api/email-links/check", { body: { token, purpose: "reset" } });

  test("a password change keeps the link", async () => {
    const browser = await someone({ linked: true });
    assert.equal(code(await changePassword(browser.session)), "200");
    assert.equal((await bench.linksOf(browser.who)).length, 1);
  });

  test("a reset removes it, says so before, and gives an account without a password one", async () => {
    for (const password of [true, false]) {
      bench.someoneNew();
      const browser = await someone({ linked: true, password });
      const token = await resetLink(browser.who);
      assert.deepEqual((await check(token)).json(), { email: browser.who.email, invite: false, linked: true });
      const from = bench.log.entries().length;
      assert.equal(code(await call(app, "POST", "/api/password/reset", { body: { token, password: NEW_PASSWORD } })), "204");
      assert.deepEqual([await bench.linksOf(browser.who), await bench.lives(browser.session)], [[], false]);
      assert.ok(bench.linesSince(from).some((l) => l.msg === "sso unlinked" && l.accountId === browser.who.id));
      assert.equal((await signIn()).json<SsoFinished>().kind, "ask_new", "whoever linked it is out");
      const res = await call(app, "POST", "/api/sign-in", { body: { email: browser.who.email, password: NEW_PASSWORD } });
      assert.equal(res.json<{ account: { hasPassword: boolean } }>().account.hasPassword, true);
    }
  });

  test("an account the provider made is the password's alone after a reset, by a mailed link or the owner's, and its person is a stranger again", async () => {
    const mailing = await bench.server({ email: true });
    for (const by of ["mail", "owner"] as const) {
      const { email } = bench.someoneNew();
      const trip = await tripTo(mailing.app, bench.provider);
      assert.equal((await finishTrip(mailing.app, trip)).json<SsoFinished>().kind, "ask_new");
      const { token: invite } = await mintInvite(bench.owner, { uses: 1, days: 7, note: null });
      const made = await answerTrip(mailing.app, trip, { answer: "new", displayName: "Bree", invite });
      const { account } = made.json<{ account: Account }>();
      const [who, session] = [{ id: account.id, email: account.email }, cookieSet(made)!];
      bench.canaries.push(session);
      assert.deepEqual([account.email, account.hasPassword, (await bench.linksOf(who)).length], [email, false, 1]);
      assert.equal((await signIn(mailing.app)).json<{ account: Account }>().account.id, who.id, "the person signs in to it");

      let token: string;
      if (by === "mail") {
        assert.equal(code(await call(mailing.app, "POST", "/api/password/forgot", { body: { email } })), "202");
        token = linkToken((await bench.mailTo(mailing, email!)).at(-1), "/reset");
      } else {
        token = (await withTx(bench.pool, (tx) => mintResetLink(tx, who.id, 60, { byOwner: true })))!.token;
      }
      bench.canaries.push(token);
      const reset = await call(mailing.app, "POST", "/api/password/reset", { body: { token, password: NEW_PASSWORD } });
      assert.deepEqual([code(reset), reset.cookies], ["204", []]);

      const sessions = await bench.count("auth_sessions");
      const again = await signIn(mailing.app);
      assert.equal(again.json<SsoFinished>().kind, "ask_new", by);
      assert.deepEqual([again.cookies, await bench.count("auth_sessions"), await bench.lives(session), await bench.linksOf(who)], [[], sessions, false, []], by);
      const typed = await call(mailing.app, "POST", "/api/sign-in", { body: { email, password: NEW_PASSWORD } });
      assert.equal(typed.json<{ account: Account }>().account.id, who.id, "and the password opens it");
    }
  });

  test("a reset of an account with no link says nothing of one, there or in the log", async () => {
    const { who } = await someone();
    const token = await resetLink(who);
    assert.deepEqual((await check(token)).json(), { email: who.email, invite: false });
    const from = bench.log.entries().length;
    assert.equal(code(await call(app, "POST", "/api/password/reset", { body: { token, password: NEW_PASSWORD } })), "204");
    assert.ok(!bench.linesSince(from).some((l) => l.msg === "sso unlinked"));
  });

  test("a reset that commits while the yes waits for the account wins, so the link it was to make is never made", { timeout: 20_000 }, async () => {
    const browser = await someone();
    const q = await question(browser);
    const res = await bench.whileHeld(
      (tx) => tx.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [browser.who.id]),
      () => answerTrip(app, q, yes, browser),
      (tx) => tx.query("delete from auth_sessions where user_id = $1", [browser.who.id]),
    );
    assert.equal(code(res), "400 sso_expired");
    assert.deepEqual(await bench.linksOf(browser.who), []);
  });
});

describe("the notices", () => {
  test("a link, an unlink and a reset each tell the account's address, without the name the provider gives the person", async () => {
    const mailing = await bench.server({ email: true });
    const browser = await someone();
    assert.equal(code(await answerTrip(mailing.app, await question(browser, mailing.app), yes, browser)), "200");
    assert.equal(code(await dropLink(browser, PASSWORD, mailing.app)), "204");
    const sent = await bench.mailTo(mailing, browser.who.email);
    assert.deepEqual(
      sent.map((mail) => mail.email.subject),
      ["Your Raccoon Hoard account has a new way to sign in", "Your Raccoon Hoard account lost a way to sign in"],
    );
    for (const { email } of sent) {
      assert.match(email.text, /Test provider/);
      for (const text of [bench.provider.person.preferred_username!, bench.provider.person.sub, bench.provider.person.email!]) assert.ok(!email.text.includes(text));
    }
  });

  test("a refused link and an unlink of nothing send none", async () => {
    const mailing = await bench.server({ email: true });
    const browser = await someone();
    await dropLink(browser, PASSWORD, mailing.app);
    await linkIdentity(bench.owner, bench.provider, (await bench.member()).id);
    assert.equal(code(await finishTrip(mailing.app, await linkTrip(browser, mailing.app), browser)), "409 sso_taken");
    assert.deepEqual(await bench.mailTo(mailing, browser.who.email), []);
  });

  test("the email that says an address has an account says that its reset link unlinks the provider, when it does", async () => {
    const mailing = await bench.server({ email: true });
    for (const linked of [false, true]) {
      const { who } = await someone({ linked });
      const { token: invite } = await mintInvite(bench.owner, { uses: 1, days: 7, note: null });
      assert.equal(code(await call(mailing.app, "POST", "/api/sign-up", { body: { email: who.email, invite } })), "202");
      const [mail] = await bench.mailTo(mailing, who.email);
      assert.equal(mail!.email.text.includes("unlinks Test provider"), linked);
    }
  });
});

describe("the log", () => {
  test("holds no code, token, state, name, label or address of any trip above", () => {
    assertUnlogged(bench.log, bench.canaries);
  });
});
