import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, mock, test } from "node:test";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import type { SsoFinished } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { limitKey, SIGNIN_OK, SSO_FINISH, SSO_FINISH_BURST, SSO_START } from "../auth/budgets.ts";
import { withTx } from "../auth/tx.ts";
import { loadConfig } from "../config.ts";
import { startOidcProvider, type OidcProvider } from "../fixtures/oidcProvider.ts";
import { call } from "../fixtures/ssoBench.ts";
import { answerTrip, finishTrip, followReturn, linkIdentity, ssoConfig, startTrip, tripTo } from "../fixtures/ssoTrips.ts";
import { accountWithPassword, emailConfig, freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { ANSWER_MAX_BYTES } from "../sso/providerWay.ts";
import { pruneTrips, TRIP_SECONDS, tripSecrets } from "../sso/trips.ts";
import { LogCapture } from "../testing.ts";

/**
 * Signing in through the provider, over the server's own routes
 * (docs/design/sso.md, sections 3.1, 4, 7 and 8), against a provider on
 * this machine that signs real tokens and can lie. Each test comes from an
 * address of its own, so the limits one test spends never reach another.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let running: Awaited<ReturnType<typeof startOidcProvider>>;
let provider: OidcProvider;
const hasher = new TestHasher();
const log = new LogCapture();
// Everything a trip carries that no log line may: codes, tokens, states, people and the client's secret.
const canaries: string[] = [PASSWORD];

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  await prepareTestDatabase(db.url);
  running = await startOidcProvider();
  provider = running.provider;
  canaries.push(provider.clientSecret ?? "");
  app = await buildApp({ config: ssoConfig(db.url, provider), pool, log, dist: null, hasher });
});

/** A new person at the provider for each test, so no link of one test is met by another. */
beforeEach(() => {
  const name = `canary-${randomUUID().slice(0, 8)}`;
  provider.person = { sub: `sub-${name}`, name: `Name ${name}`, preferred_username: `user-${name}`, email: `${name}@example.com`, email_verified: true };
  canaries.push(name);
  provider.lies = {
    token: (jwt) => {
      canaries.push(jwt, jwt.split(".")[1]!);
      return jwt;
    },
  };
});

after(async () => {
  await app?.close();
  await running?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

/** An account linked to whoever the provider signs in now. */
async function linked(): Promise<string> {
  const id = await insertAccount(owner);
  await linkIdentity(owner, provider, id);
  return id;
}

async function trip(opts: Parameters<typeof tripTo>[2] = {}, on = app): ReturnType<typeof tripTo> {
  const made = await tripTo(on, provider, opts);
  const { state, nonce, verifier } = tripSecrets(made.token);
  canaries.push(made.token, state, nonce, verifier, ...(made.returned.code ? [made.returned.code] : []));
  return made;
}

/** What a trip's row holds of how far it got, or null once it is gone. */
const rowOf = async ({ token }: { token: string }) => (await owner.query("select taken, made_session, issuer, subject, label, email from sso_flows where token_hash = $1", [sha256(token)])).rows[0] ?? null;

const code = (res: LightMyRequestResponse): string => `${res.statusCode} ${res.json<{ error: string }>().error}`;
const sessionOf = (res: LightMyRequestResponse): string | undefined => res.cookies.find((c) => c.name === "hoard")?.value;
/** Whether an answer touches the trip's cookie, which only a start and a sign-out may, or a late answer would take a newer tab's. */
const setsTrip = (res: LightMyRequestResponse): boolean => res.cookies.some((c) => c.name === "hoard-sso");

async function count(sql: string, values: unknown[] = []): Promise<number> {
  return (await owner.query<{ n: number }>(`select count(*)::int as n from ${sql}`, values)).rows[0]!.n;
}
const sessionsOf = (id: string) => count("auth_sessions where user_id = $1", [id]);
const slots = (key: string) => count("rate_events where key = $1", [key]);
const fill = (key: string, n: number) => owner.query("insert into rate_events (key, at) select $1, now() - interval '1 second' from generate_series(1, $2)", [key, n]);

/** Every line written since `from`, but for the request's own, and without what the logger adds to each. */
function linesSince(from: number): Record<string, unknown>[] {
  const added = new Set(["level", "time", "pid", "hostname", "reqId"]);
  return log.lines
    .slice(from)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((l) => l.req === undefined && l.res === undefined)
    .map((l) => Object.fromEntries(Object.entries(l).filter(([key]) => !added.has(key))));
}

describe("signing in with the provider", () => {
  test("signs a linked person in as after a password: the account, a session cookie, and one line that says how", async () => {
    const id = await linked();
    const made = await trip();
    const from = log.lines.length;
    const res = await finishTrip(app, made);
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json<{ kind: string; account: { id: string } }>();
    assert.equal(body.kind, "sign_in");
    assert.equal(body.account.id, id);
    const token = sessionOf(res);
    assert.ok(token);
    canaries.push(token);
    const { rows } = await owner.query<{ id: string }>("select id from auth_sessions where token_hash = $1 and user_id = $2", [sha256(token), id]);
    assert.equal(rows.length, 1);
    assert.deepEqual(linesSince(from), [{ accountId: id, sessionId: rows[0]!.id, method: "sso", msg: "signed in" }]);
    assert.equal(setsTrip(res), false);
    assert.deepEqual(await rowOf(made), { taken: true, made_session: rows[0]!.id, issuer: null, subject: null, label: null, email: null }, "the trip is over, and names the session it made");
    const me = await app.inject({ url: "/api/account", headers: { cookie: `hoard=${token}` } });
    assert.deepEqual(me.json<{ account: unknown }>().account, body.account);
  });

  test("signs a linked person in without reading userinfo, which only a question needs", async () => {
    const id = await linked();
    provider.namesFromUserinfo = true;
    try {
      const read = () => provider.requests.filter((path) => path === "/userinfo").length;
      const before = read();
      assert.equal((await finishTrip(app, await trip())).json<{ account: { id: string } }>().account.id, id);
      assert.equal(read(), before);
      await owner.query("delete from sso_identities where user_id = $1", [id]);
      assert.equal((await finishTrip(app, await trip())).json<{ label: string }>().label, provider.person.preferred_username);
      assert.equal(read(), before + 1);
    } finally {
      provider.namesFromUserinfo = false;
    }
  });

  test("ends the session the device's cookie named, so none planted before survives", async () => {
    const other = await linked();
    const first = sessionOf(await finishTrip(app, await trip()));
    assert.ok(first);
    provider.person = { ...provider.person, sub: `${provider.person.sub}-2` };
    const id = await linked();
    const res = await finishTrip(app, await trip({ session: first }), { session: first });
    assert.equal(res.statusCode, 200);
    assert.deepEqual([await sessionsOf(other), await sessionsOf(id)], [0, 1]);
  });

  test("a person with no link is asked what they want and gets nothing else, even when an account here has their confirmed address", async () => {
    const id = await insertAccount(owner, { email: provider.person.email! });
    await owner.query("update users set email_confirmed_at = now() where id = $1", [id]);
    const before = [await count("users"), await count("sso_identities"), await count("auth_sessions")];
    const from = log.lines.length;
    const res = await finishTrip(app, await trip());
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { kind: "ask_new", label: provider.person.preferred_username, name: provider.person.name, email: provider.person.email });
    assert.deepEqual([sessionOf(res), setsTrip(res)], [undefined, false]);
    assert.deepEqual([await count("users"), await count("sso_identities"), await count("auth_sessions")], before);
    assert.deepEqual(linesSince(from), []);
  });

  test("a person is known by issuer and sub together: the same sub from another issuer signs nobody in", async () => {
    const id = await insertAccount(owner);
    await owner.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, 'bree')", [`${provider.issuer}/`, provider.person.sub, id]);
    assert.equal((await finishTrip(app, await trip())).json<{ kind: string }>().kind, "ask_new");
    assert.equal(await sessionsOf(id), 0);
  });

  test("an unlink that commits while the finish waits for the account wins, and the sign-in leaves no session and no slot", { timeout: 20_000 }, async () => {
    const id = await linked();
    const ip = freshIp();
    const made = await trip({ ip });
    let pending: Promise<LightMyRequestResponse> | undefined;
    await withTx(owner, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [id]);
      pending = finishTrip(app, made, { ip });
      while ((await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      await tx.query("delete from sso_identities where user_id = $1", [id]);
    });
    const res = await pending!;
    assert.equal(res.json<{ kind: string }>().kind, "ask_new");
    assert.equal(sessionOf(res), undefined);
    assert.equal(await sessionsOf(id), 0);
    assert.equal(await slots(limitKey.signinOk(ip)), 0);
  });
});

describe("the trip", () => {
  test("starts with an address whose state, nonce and challenge the browser's own cookie makes, and the database holds only the cookie's hash", async () => {
    const res = await startTrip(app);
    assert.equal(res.statusCode, 200);
    const cookie = res.cookies.find((c) => c.name === "hoard-sso");
    assert.ok(cookie);
    assert.deepEqual({ ...cookie, value: "" }, { name: "hoard-sso", value: "", maxAge: TRIP_SECONDS, path: "/", httpOnly: true, sameSite: "Strict" });
    const secrets = tripSecrets(cookie.value);
    assert.equal(new Set([...Object.values(secrets), cookie.value]).size, 4);
    const { url } = res.json<{ url: string }>();
    assert.equal(new URL(url).searchParams.get("state"), secrets.state);
    assert.equal(new URL(url).searchParams.get("nonce"), secrets.nonce);
    assert.deepEqual([new URL(url).searchParams.get("max_age"), new URL(url).searchParams.get("prompt")], [null, null], "a sign-in takes the provider's own session");
    assert.ok(!res.body.includes(secrets.verifier) && !res.body.includes(cookie.value));
    const { rows } = await owner.query("select * from sso_flows where token_hash = $1", [sha256(cookie.value)]);
    const { created_at: _at, ...row } = rows[0] as Record<string, unknown>;
    assert.deepEqual(row, { token_hash: sha256(cookie.value), kind: "sign_in", change: null, session_id: null, user_id: null, auth_epoch: null, issuer: null, subject: null, label: null, email: null, taken: false, made_session: null });
  });

  test("a start for another account asks the provider to let the person choose, and signs in like any other", async () => {
    const id = await linked();
    const res = await startTrip(app, {}, { kind: "sign_in", another: true });
    const { url } = res.json<{ url: string }>();
    assert.deepEqual([new URL(url).searchParams.get("prompt"), new URL(url).searchParams.get("max_age")], ["select_account", "60"]);
    const returned = await followReturn(app, provider.authorize(url));
    assert.equal((await finishTrip(app, { token: res.cookies[0]!.value, returned })).statusCode, 200);
    assert.equal(await sessionsOf(id), 1);
  });

  test("in production the cookie is Secure and __Host-", async () => {
    const config = { ...ssoConfig(db.url, provider), production: true, publicOrigin: "https://hoard.example.com" };
    const production = await buildApp({ config: { ...config, EGRESS_STRICT_PROXY: "http://egress:3128", EGRESS_PUBLIC_PROXY: "http://egress:3129" }, pool, log: new LogCapture(), dist: null, hasher });
    try {
      const cookie = (await startTrip(production)).cookies[0];
      assert.deepEqual({ ...cookie, value: "" }, { name: "__Host-hoard-sso", value: "", maxAge: TRIP_SECONDS, path: "/", httpOnly: true, secure: true, sameSite: "Strict" });
      const payload = JSON.stringify({ state: tripSecrets(cookie!.value).state, error: "access_denied" });
      const finish = (cookieName: string) => production.inject({ method: "POST", url: "/api/sso/finish", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `${cookieName}=${cookie!.value}` }, payload });
      assert.equal(code(await finish("hoard-sso")), "400 sso_expired", "a name a sibling subdomain could set is not read");
      assert.equal(code(await finish("__Host-hoard-sso")), "400 sso_cancelled");
    } finally {
      await production.close();
    }
  });

  test("the callback hands the page what the provider sent and nothing more, in a fragment, and does nothing itself", async () => {
    const asked = provider.requests.length;
    const trips = await count("sso_flows");
    const sent = { code: "a b&c=d#é", state: "s".repeat(43), iss: provider.issuer, error: "access_denied" };
    const query = new URLSearchParams({ ...sent, error_description: "x", next: "https://evil.example" });
    const res = await app.inject({ url: `/api/sso/callback?${query.toString()}`, headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(res.statusCode, 303);
    assert.equal(res.headers["cache-control"], "no-store");
    assert.equal(res.headers["set-cookie"], undefined);
    const location = new URL(String(res.headers.location), "https://hoard.example.com");
    assert.equal(location.origin + location.pathname + location.search, "https://hoard.example.com/sso");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(location.hash.slice(1))), sent);
    for (const [url, fragment] of [
      ["/api/sso/callback", ""],
      ["/api/sso/callback?state=a&state=b&code=x", "code=x"],
      [`/api/sso/callback?state=ok&code=${"x".repeat(4_097)}`, "state=ok"],
    ] as const) {
      assert.equal((await app.inject({ url })).headers.location, `/sso#${fragment}`, url.slice(0, 60));
    }
    assert.deepEqual([provider.requests.length, await count("sso_flows")], [asked, trips]);
  });

  test("works once: a second finish, and all but one of six at the same moment, answer sso_expired, and the provider is asked once", async () => {
    const id = await linked();
    const made = await trip();
    const asked = provider.requests.filter((path) => path === "/token").length;
    const all = await Promise.all(Array.from({ length: 6 }, () => finishTrip(app, made)));
    assert.deepEqual(all.map((res) => (res.statusCode === 200 ? "200" : code(res))).sort(), ["200", ...Array.from({ length: 5 }, () => "400 sso_expired")]);
    assert.equal(code(await finishTrip(app, made)), "400 sso_expired");
    assert.equal(await sessionsOf(id), 1);
    assert.equal(provider.requests.filter((path) => path === "/token").length - asked, 1);
  });

  test("is taken as the first finish begins, so a second is refused while the provider still answers that one", async () => {
    const id = await linked();
    const made = await trip();
    let second: LightMyRequestResponse | undefined;
    const first = await provider.whileAsked("/token", () => finishTrip(app, made), async () => void (second = await finishTrip(app, made)));
    assert.deepEqual([first.statusCode, code(second!), await sessionsOf(id)], [200, "400 sso_expired", 1]);
  });

  test("ends only in the browser that began it, within 10 minutes", async () => {
    const id = await linked();
    const mine = await trip();
    const theirs = await trip();
    for (const [what, token, returned] of [
      ["no cookie", null, mine.returned],
      ["another browser's trip", theirs.token, mine.returned],
      ["a cookie nobody was given", randomToken(), mine.returned],
      ["a cookie that is no token", "x", mine.returned],
      ["no state", mine.token, { code: mine.returned.code }],
      ["a wrong state beside an error", mine.token, { state: "x", error: "access_denied" }],
    ] as const) {
      const res = await finishTrip(app, { token, returned });
      assert.equal(code(res), "400 sso_expired", what);
      assert.equal(setsTrip(res), false, what);
    }
    await owner.query("update sso_flows set created_at = now() - make_interval(secs => $2) where token_hash = $1", [sha256(theirs.token), TRIP_SECONDS + 1]);
    const late = await finishTrip(app, theirs);
    assert.equal(code(late), "400 sso_expired");
    assert.equal(await sessionsOf(id), 0);
    await owner.query("update sso_flows set created_at = now() - make_interval(secs => $2) where token_hash = $1", [sha256(mine.token), TRIP_SECONDS - 30]);
    assert.equal((await finishTrip(app, mine)).statusCode, 200, "and none of them ended it");
  });

  test("a person who says no gets sso_cancelled, and every other failure sso_failed, each with one line by reason and the trip over", async () => {
    await linked();
    const failures: Array<[string, OidcProvider["lies"] | "cancel", string]> = [
      ["400 sso_cancelled", "cancel", "cancelled"],
      ["400 sso_failed", { returned: { code: undefined, error: "server_error" } }, "provider_error"],
      ["400 sso_failed", { returned: { iss: "https://evil.example" } }, "wrong_return_issuer"],
      ["400 sso_failed", { returned: { code: undefined } }, "no_code"],
      ["400 sso_failed", { returned: { code: "made-up" } }, "code_refused"],
      ["400 sso_failed", { key: "stranger" }, "bad_signature"],
      ["400 sso_failed", { claims: { nonce: "x".repeat(43) } }, "wrong_nonce"],
      ["400 sso_failed", { claims: { aud: "another-client" } }, "wrong_audience"],
    ];
    for (const [answer, lies, reason] of failures) {
      provider.lies = lies === "cancel" ? {} : lies;
      const made = await trip({ cancel: lies === "cancel" });
      const from = log.lines.length;
      const res = await finishTrip(app, made);
      assert.equal(code(res), answer, reason);
      assert.deepEqual([setsTrip(res), sessionOf(res)], [false, undefined], reason);
      assert.deepEqual(linesSince(from), [{ reason, msg: "sso failed" }], reason);
      provider.lies = {};
      assert.equal(code(await finishTrip(app, made)), "400 sso_expired", `${reason}: the trip is over`);
    }
  });

  test("a code another trip was given signs nobody in", async () => {
    await linked();
    const [mine, theirs] = [await trip(), await trip()];
    assert.equal(code(await finishTrip(app, { token: mine.token, returned: { ...mine.returned, code: theirs.returned.code } })), "400 sso_failed");
  });

  test("a finish whose body fails its schema answers invalid_body and leaves the trip", async () => {
    const id = await linked();
    const made = await trip();
    for (const [body, field] of [
      [{ ...made.returned, code: "x".repeat(4_097) }, "code"],
      [{ ...made.returned, state: "x".repeat(129) }, "state"],
      [{ ...made.returned, iss: 1 }, "iss"],
    ] as const) {
      assert.deepEqual((await finishTrip(app, { token: made.token, returned: body })).json(), { error: "invalid_body", field });
    }
    for (const [body, field] of [
      [{}, "kind"],
      [{ kind: "sign_up" }, "kind"],
      [{ kind: "link" }, "password"],
      [{ kind: "confirm" }, "change"],
    ] as const) {
      assert.deepEqual((await startTrip(app, {}, body)).json(), { error: "invalid_body", field });
    }
    assert.equal((await finishTrip(app, made)).statusCode, 200);
    assert.equal(await sessionsOf(id), 1);
  });

  test("the cleanup deletes trips past 10 minutes and keeps the others", async () => {
    const [old, live] = [await trip(), await trip()];
    await owner.query("update sso_flows set created_at = now() - make_interval(secs => $2) where token_hash = $1", [sha256(old.token), TRIP_SECONDS + 1]);
    assert.ok((await pruneTrips(pool)) >= 1);
    assert.equal(await count("sso_flows where token_hash = $1", [sha256(old.token)]), 0);
    assert.equal(await count("sso_flows where token_hash = $1", [sha256(live.token)]), 1);
  });

  test("the cleanup leaves a trip that signed somebody in a minute longer, so a sign-out sent as the 10 minutes end still ends its session", async () => {
    const id = await linked();
    // The browser no longer sends the trip's cookie by then, but a sign-out sent just before may only now read the row.
    for (const [age, kept] of [[TRIP_SECONDS + 30, true], [TRIP_SECONDS + 61, false]] as const) {
      const over = await trip();
      canaries.push(sessionOf(await finishTrip(app, over))!);
      await owner.query("update sso_flows set created_at = now() - make_interval(secs => $2) where token_hash = $1", [sha256(over.token), age]);
      await pruneTrips(pool);
      assert.equal((await rowOf(over)) !== null, kept, `${age} s`);
      assert.equal((await call(app, "DELETE", "/api/session", { cookies: { "hoard-sso": over.token } })).statusCode, kept ? 200 : 204);
      assert.equal(await sessionsOf(id), kept ? 0 : 1);
    }
  });
});

describe("a device that signs out", () => {
  const ended = (res: LightMyRequestResponse): boolean => res.cookies.some((c) => c.name === "hoard-sso" && c.value === "" && c.maxAge === 0);
  const device = async (account: string): Promise<string> => {
    const session = randomToken();
    canaries.push(session);
    await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test', now() + interval '100 days')", [randomUUID(), account, sha256(session)]);
    return session;
  };
  const leave = (url: string, cookies: Record<string, string>, body?: unknown, on = app) => call(on, "DELETE", url, { cookies, body });

  test("ends the trip its browser is on, with a session or none, so a return in another tab signs nobody in", async () => {
    const id = await linked();
    const other = await insertAccount(owner);
    for (const session of [await device(other), randomToken(), undefined]) {
      const [mine, theirs] = [await trip(), await trip()];
      const out = await leave("/api/session", { "hoard-sso": mine.token, ...(session === undefined ? {} : { hoard: session }) });
      assert.equal(out.statusCode, 204);
      assert.ok(ended(out), "the browser drops the trip's cookie beside its session's");
      assert.equal(code(await finishTrip(app, mine)), "400 sso_expired");
      assert.equal(await sessionsOf(id), 0);
      assert.equal((await finishTrip(app, theirs)).statusCode, 200, "another browser's trip goes on");
      await owner.query("delete from auth_sessions where user_id = $1", [id]);
    }
  });

  test("ends the question its browser was asked, which a yes in another tab then finds gone", async () => {
    const asked = await trip();
    assert.equal((await finishTrip(app, asked)).json<SsoFinished>().kind, "ask_new");
    await leave("/api/session", { "hoard-sso": asked.token });
    assert.equal(code(await answerTrip(app, asked, { answer: "new", displayName: "Bree" })), "400 sso_expired");
    assert.equal(await count("sso_flows where token_hash = $1", [sha256(asked.token)]), 0);
  });

  test("ends a trip whose finish still waits for the provider, which then makes no session and asks nothing", async () => {
    const id = await linked();
    const other = await insertAccount(owner);
    const person = provider.person;
    for (const [path, who, signedIn] of [["/token", person, false], ["/token", person, true], ["/token", { sub: "canary-stranger-1" }, false], ["/userinfo", { sub: "canary-stranger-2" }, false]] as const) {
      provider.person = who;
      const session = signedIn ? await device(other) : undefined;
      provider.namesFromUserinfo = path === "/userinfo";
      try {
        const made = await trip();
        const res = await provider.whileAsked(path, () => finishTrip(app, made, session === undefined ? {} : { session }), async () => assert.equal((await leave("/api/session", { "hoard-sso": made.token, ...(session === undefined ? {} : { hoard: session }) })).statusCode, 204));
        assert.deepEqual([code(res), sessionOf(res), await sessionsOf(id), await sessionsOf(other), await rowOf(made)], ["400 sso_expired", undefined, 0, 0, null], `${path} ${who.sub}`);
      } finally {
        provider.namesFromUserinfo = false;
      }
    }
  });

  test("ends a trip whose finish waits for the account's lock", async () => {
    const id = await linked();
    const made = await trip();
    let finishing: Promise<LightMyRequestResponse> | undefined;
    await withTx(owner, async (tx) => {
      await tx.query("select 1 from users where id = $1 for update", [id]);
      finishing = finishTrip(app, made);
      while ((await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      await leave("/api/session", { "hoard-sso": made.token });
    });
    assert.deepEqual([code(await finishing!), await sessionsOf(id)], ["400 sso_expired", 0]);
  });

  test("ends the session its trip has made, whose cookie may still be on its way, beside the one it holds", async () => {
    const id = await linked();
    const other = await insertAccount(owner);
    for (const signedIn of [false, true]) {
      const holds = signedIn ? await device(other) : undefined;
      const made = await trip();
      const session = sessionOf(await finishTrip(app, made));
      canaries.push(session!);
      const from = log.lines.length;
      const out = await leave("/api/session", { "hoard-sso": made.token, ...(holds === undefined ? {} : { hoard: holds }) });
      assert.deepEqual([out.statusCode, out.json()], [200, { linked: true }], "the person who came in is known at the provider");
      assert.deepEqual([await sessionsOf(id), await sessionsOf(other), await rowOf(made)], [0, 0, null]);
      const signedOut = linesSince(from).filter((l) => l.msg === "signed out");
      assert.deepEqual(new Set(signedOut.map((l) => l.accountId)), new Set(signedIn ? [id, other] : [id]));
      assert.equal((await app.inject({ url: "/api/account", headers: { cookie: `hoard=${session}` } })).statusCode, 401, "the answer that comes late signs nobody in");
      assert.equal((await leave("/api/session", { "hoard-sso": made.token })).statusCode, 204, "said twice, it changes nothing");
    }
    // The browser that has both cookies ends one session, once.
    const made = await trip();
    const session = sessionOf(await finishTrip(app, made))!;
    canaries.push(session);
    const from = log.lines.length;
    assert.deepEqual((await leave("/api/session", { hoard: session, "hoard-sso": made.token })).json(), { linked: true });
    assert.deepEqual(linesSince(from).map((l) => l.msg), ["sessions ended", "signed out"]);
  });

  test("locks the two accounts whose sessions it ends in ascending order", async () => {
    const id = await linked();
    for (const below of [true, false]) {
      let other: string;
      do other = await insertAccount(owner);
      while (other < id !== below);
      const [first, second] = [id, other].sort();
      const made = await trip();
      canaries.push(sessionOf(await finishTrip(app, made))!);
      const holds = await device(other);
      let leaving: Promise<LightMyRequestResponse> | undefined;
      await withTx(owner, async (tx) => {
        await tx.query("select 1 from users where id = $1 for update", [first]);
        leaving = leave("/api/session", { hoard: holds, "hoard-sso": made.token });
        while ((await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
        await tx.query("select 1 from users where id = $1 for update nowait", [second]);
      });
      assert.equal((await leaving!).statusCode, 200);
      assert.deepEqual([await sessionsOf(id), await sessionsOf(other)], [0, 0]);
    }
  });

  test("ends a session made for a question's answer too, and leaves the account it made", async () => {
    const app = await buildApp({ config: ssoConfig(db.url, provider, { OIDC_AUTO_CREATE: "true" }), pool, log, dist: null, hasher });
    try {
      const asked = await trip({}, app);
      assert.equal((await finishTrip(app, asked)).json<SsoFinished>().kind, "ask_new");
      const res = await answerTrip(app, asked, { answer: "new", displayName: "Bree" });
      const { id } = res.json<{ account: { id: string } }>().account;
      canaries.push(sessionOf(res)!);
      assert.equal(await sessionsOf(id), 1);
      assert.deepEqual((await leave("/api/session", { "hoard-sso": asked.token }, undefined, app)).json(), { linked: true });
      assert.deepEqual([await sessionsOf(id), await count("users where id = $1", [id])], [0, 1]);
    } finally {
      await app.close();
    }
  });

  test("by deleting its account ends a trip under way, and the session one made for somebody else", async () => {
    const id = await linked();
    const mine = async () => {
      const account = await accountWithPassword(owner, hasher, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD });
      return { account, session: await device(account) };
    };
    const first = await mine();
    const waiting = await trip();
    const res = await provider.whileAsked("/token", () => finishTrip(app, waiting), async () => assert.equal((await leave("/api/account", { hoard: first.session, "hoard-sso": waiting.token }, { password: PASSWORD })).statusCode, 204));
    assert.deepEqual([code(res), await sessionsOf(id), await count("users where id = $1", [first.account])], ["400 sso_expired", 0, 0]);

    const second = await mine();
    const made = await trip();
    canaries.push(sessionOf(await finishTrip(app, made))!);
    assert.equal((await leave("/api/account", { hoard: second.session, "hoard-sso": made.token }, { password: PASSWORD })).statusCode, 204);
    assert.deepEqual([await sessionsOf(id), await count("users where id = any($1)", [[id, second.account]])], [0, 1]);
  });

  test("by deleting the account its trip signed it in to does so with that session", async () => {
    const id = await accountWithPassword(owner, hasher, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD });
    await linkIdentity(owner, provider, id);
    const made = await trip();
    const session = sessionOf(await finishTrip(app, made))!;
    canaries.push(session);
    assert.equal((await leave("/api/account", { hoard: session, "hoard-sso": made.token }, { password: PASSWORD })).statusCode, 204);
    assert.deepEqual([await count("users where id = $1", [id]), await rowOf(made)], [0, null]);
  });

  test("by deleting its account ends it too", async () => {
    const id = await accountWithPassword(owner, hasher, { email: `canary-${randomUUID().slice(0, 8)}@example.com`, password: PASSWORD });
    const [mine, session] = [await trip(), await device(id)];
    const refused = await leave("/api/account", { hoard: session, "hoard-sso": mine.token }, { password: "wrong-lantern-maple-harbor-kettle" });
    assert.equal(code(refused), "403 wrong_password");
    assert.equal(ended(refused), false);
    const gone = await leave("/api/account", { hoard: session, "hoard-sso": mine.token }, { password: PASSWORD });
    assert.equal(gone.statusCode, 204);
    assert.ok(ended(gone));
    assert.equal(code(await finishTrip(app, mine)), "400 sso_expired");
  });

  test("is told whether its account is linked at the provider, whose own session goes on", async () => {
    const id = await linked();
    const out = await leave("/api/session", { hoard: await device(id) });
    assert.equal(out.statusCode, 200);
    assert.deepEqual(out.json(), { linked: true });
    assert.equal(await sessionsOf(id), 0);

    const again = await device(id);
    await owner.query("update sso_identities set issuer = 'https://earlier.example.com' where user_id = $1", [id]);
    assert.equal((await leave("/api/session", { hoard: again })).statusCode, 204, "a link at an earlier provider says nothing of this one");
    assert.equal((await leave("/api/session", { hoard: again })).statusCode, 204, "nor does a session that is over");
  });
});

describe("a provider the server can't use", () => {
  /** A server of its own, since each keeps the discovery document it read. */
  async function startOn(env: Record<string, string>): Promise<{ res: LightMyRequestResponse; lines: Record<string, unknown>[] }> {
    const lines = new LogCapture();
    const other = await buildApp({ config: ssoConfig(db.url, provider, env), pool, log: lines, dist: null, hasher });
    try {
      const res = await startTrip(other);
      return { res, lines: lines.lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "sso failed") };
    } finally {
      await other.close();
    }
  }

  test("answers 503 sso_unavailable at the start, before any trip begins", async () => {
    const trips = await count("sso_flows");
    const { res, lines } = await startOn({ OIDC_ISSUER: "http://127.0.0.1:1" });
    assert.equal(code(res), "503 sso_unavailable");
    assert.equal(res.headers["set-cookie"], undefined);
    assert.equal(await count("sso_flows"), trips);
    assert.deepEqual(lines.map(({ level, reason, cause }) => ({ level, reason, cause })), [{ level: 40, reason: "unreachable", cause: "ECONNREFUSED" }]);
  });

  test("a request that fails during a trip leaves its error's code in the log, or its name, and never its message", async () => {
    await linked();
    const made = await trip();
    const late = await trip();
    const from = log.lines.length;
    provider.lies = { instead: { "/token": () => ({ status: 200, text: "x".repeat(ANSWER_MAX_BYTES + 1) }) } };
    assert.equal(code(await finishTrip(app, made)), "400 sso_failed");
    provider.lies = {};
    // Every time limit runs out at once. A DOMException's `code` is a number, which would say nothing.
    const limit = mock.method(AbortSignal, "timeout", () => AbortSignal.abort(new DOMException("canary-of-a-message", "TimeoutError")));
    try {
      assert.equal(code(await finishTrip(app, late)), "400 sso_failed");
    } finally {
      limit.mock.restore();
    }
    assert.deepEqual(linesSince(from), [
      { reason: "unreachable", cause: "answer_too_large", msg: "sso failed" },
      { reason: "unreachable", cause: "TimeoutError", msg: "sso failed" },
    ]);
    canaries.push("canary-of-a-message");
  });

  test("an issuer the provider spells another way is named in the log, since a slash at its end is the likely mistake", async () => {
    const { res, lines } = await startOn({ OIDC_ISSUER: `${provider.issuer}/` });
    assert.equal(code(res), "503 sso_unavailable");
    assert.deepEqual(lines.map(({ reason, providerIssuer }) => ({ reason, providerIssuer })), [{ reason: "wrong_discovery_issuer", providerIssuer: provider.issuer }]);
  });

  test("endpoints at hosts the settings do not name are never asked, and the log names every one at once", async () => {
    provider.lies = { discovery: { token_endpoint: "http://127.0.0.1:1/token", jwks_uri: "http://127.0.0.1:2/keys" } };
    const asked = provider.requests.length;
    const { res, lines } = await startOn({});
    assert.equal(code(res), "503 sso_unavailable");
    assert.deepEqual(lines.map(({ reason, hosts }) => ({ reason, hosts })), [{ reason: "endpoint_refused", hosts: ["127.0.0.1:1", "127.0.0.1:2"] }]);
    assert.equal(provider.requests.length, asked + 1, "discovery alone");
  });

  test("without a provider set, the config says so and every route of single sign-on is a path that is not there", async () => {
    const without = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, hasher });
    try {
      const config = (await without.inject({ url: "/api/config" })).json<Record<string, unknown>>();
      assert.deepEqual([config.sso, config.passwordLogin], [null, true]);
      assert.equal(code(await startTrip(without)), "404 not_found");
      assert.equal(code(await finishTrip(without, { token: randomToken(), returned: { state: "x" } })), "404 not_found");
      assert.equal(code(await answerTrip(without, { token: randomToken(), returned: { state: "x" } }, { answer: "cancel" })), "404 not_found");
      assert.equal(code(await without.inject({ url: "/api/sso/callback?code=x" })), "404 not_found");
    } finally {
      await without.close();
    }
  });
});

describe("limits", () => {
  test("60 starts and 60 finishes an hour from one address, counted apart, and a refused one does nothing", async () => {
    const ip = freshIp();
    await linked();
    const made = await trip();
    await fill(limitKey.ssoStart(ip), SSO_START.limit);
    await fill(limitKey.ssoFinish(ip), SSO_FINISH.limit - 1);
    const from = log.lines.length;
    const trips = await count("sso_flows");
    assert.equal(code(await startTrip(app, { ip })), "429 rate_limited");
    assert.equal(await count("sso_flows"), trips);
    assert.equal(code(await finishTrip(app, { token: null, returned: { state: "" } }, { ip })), "400 sso_expired");
    const refused = await finishTrip(app, made, { ip });
    assert.equal(code(refused), "429 rate_limited");
    assert.deepEqual(linesSince(from).map(({ limit }) => limit), ["sso:start", "sso:finish"]);
    assert.equal((await finishTrip(app, made)).statusCode, 200, "the trip is still there for another address");
  });

  test("10 finishes in 10 seconds from one address, so made-up codes cannot hold every request to the provider, and the next one keeps its trip", async () => {
    const id = await linked();
    const ip = freshIp();
    const trips = [];
    for (let i = 0; i <= SSO_FINISH_BURST.limit; i++) trips.push(await trip());
    const asked = provider.requests.filter((path) => path === "/token").length;
    const all = await Promise.all(trips.map(({ token, returned }) => finishTrip(app, { token, returned: { ...returned, code: "made-up" } }, { ip })));
    assert.deepEqual(all.map(code).sort(), [...Array.from({ length: SSO_FINISH_BURST.limit }, () => "400 sso_failed"), "429 rate_limited"]);
    assert.equal(provider.requests.filter((path) => path === "/token").length - asked, SSO_FINISH_BURST.limit);
    const last = all.findIndex((res) => res.statusCode === 429);
    assert.ok(Number(all[last]!.headers["retry-after"]) <= SSO_FINISH_BURST.seconds);
    assert.deepEqual([await slots(limitKey.ssoFinish(ip)), await slots(limitKey.ssoFinishBurst(ip))], [SSO_FINISH_BURST.limit, SSO_FINISH_BURST.limit], "a refused one takes no slot of either");
    await owner.query("update rate_events set at = at - make_interval(secs => $2) where key = $1", [limitKey.ssoFinishBurst(ip), SSO_FINISH_BURST.seconds]);
    assert.equal((await finishTrip(app, trips[last]!, { ip })).statusCode, 200, "and works a moment later");
    assert.equal(await sessionsOf(id), 1);
  });

  test("a sign-in takes one of the address's 30 an hour, whichever way it was made, and one past them begins no trip and ends none", async () => {
    const id = await linked();
    const ip = freshIp();
    assert.equal((await finishTrip(app, await trip({ ip }), { ip })).statusCode, 200);
    assert.equal(await slots(limitKey.signinOk(ip)), 1);
    const made = await trip({ ip });
    await fill(limitKey.signinOk(ip), SIGNIN_OK.limit - 1);
    const [asked, trips, from] = [provider.requests.length, await count("sso_flows"), log.lines.length];
    assert.equal(code(await startTrip(app, { ip })), "429 rate_limited", "nobody is sent to the provider to be refused");
    assert.equal(code(await finishTrip(app, made, { ip })), "429 rate_limited");
    assert.deepEqual(linesSince(from).map(({ limit }) => limit), ["signin:ok", "signin:ok"]);
    assert.deepEqual([provider.requests.length, await count("sso_flows"), await slots(limitKey.signinOk(ip))], [asked, trips, SIGNIN_OK.limit]);
    assert.equal(await sessionsOf(id), 1);
    assert.equal((await finishTrip(app, made)).statusCode, 200, "the trip and its code still work, here from another address");
  });
});

describe("passwords beside it", () => {
  test("with OIDC_PASSWORD_LOGIN=false, a password signs nobody in and Forgot password sends nothing, and the provider still works", async () => {
    const off = await buildApp({ config: { ...emailConfig(db.url), ...pick(ssoConfig(db.url, provider, { OIDC_PASSWORD_LOGIN: "false" })) }, pool, log: new LogCapture(), dist: null, hasher });
    try {
      const email = `${randomUUID()}@example.com`;
      await accountWithPassword(pool, hasher, { email, password: PASSWORD });
      const verifies = hasher.verifies;
      const mails = await count("rate_events where key like 'mail:%'");
      const post = (url: string, body: unknown) => off.inject({ method: "POST", url, remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify(body) });
      assert.equal(code(await post("/api/sign-in", { email, password: PASSWORD })), "403 password_login_off");
      assert.equal(code(await post("/api/password/forgot", { email })), "403 password_login_off");
      assert.equal(hasher.verifies, verifies);
      assert.equal(await count("rate_events where key like 'mail:%'"), mails);
      const config = (await off.inject({ url: "/api/config" })).json<Record<string, unknown>>();
      assert.deepEqual([config.sso, config.passwordLogin], [{ name: "Test provider", newAccounts: false }, false]);
      await linked();
      assert.equal((await finishTrip(off, await tripTo(off, provider))).statusCode, 200);
    } finally {
      await off.close();
    }
  });

  test("an account with no password answers a password sign-in as an unknown address does: the same status, body, statements and one verify", async () => {
    const statements: string[] = [];
    const recorded = await buildApp({ config: ssoConfig(db.url, provider), pool: recordingPool(pool, statements), log: new LogCapture(), dist: null, hasher });
    try {
      const id = await insertAccount(owner);
      await owner.query("update users set password_hash = null where id = $1", [id]);
      const { rows } = await owner.query<{ email: string }>("select email from users where id = $1", [id]);
      const run = async (email: string, password = PASSWORD) => {
        statements.length = 0;
        const verifies = hasher.verifies;
        const res = await recorded.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify({ email, password }) });
        return { status: res.statusCode, body: res.body, statements: [...statements], verifies: hasher.verifies - verifies };
      };
      const without = await run(rows[0]!.email);
      assert.deepEqual(without, await run(`${randomUUID()}@example.com`));
      assert.deepEqual([without.status, without.body, without.verifies], [401, JSON.stringify({ error: "wrong_sign_in" }), 1]);
      // Whatever the stand-in hash is of, a verify that says yes signs nobody in.
      const verify = hasher.verify.bind(hasher);
      hasher.verify = async (phc, password) => {
        await verify(phc, password);
        return true;
      };
      try {
        assert.deepEqual(await run(rows[0]!.email), without);
      } finally {
        hasher.verify = verify;
      }
    } finally {
      await recorded.close();
    }
  });
});

describe("an account with no password", () => {
  test("is asked for a fresh sign-in for each change that takes the current one, whatever is typed, and no try of a password is counted", async () => {
    const id = await linked();
    await owner.query("update users set password_hash = null where id = $1", [id]);
    const session = sessionOf(await finishTrip(app, await trip()));
    const send = async (method: "POST" | "DELETE", url: string, body: unknown) => app.inject({ method, url, remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `hoard=${session}`, ...(await pageSession(owner, session)) }, payload: JSON.stringify(body) });
    assert.equal(code(await send("POST", "/api/account/password", { password: PASSWORD, newPassword: `${PASSWORD}-new` })), "403 sso_confirm_needed");
    assert.equal(code(await send("POST", "/api/account/email", { password: PASSWORD, email: `${randomUUID()}@example.com` })), "403 sso_confirm_needed");
    assert.equal(code(await send("DELETE", "/api/account", { password: PASSWORD })), "403 sso_confirm_needed");
    assert.equal(await count("users where id = $1 and password_hash is null", [id]), 1);
    assert.equal(await count("rate_events where key = $1", [limitKey.reauthTry(id)]), 0);
  });

  test("has no password that matches, whatever a verify says, for a link here or for a change on a server without a provider", async () => {
    const id = await linked();
    await owner.query("update users set password_hash = null where id = $1", [id]);
    const session = sessionOf(await finishTrip(app, await trip()))!;
    canaries.push(session);
    const without = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, hasher });
    const verify = hasher.verify.bind(hasher);
    hasher.verify = async () => true;
    try {
      const changed = await without.inject({ method: "POST", url: "/api/account/password", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `hoard=${session}`, ...(await pageSession(owner, session)) }, payload: JSON.stringify({ password: PASSWORD, newPassword: `${PASSWORD}-new` }) });
      assert.equal(code(changed), "403 wrong_password");
      // Unlinked, since a link is refused by name before any password is looked at.
      await owner.query("delete from sso_identities where user_id = $1", [id]);
      assert.equal(code(await startTrip(app, { session }, { kind: "link", password: PASSWORD })), "403 wrong_password");
      assert.equal(await count("users where id = $1 and password_hash is null", [id]), 1);
    } finally {
      hasher.verify = verify;
      await without.close();
    }
  });
});

describe("the log", () => {
  test("holds no code, token, state, sub, name or address of any trip above, and not the client's secret", async () => {
    await linked();
    const made = await trip();
    const stray = await followReturn(app, `http://localhost/api/sso/callback?code=canary-stray-code&state=canary-stray-state`);
    canaries.push(stray.code!, stray.state);
    assert.equal((await finishTrip(app, made)).statusCode, 200);
    const written = log.lines.join("");
    assert.ok(written.includes('"url":"/api/sso/callback"'), "requests are logged, by their route alone");
    assert.ok(canaries.length > 50);
    for (const canary of canaries) assert.ok(canary.length > 5 && !written.includes(canary), `the log holds a secret of ${canary.length} characters`);
  });
});

function pick({ sso, passwordLogin }: ReturnType<typeof ssoConfig>): Pick<ReturnType<typeof ssoConfig>, "sso" | "passwordLogin"> {
  return { sso, passwordLogin };
}
