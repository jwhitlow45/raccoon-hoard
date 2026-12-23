import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { z } from "zod";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import * as accountBodies from "#shared/accounts.ts";
import type { Account, SsoFinished } from "#shared/accounts.ts";
import * as campaignBodies from "#shared/campaigns.ts";
import * as pageBodies from "#shared/pages.ts";
import { mintResetLink, mintSignupLink } from "../accounts/emailLinks.ts";
import { mintInvite } from "../accounts/invites.ts";
import { buildApp } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { keysOf, withRoutes } from "../fixtures/routes.ts";
import { assertUnlogged, call, code, cookieSet, PASSWORD, startSsoBench, type Member, type SsoBench } from "../fixtures/ssoBench.ts";
import { answerTrip, finishTrip, tripTo } from "../fixtures/ssoTrips.ts";
import { lockedOutAccounts } from "../sso/identities.ts";

/**
 * A server whose people sign in with the provider alone,
 * `OIDC_PASSWORD_LOGIN=false` (docs/design/sso.md, section 3.4): every way
 * in with a password is off but the reset link its owner prints, which
 * signs its browser in.
 */

const NEW_PASSWORD = "harbor-kettle-otter-lantern-maple";

let bench: SsoBench;
/** The server with passwords off, and the same one before the change. */
let off: FastifyInstance;
let on: FastifyInstance;

before(async () => {
  bench = await startSsoBench();
  bench.canaries.push(NEW_PASSWORD);
  ({ app: off } = await bench.server({ passwordLogin: false }));
  ({ app: on } = await bench.server());
});

beforeEach(() => {
  bench.someoneNew();
});

after(async () => {
  await bench?.close();
});

/** A reset link for the account, printed by the owner's command or made by a route. */
async function resetLink(who: Member, byOwner: boolean): Promise<string> {
  const { token } = (await withTx(bench.pool, (tx) => mintResetLink(tx, who.id, 30, { byOwner })))!;
  bench.canaries.push(token);
  return token;
}
const check = (token: string, app = off) => call(app, "POST", "/api/email-links/check", { body: { token, purpose: "reset" } });
const reset = (token: string, opts: { session?: string; app?: FastifyInstance; password?: string } = {}): Promise<LightMyRequestResponse> =>
  call(opts.app ?? off, "POST", "/api/password/reset", { session: opts.session, body: { token, password: opts.password ?? NEW_PASSWORD } });
const unspent = (token: string) => bench.count("email_tokens where token_hash = $1 and used_at is null", [sha256(token)]);

/**
 * What a browser with no session may still ask for, each with why it is no
 * way in with a password. The test below finds the routes themselves, so
 * one added anywhere fails there until it is off or stands here.
 */
const STILL_OPEN = new Map([
  ["POST /api/password/reset", "takes the owner's link alone, as the tests of reset links hold it to"],
  ["POST /api/sso/start", "takes a password to link an account, from its own session"],
  ["POST /api/sso/finish", "the provider's word"],
  ["POST /api/sso/answer", "the person the provider named"],
  ["POST /api/email-links/check", "says what a link is for"],
  ["POST /api/email/confirm", "confirms an address, and signs nobody in"],
  ["POST /api/sign-up-invites/check", "says whether an invite still works"],
  ["POST /api/campaign-invites/check", "says what an invite is to"],
  ["DELETE /api/session", "signs out"],
  ["POST /api/campaigns/:id/pages/:pageId/images", "refuses what is not a picture before it asks for a session"],
]);
/** The two of them that take one, each in its own way. */
const WITH_A_PASSWORD = ["POST /api/password/reset", "POST /api/sso/start"];

/** Whether a body's schema has a field for a password, in any of its shapes. */
function hasPassword(schema: unknown): boolean {
  if (schema instanceof z.ZodObject) return Object.keys(schema.shape).some((key) => /password/i.test(key));
  if (schema instanceof z.ZodUnion) return schema.options.some(hasPassword);
  return schema instanceof z.ZodPipe && hasPassword(schema.in);
}

/**
 * Stands in for the check of these schemas until `restore()`: `checked()`
 * counts the bodies, and while `pass` is set every body passes as it is.
 * zod gives a schema its `safeParse` as it is first read, so
 * `mock.method()` finds none to replace.
 */
function standIn(schemas: readonly z.ZodType[]): { checked: () => number; pass: boolean; restore: () => void } {
  let checked = 0;
  const own = schemas.map((schema) => ({ schema, real: schema.safeParse }));
  const put = (schema: z.ZodType, safeParse: unknown) => Object.defineProperty(schema, "safeParse", { value: safeParse, configurable: true, writable: true, enumerable: true });
  const now = { checked: () => checked, pass: false, restore: () => own.forEach(({ schema, real }) => put(schema, real)) };
  for (const { schema, real } of own) {
    put(schema, (body: unknown) => {
      checked++;
      return now.pass ? { success: true, data: body } : real.call(schema, body);
    });
  }
  return now;
}
const schemasIn = (modules: readonly object[]): z.ZodType[] => modules.flatMap((module) => Object.values(module)).filter((value) => value instanceof z.ZodType);

describe("the ways in with a password", () => {
  test("every route the app registers that takes one from a browser with no session, or mails a link to set one, is off", async () => {
    // Which route reads a password is told by the schema it checks its body with, while passwords are on.
    const all = schemasIn([accountBodies, campaignBodies, pageBodies]);
    const [open, taking] = [new Set<string>(), new Set<string>()];
    // Some routes are there only on a server that sends email, and one only on a server that doesn't.
    for (const email of [true, false]) {
      const { app: before } = await bench.server({ email });
      const { app, routes } = await withRoutes(() => buildApp({ config: bench.configOf({ email, passwordLogin: false }), pool: bench.pool, log: bench.log, dist: null, hasher: bench.hasher, transport: new FakeTransport() }));
      const [withPassword, others] = [standIn(all.filter(hasPassword)), standIn(all.filter((schema) => !hasPassword(schema)))];
      try {
        for (const key of keysOf(routes).filter((route) => !/^(GET|HEAD) /.test(route))) {
          const [method, route] = key.split(" ") as ["POST" | "DELETE", string];
          const url = route.replace(/:[A-Za-z]+/g, () => randomUUID());
          const checked = withPassword.checked();
          const on = code(await call(before, method, url, { body: {} }));
          if (withPassword.checked() > checked) taking.add(key);
          const answer = code(await call(app, method, url, { body: {} }));
          if (answer === "403 password_login_off") continue;
          assert.equal(answer, on, `${key} answers as it does with passwords on`);
          // Some check the body before the session, so a body that passes shows whether they ask for one.
          withPassword.pass = others.pass = true;
          const passed = code(await call(app, method, url, { body: {} }));
          withPassword.pass = others.pass = false;
          if (passed !== "401 no_session") open.add(key);
        }
      } finally {
        withPassword.restore();
        others.restore();
        await app.close();
      }
    }
    assert.deepEqual([...open].sort(), [...STILL_OPEN.keys()].sort());
    assert.deepEqual([...taking].filter((key) => open.has(key)).sort(), WITH_A_PASSWORD);
    assert.ok(taking.size > WITH_A_PASSWORD.length, "the test finds the schemas and the routes");
  });

  test("each of the five routes answers 403 password_login_off, makes and mails nothing, and takes nothing of a budget", async () => {
    const mailing = await bench.server({ passwordLogin: false, email: true });
    const who = await bench.member();
    const { invite, token } = await mintInvite(bench.owner, { uses: 1, days: 7, note: null });
    const address = "somebody-new@example.com";
    const link = await withTx(bench.pool, (tx) => mintSignupLink(tx, address, invite.id));
    const events = await bench.count("rate_events");
    const accounts = await bench.count("users");
    for (const [app, url, body] of [
      [off, "/api/sign-in", { email: who.email, password: PASSWORD }],
      [off, "/api/sign-up/invite", { invite: token, email: address, displayName: "Bree", password: NEW_PASSWORD }],
      [mailing.app, "/api/password/forgot", { email: who.email }],
      [mailing.app, "/api/sign-up", { email: address, invite: token }],
      [mailing.app, "/api/sign-up/finish", { token: link, displayName: "Bree", password: NEW_PASSWORD }],
    ] as const) {
      const res = await call(app, "POST", url, { body });
      assert.deepEqual([code(res), res.cookies], ["403 password_login_off", []], url);
      assert.equal(code(await call(app, "POST", url, { body: {} })), "403 password_login_off", `${url}, whatever is sent`);
    }
    assert.deepEqual([await bench.count("rate_events"), await bench.count("users"), await unspent(link)], [events, accounts, 1]);
    assert.deepEqual([await bench.mailTo(mailing, who.email), await bench.mailTo(mailing, address)], [[], []]);
    assert.equal((await bench.owner.query<{ uses: number }>("select uses from signup_invites where id = $1", [invite.id])).rows[0]!.uses, 0);
  });

  test("an invite makes an account through the provider, linked from its start", async () => {
    const { token: invite } = await mintInvite(bench.owner, { uses: 1, days: 7, note: null });
    const trip = await tripTo(off, bench.provider);
    assert.equal((await finishTrip(off, trip)).json<SsoFinished>().kind, "ask_new");
    const made = await answerTrip(off, trip, { answer: "new", displayName: "Bree", invite });
    const { account } = made.json<{ account: Account }>();
    assert.deepEqual([account.hasPassword, account.email], [false, bench.provider.person.email]);
  });
});

describe("a reset link", () => {
  test("one a route made is refused and not spent, whether from before the change or after, and works again with passwords on", async () => {
    const who = await bench.member();
    const mailed = await resetLink(who, false);
    assert.deepEqual([code(await check(mailed, on)), code(await check(mailed))], ["200", "410 link_gone"]);
    const res = await reset(mailed);
    assert.deepEqual([code(res), res.cookies, await unspent(mailed)], ["410 link_gone", [], 1]);
    assert.equal(code(await reset(mailed, { app: on })), "204");
  });

  test("the owner's sets a password, removes the link, signs this browser in and ends every other session", async () => {
    const who = await bench.member({ linked: true, password: false });
    const others = [await bench.device(who), await bench.device(who)];
    const token = await resetLink(who, true);
    assert.deepEqual((await check(token)).json(), { email: who.email, invite: false, linked: true });

    const from = bench.log.entries().length;
    const res = await reset(token);
    const session = cookieSet(res)!;
    bench.canaries.push(session);
    const { account } = res.json<{ account: Account }>();
    assert.deepEqual([res.statusCode, account.id, account.hasPassword], [200, who.id, true]);
    assert.deepEqual([await bench.lives(session), ...(await Promise.all(others.map(bench.lives)))], [true, false, false]);
    assert.deepEqual([await bench.linksOf(who), await bench.count("auth_sessions where user_id = $1", [who.id])], [[], 1]);
    assert.deepEqual(
      bench.linesSince(from).map(({ msg, accountId, method, reason, count }) => ({ msg, accountId, method, reason, count })),
      [
        { msg: "sessions ended", accountId: who.id, method: undefined, reason: "reset", count: 2 },
        { msg: "sso unlinked", accountId: who.id, method: undefined, reason: undefined, count: undefined },
        { msg: "password reset", accountId: who.id, method: undefined, reason: undefined, count: undefined },
        { msg: "signed in", accountId: who.id, method: "reset", reason: undefined, count: undefined },
      ],
    );
    assert.equal(code(await reset(token)), "410 link_gone", "once");
  });

  test("the person then links the provider with the new password, and signs in there from then on", async () => {
    const who = await bench.member({ password: false });
    const session = cookieSet(await reset(await resetLink(who, true)))!;
    const trip = await tripTo(off, bench.provider, { session, start: { kind: "link", password: NEW_PASSWORD } });
    await finishTrip(off, trip, { session });
    assert.equal(code(await answerTrip(off, trip, { answer: "link" }, { session })), "200");
    assert.equal((await finishTrip(off, await tripTo(off, bench.provider))).json<{ account: Account }>().account.id, who.id);
  });

  test("used in a browser signed in to another account ends that session there, and one that is refused leaves it", async () => {
    const [who, stranger] = [await bench.member(), await bench.member()];
    const session = await bench.device(stranger);
    const elsewhere = await bench.device(stranger);
    for (const bad of [randomToken(), await resetLink(who, false)]) assert.equal(code(await reset(bad, { session })), "410 link_gone");
    const token = await resetLink(who, true);
    assert.equal(code(await reset(token, { session, password: "short" })), "400 password_rejected");
    assert.equal(await bench.lives(session), true);
    const res = await reset(token, { session });
    assert.equal(res.json<{ account: Account }>().account.id, who.id);
    assert.deepEqual([await bench.lives(session), await bench.lives(elsewhere)], [false, true]);
  });

  test("two uses at once: one signs in, and the other is told the link is gone", { timeout: 30_000 }, async () => {
    for (let round = 0; round < 5; round++) {
      const who = await bench.member();
      const token = await resetLink(who, true);
      const both = await Promise.all([reset(token), reset(token)]);
      assert.deepEqual(both.map(code).sort(), ["200", "410 link_gone"]);
      assert.equal(await bench.count("auth_sessions where user_id = $1", [who.id]), 1);
    }
  });

  test("with passwords on, the owner's signs nobody in, as any other", async () => {
    const who = await bench.member();
    const res = await reset(await resetLink(who, true), { app: on });
    assert.deepEqual([code(res), res.cookies, await bench.count("auth_sessions where user_id = $1", [who.id])], ["204", [], 0]);
  });
});

describe("words and counts", () => {
  test("the notices send people to whoever runs the server, never to Forgot password", async () => {
    const mailing = await bench.server({ passwordLogin: false, email: true });
    const who = await bench.member({ password: false });
    const session = cookieSet(await reset(await resetLink(who, true), { app: mailing.app }))!;
    const trip = await tripTo(mailing.app, bench.provider, { session, start: { kind: "link", password: NEW_PASSWORD } });
    await finishTrip(mailing.app, trip, { session });
    await answerTrip(mailing.app, trip, { answer: "link" }, { session });
    assert.equal(code(await call(mailing.app, "POST", "/api/account/password", { session, body: { password: NEW_PASSWORD, newPassword: PASSWORD } })), "200");
    const sent = await bench.mailTo(mailing, who.email);
    assert.deepEqual(sent.map((mail) => mail.email.subject), ["Your Raccoon Hoard password was reset", "Your Raccoon Hoard account has a new way to sign in", "Your Raccoon Hoard password was changed"]);
    for (const { email } of sent) {
      assert.match(email.text, /ask whoever runs hoard\.example\.com for a (new )?reset link/);
      assert.ok(!email.text.includes("/forgot"));
    }
  });

  test("an account is locked out with no link here and no password that counts", async () => {
    const [passwordsOn, passwordsOff] = [bench.configOf(), bench.configOf({ passwordLogin: false })];
    const counts = async () => [await lockedOutAccounts(bench.pool, passwordsOn), await lockedOutAccounts(bench.pool, passwordsOff), await lockedOutAccounts(bench.pool, { sso: null, passwordLogin: true })];
    const before = await counts();
    const gained = async () => (await counts()).map((n, i) => n - before[i]!);
    await bench.member();
    assert.deepEqual(await gained(), [0, 1, 0], "a password alone");
    await bench.member({ linked: true });
    assert.deepEqual(await gained(), [0, 1, 0], "both");
    bench.someoneNew();
    const linkedOnly = await bench.member({ linked: true, password: false });
    assert.deepEqual(await gained(), [0, 1, 1], "a link alone, which counts for nothing once the provider is off");
    await bench.owner.query("update sso_identities set issuer = 'https://old.example.com' where user_id = $1", [linkedOnly.id]);
    assert.deepEqual(await gained(), [1, 2, 1], "a link at an earlier provider");
  });
});

describe("the log", () => {
  test("holds no link, session, password, name or address of any test above", () => {
    assertUnlogged(bench.log, bench.canaries);
  });
});
