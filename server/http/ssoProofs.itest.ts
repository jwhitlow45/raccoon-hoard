import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { SENSITIVE_CHANGES, type AccountSso, type SensitiveChange } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { limitKey } from "../auth/budgets.ts";
import { seedCampaign } from "../campaigns/fixtures.ts";
import { assertUnlogged, call, code, cookieSet, PASSWORD, startSsoBench, type Member, type SsoBench } from "../fixtures/ssoBench.ts";
import { finishTrip, linkIdentity, startTrip, tripTo } from "../fixtures/ssoTrips.ts";
import { linkToken, pageSession } from "../itesting.ts";
import { PROOF_SECONDS, pruneProofs } from "../sso/proofs.ts";
import { LogCapture } from "../testing.ts";

/**
 * A fresh sign-in at the provider in place of the current password
 * (docs/design/sso.md, section 3.3): when one counts, what the provider
 * must say of it, and that a proof makes one change once, in the browser
 * and the session that got it.
 */

const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";

let bench: SsoBench;
/** Passwords on, and off. Neither sends email. */
let app: FastifyInstance;
let off: FastifyInstance;

before(async () => {
  bench = await startSsoBench();
  bench.canaries.push(NEW_PASSWORD);
  ({ app } = await bench.server());
  ({ app: off } = await bench.server({ passwordLogin: false }));
});

beforeEach(() => {
  bench.someoneNew();
});

after(async () => {
  await bench?.close();
});

/** A device, and what it holds. */
type Browser = { who: Member; session: string; proof?: string | undefined };

const confirms = (change: SensitiveChange) => ({ kind: "confirm", change });

/** Somebody with no password, linked to whoever the provider signs in now, on one device. */
async function linkedOnly(opts: { password?: boolean } = {}): Promise<Browser> {
  const who = await bench.member({ linked: true, password: opts.password ?? false });
  return { who, session: await bench.device(who) };
}

async function confirmTrip(browser: Browser, change: SensitiveChange, on = app): ReturnType<typeof tripTo> {
  const trip = await tripTo(on, bench.provider, { session: browser.session, start: confirms(change) });
  bench.canaries.push(trip.token, trip.returned.code ?? "");
  return trip;
}

/** The browser with a proof for the change. */
async function confirmed(browser: Browser, change: SensitiveChange, on = app): Promise<Browser & { proof: string }> {
  const res = await finishTrip(on, await confirmTrip(browser, change, on), browser);
  assert.deepEqual(res.json(), { kind: "confirm", change });
  const proof = cookieSet(res, "hoard-sso-proof");
  assert.ok(proof);
  bench.canaries.push(proof);
  return { ...browser, proof };
}

const newAddress = () => `canary-${randomUUID().slice(0, 8)}@example.com`;

/** Asks for the change as the page does, with no password unless `fields` has one. */
function make(change: SensitiveChange, { session, proof }: Pick<Browser, "session" | "proof">, on = app, fields: Record<string, unknown> = {}): Promise<LightMyRequestResponse> {
  const [method, url, body] = ({ password: ["POST", "/api/account/password", { newPassword: NEW_PASSWORD }], email: ["POST", "/api/account/email", { email: newAddress() }], delete: ["DELETE", "/api/account", {}] } as const)[change];
  return call(on, method, url, { session, cookies: proof === undefined ? {} : { "hoard-sso-proof": proof }, body: { ...body, ...fields } });
}

const proofsOf = ({ who }: Browser) => bench.count("sso_proofs where user_id = $1", [who.id]);
const tries = ({ who }: Browser) => bench.count("rate_events where key = any($1)", [[limitKey.reauthTry(who.id), limitKey.reauth(who.id)]]);
const held = async (browser: Browser): Promise<AccountSso["confirmed"]> =>
  (await call(app, "GET", "/api/account/sso", { session: browser.session, cookies: browser.proof ? { "hoard-sso-proof": browser.proof } : {} })).json<AccountSso>().confirmed;
const exists = async ({ who }: Browser): Promise<boolean> => (await bench.count("users where id = $1", [who.id])) === 1;

describe("a fresh sign-in", () => {
  for (const change of SENSITIVE_CHANGES) {
    test(`lets an account with no password make its change, once: ${change}`, async () => {
      const browser = await linkedOnly();
      assert.equal(code(await make(change, browser)), "403 sso_confirm_needed");
      const trip = await confirmTrip(browser, change);
      const asked = new URL(trip.url).searchParams;
      assert.deepEqual([asked.get("max_age"), JSON.parse(asked.get("claims") ?? "null"), asked.get("prompt")], ["60", { id_token: { auth_time: { essential: true } } }, null]);

      const from = bench.log.entries().length;
      const res = await finishTrip(app, trip, browser);
      assert.deepEqual(res.json(), { kind: "confirm", change });
      const [cookie, ...rest] = res.cookies;
      assert.deepEqual([rest, cookie?.name, cookie?.httpOnly, cookie?.sameSite, cookie?.path, cookie?.maxAge], [[], "hoard-sso-proof", true, "Strict", "/", PROOF_SECONDS]);
      assert.deepEqual(
        bench.linesSince(from).map(({ msg, accountId, change: of }) => ({ msg, accountId, of })),
        [{ msg: "sso confirmed", accountId: browser.who.id, of: change }],
      );
      const now: Browser = { ...browser, proof: cookie!.value };
      bench.canaries.push(cookie!.value);
      assert.deepEqual([await held(now), await held(browser)], [change, null], "only the browser with the cookie holds it");

      const made = await make(change, now);
      assert.ok(made.statusCode < 300, made.body);
      assert.deepEqual([await proofsOf(now), await tries(now)], [0, 0]);
      const again: Browser = { ...now, session: cookieSet(made) || now.session };
      assert.equal(code(await make(change, again)), change === "delete" ? "401 no_session" : change === "password" ? "400 invalid_body" : "403 sso_confirm_needed");
      assert.equal(await exists(browser), change !== "delete");
    });
  }

  test("proves nothing once a sign-out in its browser came while the finish waited for the provider", async () => {
    const browser = await linkedOnly();
    const trip = await confirmTrip(browser, "email");
    const res = await bench.provider.whileAsked("/token", () => finishTrip(app, trip, browser), () => call(app, "DELETE", "/api/session", { cookies: { "hoard-sso": trip.token } }));
    assert.deepEqual([code(res), cookieSet(res, "hoard-sso-proof"), await proofsOf(browser)], ["400 sso_expired", undefined, 0]);
  });

  test("gives an account its first password, which it then signs in with and is asked for", async () => {
    const browser = await confirmed(await linkedOnly(), "password");
    const made = await make("password", browser);
    assert.equal(made.json<{ account: { hasPassword: boolean } }>().account.hasPassword, true);
    assert.equal(code(await call(app, "POST", "/api/sign-in", { body: { email: browser.who.email, password: NEW_PASSWORD } })), "200");
    assert.equal((await bench.linksOf(browser.who)).length, 1, "and keeps its link");
    const now = { who: browser.who, session: cookieSet(made)! };
    assert.equal(code(await startTrip(app, now, confirms("email"))), "409 sso_use_password");
  });

  test("in production, the proof's cookie is Secure and __Host-", async () => {
    const config = { ...bench.configOf(), production: true, publicOrigin: "https://hoard.example.com", EGRESS_STRICT_PROXY: "http://egress:3128", EGRESS_PUBLIC_PROXY: "http://egress:3129" };
    const strict = await buildApp({ config, pool: bench.pool, log: new LogCapture(), dist: null, hasher: bench.hasher });
    try {
      const browser = await linkedOnly();
      const page = await pageSession(bench.pool, browser.session);
      const send = (url: string, cookie: string, body: unknown) =>
        strict.inject({ method: "POST", url, headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie, ...page }, payload: JSON.stringify(body) });
      const started = await send("/api/sso/start", `__Host-hoard=${browser.session}`, confirms("email"));
      assert.equal(started.statusCode, 200, started.body);
      const back = new URL(bench.provider.authorize(started.json<{ url: string }>().url)).searchParams;
      const res = await send("/api/sso/finish", `__Host-hoard=${browser.session}; __Host-hoard-sso=${cookieSet(started, "__Host-hoard-sso")}`, Object.fromEntries(back));
      const cookie = res.cookies.find((c) => c.name === "__Host-hoard-sso-proof");
      assert.deepEqual([cookie?.secure, cookie?.httpOnly, cookie?.sameSite, cookie?.path, cookie?.domain], [true, true, "Strict", "/", undefined]);
    } finally {
      await strict.close();
    }
  });
});

describe("when it counts", () => {
  test("an account with a password uses it while passwords are on: no trip starts, and no proof stands in", async () => {
    const browser = await linkedOnly({ password: true });
    assert.equal(code(await startTrip(app, browser, confirms("email"))), "409 sso_use_password");
    const proof = await confirmed(browser, "email", off);
    const without = await make("email", proof);
    assert.deepEqual([without.statusCode, without.json()], [400, { error: "invalid_body", field: "password" }]);
    assert.equal(code(await make("email", proof, app, { password: "not-the-password-of-this-one" })), "403 wrong_password");
    assert.equal(await proofsOf(browser), 1, "and stays unspent");
    assert.equal(code(await make("email", proof, app, { password: PASSWORD })), "200");
  });

  test("with passwords off, either the password or a proof makes the change", async () => {
    const browser = await linkedOnly({ password: true });
    assert.equal(code(await make("email", browser, off)), "403 sso_confirm_needed");
    assert.equal(code(await make("email", browser, off, { password: "not-the-password-of-this-one" })), "403 wrong_password");
    assert.equal(code(await make("email", browser, off, { password: PASSWORD })), "200");
    assert.equal(code(await make("email", await confirmed(browser, "email", off), off)), "200");
  });

  test("an account with no link here cannot start one, and one with neither has no way to confirm", async () => {
    const who = await bench.member({ password: false });
    await bench.owner.query("insert into sso_identities (issuer, subject, user_id, label) values ('https://old.example.com', $2, $1, 'old')", [who.id, randomUUID()]);
    const browser = { who, session: await bench.device(who) };
    for (const on of [app, off]) assert.equal(code(await startTrip(on, browser, confirms("delete"))), "409 sso_not_linked");
    assert.equal(code(await make("delete", browser)), "403 sso_confirm_needed");
    assert.equal(code(await startTrip(app, {}, confirms("delete"))), "401 no_session");
    assert.equal((await startTrip(app, browser, confirms("name" as SensitiveChange))).json<{ field: string }>().field, "change");
  });

  test("on a server with no provider, a change with no password sent is an invalid body, and an account with none is refused whatever is typed", async () => {
    const plain = await buildApp({ config: { ...bench.configOf(), sso: null }, pool: bench.pool, log: bench.log, dist: null, hasher: bench.hasher });
    try {
      const browser = await linkedOnly({ password: true });
      for (const change of SENSITIVE_CHANGES) assert.deepEqual((await make(change, browser, plain)).json(), { error: "invalid_body", field: "password" });
      const none = await confirmed(await linkedOnly(), "email");
      assert.equal(code(await make("email", none, plain, { password: PASSWORD })), "403 wrong_password");
    } finally {
      await plain.close();
    }
  });
});

describe("what the provider must say", () => {
  const seconds = () => Math.floor(Date.now() / 1_000);

  test("a sign-in from before the trip's last minute, one with no time and one ahead of the clock prove nothing, each by its reason in the log", async () => {
    const browser = await linkedOnly();
    for (const [authTime, reason] of [[() => seconds() - 90, "stale_auth_time"], [() => undefined, "no_auth_time"], [() => String(seconds()), "no_auth_time"], [() => seconds() + 90, "future_auth_time"]] as const) {
      const trip = await confirmTrip(browser, "delete");
      bench.provider.lies = { claims: { auth_time: authTime() } };
      const from = bench.log.entries().length;
      const res = await finishTrip(app, trip, browser);
      assert.deepEqual([code(res), res.cookies], ["403 sso_not_fresh", []]);
      assert.deepEqual(bench.linesSince(from).map(({ msg, reason: why }) => [msg, why]), [["sso failed", reason]]);
      bench.provider.lies = {};
    }
    assert.equal(await proofsOf(browser), 0);
    for (const authTime of [seconds() - 30, seconds() + 30]) {
      const trip = await confirmTrip(browser, "delete");
      bench.provider.lies = { claims: { auth_time: authTime } };
      assert.equal(code(await finishTrip(app, trip, browser)), "200", "a minute either way passes");
      bench.provider.lies = {};
    }
  });

  test("the age counts from the trip's start, so a long visit to the provider costs nothing", async () => {
    const browser = await linkedOnly();
    const trip = await confirmTrip(browser, "delete");
    await bench.owner.query("update sso_flows set created_at = created_at - interval '8 minutes' where token_hash = $1", [sha256(trip.token)]);
    bench.provider.lies = { claims: { auth_time: seconds() - 8 * 60 } };
    assert.equal(code(await finishTrip(app, trip, browser)), "200");
  });

  test("another person at the provider proves nothing, whoever else here has them", async () => {
    const browser = await linkedOnly();
    const [mine] = await bench.linksOf(browser.who);
    bench.someoneNew();
    const from = bench.log.entries().length;
    for (const theirs of [false, true]) {
      if (theirs) await bench.member({ linked: true });
      const res = await finishTrip(app, await confirmTrip(browser, "delete"), browser);
      assert.deepEqual([code(res), res.cookies], ["403 sso_wrong_person", []]);
    }
    assert.deepEqual(bench.linesSince(from).map(({ msg, reason, accountId }) => [msg, reason, accountId]), Array(2).fill(["sso failed", "wrong_person", browser.who.id]));
    assert.deepEqual([await proofsOf(browser), await bench.linksOf(browser.who)], [0, [mine]]);
  });

  test("the person must be the one linked as the proof is saved, not as the trip began", { timeout: 20_000 }, async () => {
    const browser = await linkedOnly();
    const trip = await confirmTrip(browser, "delete");
    const res = await bench.whileHeld(
      (tx) => tx.query("select 1 from users where id = $1 for update", [browser.who.id]),
      () => finishTrip(app, trip, browser),
      (tx) => tx.query("delete from sso_identities where user_id = $1", [browser.who.id]),
    );
    assert.equal(code(res), "409 sso_not_linked");
    await linkIdentity(bench.owner, bench.provider, browser.who.id);
    const second = await confirmed(browser, "delete");
    const third = await confirmTrip(browser, "delete");
    await bench.owner.query("update sso_identities set subject = 'somebody else' where user_id = $1", [browser.who.id]);
    assert.equal(code(await finishTrip(app, third, browser)), "403 sso_wrong_person");
    assert.equal(await held(second), "delete", "a refused trip leaves the proof before it");
  });
});

describe("whose proof it is", () => {
  test("only the session that began the trip gets one", async () => {
    const browser = await linkedOnly();
    const same = { who: browser.who, session: await bench.device(browser.who) };
    const stranger = { who: await bench.member(), session: "" };
    stranger.session = await bench.device(stranger.who);
    for (const from of [{}, same, stranger]) assert.equal(code(await finishTrip(app, await confirmTrip(browser, "delete"), from)), "400 sso_expired");
    const trip = await confirmTrip(browser, "delete");
    await bench.owner.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [browser.who.id]);
    assert.equal(code(await finishTrip(app, trip, browser)), "400 sso_expired");
    assert.equal(await proofsOf(browser), 0);
  });

  test("a copied session cookie, another session, another change and any other token make no change, cost no try and leave it", async () => {
    const browser = await confirmed(await linkedOnly(), "delete");
    const { session, proof, who } = browser;
    const trip = await confirmTrip(browser, "delete");
    for (const [what, device] of [
      ["the session alone", { session }],
      ["another session of the account", { session: await bench.device(who), proof }],
      ["another account's session", { session: await bench.device(await bench.member({ password: false })), proof }],
      ["a trip's own token", { session, proof: trip.token }],
      ["a token nobody has", { session, proof: randomToken() }],
      ["no token at all", { session, proof: "x" }],
    ] as const) {
      assert.equal(code(await make("delete", device)), "403 sso_confirm_needed", what);
    }
    for (const change of ["password", "email"] as const) assert.equal(code(await make(change, browser)), "403 sso_confirm_needed", change);
    assert.deepEqual([await proofsOf(browser), await tries(browser), await exists(browser)], [1, 0, true]);
    assert.equal(code(await make("delete", browser)), "204");
  });

  test("counts for 5 minutes, which the cleanup ends, and never after the account's password, address or link changed hands", async () => {
    const [young, old] = [await confirmed(await linkedOnly(), "delete"), await confirmed(await linkedOnly(), "delete")];
    const age = ({ who }: Browser, by: number) => bench.owner.query("update sso_proofs set created_at = now() - make_interval(secs => $2) where user_id = $1", [who.id, by]);
    await age(young, PROOF_SECONDS - 20);
    await age(old, PROOF_SECONDS + 1);
    assert.deepEqual([await held(young), await held(old)], ["delete", null]);
    assert.equal(code(await make("delete", old)), "403 sso_confirm_needed");
    await pruneProofs(bench.pool);
    assert.deepEqual([await proofsOf(young), await proofsOf(old)], [1, 0]);
    await bench.owner.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [young.who.id]);
    assert.equal(await held(young), null);
    assert.equal(code(await make("delete", young)), "403 sso_confirm_needed");
  });

  test("a new one replaces the session's last, whatever it was for, and leaves another device's", async () => {
    const browser = await linkedOnly();
    const other = await confirmed({ who: browser.who, session: await bench.device(browser.who) }, "email");
    const first = await confirmed(browser, "delete");
    const second = await confirmed(browser, "email");
    assert.deepEqual([await held(first), await held(second), await held(other)], [null, "email", "email"]);
    assert.equal(code(await make("delete", first)), "403 sso_confirm_needed");
  });

  test("goes with its session", async () => {
    const browser = await confirmed(await linkedOnly(), "delete");
    await call(app, "DELETE", "/api/session", { session: browser.session });
    assert.equal(await proofsOf(browser), 0);
  });
});

describe("one change, once", () => {
  test("two changes at once with one proof: one is made", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      bench.someoneNew();
      const browser = await confirmed(await linkedOnly(), "email");
      const both = await Promise.all([1, 2].map(() => make("email", browser)));
      assert.deepEqual(both.map(code).sort(), ["200", "403 sso_confirm_needed"]);
    }
  });

  test("a change that finds the proof used as it locks the account makes nothing", { timeout: 20_000 }, async () => {
    const browser = await confirmed(await linkedOnly(), "delete");
    const res = await bench.whileHeld(
      (tx) => tx.query("select 1 from users where id = $1 for update", [browser.who.id]),
      () => make("delete", browser),
      (tx) => tx.query("delete from sso_proofs where user_id = $1", [browser.who.id]),
    );
    assert.deepEqual([code(res), await exists(browser)], ["403 sso_confirm_needed", true]);
  });

  test("a refused new password and a refused deletion leave the proof for the next try", async () => {
    const browser = await confirmed(await linkedOnly(), "password");
    assert.equal(code(await make("password", browser, app, { newPassword: "short" })), "400 password_rejected");
    assert.equal(await held(browser), "password");
    assert.equal(code(await make("password", browser)), "200");

    bench.someoneNew();
    const dm = await linkedOnly();
    await seedCampaign(bench.owner, [[dm.who.id, "dm"], [(await bench.member()).id, "player"]]);
    const ready = await confirmed(dm, "delete");
    assert.equal(code(await make("delete", ready)), "409 only_dm");
    assert.equal(await held(ready), "delete");
  });

  test("without email, an address in use answers so and uses the proof up", async () => {
    const taken = await bench.member();
    const browser = await confirmed(await linkedOnly(), "email");
    assert.equal(code(await make("email", browser, app, { email: taken.email })), "409 email_taken");
    assert.equal(code(await make("email", browser)), "403 sso_confirm_needed");
  });

  test("with email, asking for a new address uses the proof up, and its link still moves the account", async () => {
    const mailing = await bench.server({ email: true });
    const browser = await confirmed(await linkedOnly(), "email", mailing.app);
    const to = newAddress();
    assert.equal(code(await make("email", browser, mailing.app, { email: to })), "202");
    assert.equal(code(await make("email", browser, mailing.app)), "403 sso_confirm_needed");
    const [mail, ...rest] = await bench.mailTo(mailing, to);
    assert.deepEqual(rest, []);
    assert.equal(code(await call(mailing.app, "POST", "/api/email/confirm", { body: { token: linkToken(mail, "/confirm", "change") } })), "200");
    assert.equal(await bench.count("users where id = $1 and email = $2", [browser.who.id, to]), 1);
  });
});

describe("the log", () => {
  test("holds no code, token, name or address of any trip above", () => {
    assertUnlogged(bench.log, bench.canaries);
  });
});
