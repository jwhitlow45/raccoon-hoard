import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import fc from "fast-check";
import pg from "pg";
import { DEFAULT_HASHING_QUEUE, PasswordHasher } from "#core/server/passwords.ts";
import { runSettings } from "#core/testing/property.ts";
import { sha256 } from "#core/server/tokens.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { mintEmailChangeLink, mintResetLink } from "../accounts/emailLinks.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { accountWithPassword, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { endSessions, SessionStore, type SessionRequest } from "./sessions.ts";
import { withTx } from "./tx.ts";

/**
 * Sessions against a model (docs/design/m1-accounts.md, section 11,
 * Sessions): random sign-ins on four devices to three accounts, sign-outs,
 * revokes of any session ID by any account, directly and through
 * **Signed-in devices**, Sign out all other devices, every session of an
 * account ending, password changes, resets through a reset link, email
 * changes, made at once as on a server without email or through a change
 * link's Confirm, deletions and expiries set in SQL.
 * Sign-ins go through startSession() directly, so the model holds the
 * session each makes, on either of two app instances, and the rest through
 * their routes where they have one. Its invariants, checked after every
 * step:
 *
 * - **Exactly the model's sessions live:** the database holds a live row
 *   for each session the model holds, and no other, for these accounts.
 * - **Each device is who the model says:** `GET /api/account` with the
 *   device's cookie answers that session's account, or `401 no_session`.
 * - **A device holds one session:** signing in ends the one its cookie
 *   names, whichever account owned it.
 * - **Only hashes:** each live row's `token_hash` is the SHA-256 of the
 *   device's token, and no row holds a token in plain form.
 * - **Nothing reaches the log** but IDs: no token, address or name.
 */

const { seed, runs } = runSettings(process.env);
const DEVICES = 4;
const ACCOUNTS = 3;

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pools: pg.Pool[];
let apps: FastifyInstance[];
let stores: SessionStore[];
const log = new LogCapture();
const hasher = new PasswordHasher(DEFAULT_HASHING_QUEUE);
/** Two passwords an account swaps between. */
const PASSWORDS = ["otter-lantern-maple-harbor-kettle", "harbor-kettle-otter-lantern-maple"] as const;

before(async () => {
  db = await scratchDatabase();
  pools = [testPool({ connectionString: db.url }), testPool({ connectionString: db.url })];
  await prepareTestDatabase(db.url);
  const config = loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE });
  apps = await Promise.all(pools.map((pool) => buildApp({ config, pool, log, dist: null })));
  stores = pools.map((pool) => new SessionStore(pool, { name: "hoard", secure: false }));
});

after(async () => {
  await Promise.all((apps ?? []).map((app) => app.close()));
  await Promise.all((pools ?? []).map((p) => p.end()));
  await db?.drop();
});

type Step =
  | { kind: "signIn"; device: number; account: number; instance: number }
  | { kind: "signOut"; device: number; instance: number }
  | { kind: "revoke"; by: number; device: number }
  | { kind: "revokeJunk"; by: number; id: "random" | "not-a-uuid" }
  | { kind: "revokeRoute"; device: number; target: number }
  | { kind: "signOutOthers"; device: number; route: boolean }
  | { kind: "changePassword"; device: number }
  | { kind: "reset"; account: number; instance: number }
  | { kind: "changeEmail"; device: number; link: boolean; instance: number }
  | { kind: "deleteAccount"; device: number }
  | { kind: "endAll"; account: number }
  | { kind: "expire"; device: number };

const device = fc.integer({ min: 0, max: DEVICES - 1 });
const accountIndex = fc.integer({ min: 0, max: ACCOUNTS - 1 });
const instance = fc.integer({ min: 0, max: 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("signIn" as const), device, account: accountIndex, instance }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("signOut" as const), device, instance }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("revoke" as const), by: accountIndex, device }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("revokeJunk" as const), by: accountIndex, id: fc.constantFrom("random" as const, "not-a-uuid" as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("revokeRoute" as const), device, target: device }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("signOutOthers" as const), device, route: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("changePassword" as const), device }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("reset" as const), account: accountIndex, instance }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("changeEmail" as const), device, link: fc.boolean(), instance }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("deleteAccount" as const), device }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("endAll" as const), account: accountIndex }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("expire" as const), device }) },
);

type Session = { id: string; account: string; token: string };

test("random sign-ins, sign-outs, revokes, password changes, resets, email changes, deletions and expiries leave exactly the model's sessions live", { timeout: 300_000 }, async () => {
  const canaries: string[] = [];
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 25 }), async (steps) => {
      const accounts: string[] = [];
      // Each account's current password, by its index in PASSWORDS, and the accounts deleted so far.
      const passwordOf = new Map<string, 0 | 1>();
      const deleted = new Set<string>();
      for (let i = 0; i < ACCOUNTS; i++) {
        const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
        const displayName = `Canary ${randomUUID().slice(0, 8)}`;
        canaries.push(email, displayName);
        const id = await accountWithPassword(pools[0]!, hasher, { email, password: PASSWORDS[0], displayName });
        accounts.push(id);
        passwordOf.set(id, 0);
      }
      // What each device's cookie holds, and the sessions the model says are live, by ID.
      const cookies: Array<string | undefined> = Array.from({ length: DEVICES }, () => undefined);
      const live = new Map<string, Session>();
      const sessionOf = (d: number) => [...live.values()].find((s) => s.token === cookies[d]);

      for (const s of steps) {
        switch (s.kind) {
          case "signIn": {
            const to = accounts[s.account]!;
            const req = request(cookies[s.device]);
            const row = await withTx(pools[s.instance]!, (tx) => stores[s.instance]!.startSession(tx, req, to));
            if (deleted.has(to)) {
              assert.equal(row, null, "a deleted account signs nobody in, and the device keeps what it had");
              break;
            }
            assert.ok(row);
            const old = sessionOf(s.device);
            if (old) live.delete(old.id);
            live.set(row.id, { id: row.id, account: to, token: row.token });
            cookies[s.device] = row.token;
            canaries.push(row.token);
            break;
          }
          case "signOut": {
            const token = cookies[s.device];
            const res = await apps[s.instance]!.inject({ method: "DELETE", url: "/api/session", remoteAddress: anyAddress(), headers: { "sec-fetch-site": "same-origin", ...(token ? { cookie: `hoard=${token}` } : {}) } });
            assert.equal(res.statusCode, 204);
            const old = sessionOf(s.device);
            if (old) live.delete(old.id);
            cookies[s.device] = undefined;
            break;
          }
          case "revoke": {
            const by = accounts[s.by]!;
            const target = sessionOf(s.device);
            const id = target?.id ?? randomUUID();
            const ended = await withTx(pools[0]!, (tx) => endSessions(tx, by, { one: id }, "revoked", request().log));
            const ends = target !== undefined && target.account === by;
            assert.deepEqual(ended, ends ? [id] : [], "only the caller's own session ends");
            if (ends) live.delete(id);
            break;
          }
          case "revokeJunk": {
            const id = s.id === "random" ? randomUUID() : "not-a-uuid";
            assert.deepEqual(await withTx(pools[1]!, (tx) => endSessions(tx, accounts[s.by]!, { one: id }, "revoked", request().log)), []);
            break;
          }
          case "revokeRoute": {
            const here = sessionOf(s.device);
            if (!here) break;
            const target = sessionOf(s.target);
            const id = target?.id ?? randomUUID();
            const res = await apps[s.device % 2]!.inject({ method: "DELETE", url: `/api/sessions/${id}`, remoteAddress: anyAddress(), headers: { "sec-fetch-site": "same-origin", cookie: `hoard=${here.token}`, [PAGE_SESSION_HEADER]: here.id } });
            const ends = target !== undefined && target.account === here.account && target.id !== here.id;
            assert.equal(res.statusCode, ends ? 204 : 404, "only another of the caller's own sessions ends");
            if (ends) live.delete(id);
            break;
          }
          case "signOutOthers": {
            const here = sessionOf(s.device);
            if (!here) break;
            if (s.route) {
              const res = await apps[1]!.inject({ method: "POST", url: "/api/sessions/sign-out-others", remoteAddress: anyAddress(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${here.token}`, [PAGE_SESSION_HEADER]: here.id }, payload: "{}" });
              assert.equal(res.statusCode, 204);
            } else {
              await withTx(pools[1]!, (tx) => endSessions(tx, here.account, { allBut: here.id }, "sign_out_others", request().log));
            }
            for (const other of [...live.values()]) if (other.account === here.account && other.id !== here.id) live.delete(other.id);
            break;
          }
          case "changePassword": {
            const here = sessionOf(s.device);
            if (!here) break;
            const now = passwordOf.get(here.account)!;
            const next = now === 0 ? 1 : 0;
            const res = await apps[s.device % 2]!.inject({
              method: "POST",
              url: "/api/account/password",
              remoteAddress: anyAddress(),
              headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${here.token}`, [PAGE_SESSION_HEADER]: here.id },
              payload: JSON.stringify({ password: PASSWORDS[now], newPassword: PASSWORDS[next] }),
            });
            assert.equal(res.statusCode, 200, res.body);
            passwordOf.set(here.account, next);
            for (const other of [...live.values()]) if (other.account === here.account && other.id !== here.id) live.delete(other.id);
            // The same session, with a new token in a new cookie.
            const token = res.cookies.find((c) => c.name === "hoard")!.value;
            canaries.push(token);
            live.set(here.id, { ...here, token });
            cookies[s.device] = token;
            break;
          }
          case "reset": {
            // A reset ends every session of the account, the device that resets included (D-261129-24).
            const which = accounts[s.account]!;
            const minted = await withTx(pools[0]!, (tx) => mintResetLink(tx, which, 30));
            if (deleted.has(which)) {
              assert.equal(minted, null, "a deleted account gets no reset link");
              break;
            }
            canaries.push(minted!.token);
            const next = passwordOf.get(which) === 0 ? 1 : 0;
            const res = await apps[s.instance]!.inject({
              method: "POST",
              url: "/api/password/reset",
              remoteAddress: anyAddress(),
              headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" },
              payload: JSON.stringify({ token: minted!.token, password: PASSWORDS[next] }),
            });
            assert.equal(res.statusCode, 204, res.body);
            passwordOf.set(which, next);
            for (const other of [...live.values()]) if (other.account === which) live.delete(other.id);
            break;
          }
          case "changeEmail": {
            // Either way, every other session of the account ends and this one stays, with its token.
            const here = sessionOf(s.device);
            if (!here) break;
            // A session of the account on no device of the model's, so every change has another session to end.
            const spare = await withTx(pools[1]!, (tx) => stores[1]!.startSession(tx, request(), here.account));
            canaries.push(spare!.token);
            live.set(spare!.id, { id: spare!.id, account: here.account, token: spare!.token });
            const to = `canary-${randomUUID().slice(0, 8)}@example.com`;
            canaries.push(to);
            let res;
            if (s.link) {
              const { rows } = await pools[0]!.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1", [here.account]);
              const token = await withTx(pools[0]!, (tx) => mintEmailChangeLink(tx, { accountId: here.account, epoch: rows[0]!.auth_epoch, sessionId: here.id }, to));
              canaries.push(token!);
              res = await apps[s.instance]!.inject({ method: "POST", url: "/api/email/confirm", remoteAddress: anyAddress(), headers: { "sec-fetch-site": "same-origin", "content-type": "application/json" }, payload: JSON.stringify({ token }) });
            } else {
              res = await apps[s.instance]!.inject({
                method: "POST",
                url: "/api/account/email",
                remoteAddress: anyAddress(),
                headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${here.token}`, [PAGE_SESSION_HEADER]: here.id },
                payload: JSON.stringify({ password: PASSWORDS[passwordOf.get(here.account)!], email: to }),
              });
            }
            assert.equal(res.statusCode, 200, res.body);
            assert.equal(res.headers["set-cookie"], undefined, "this device keeps its token");
            for (const other of [...live.values()]) if (other.account === here.account && other.id !== here.id) live.delete(other.id);
            break;
          }
          case "deleteAccount": {
            const here = sessionOf(s.device);
            if (!here) break;
            const res = await apps[s.device % 2]!.inject({
              method: "DELETE",
              url: "/api/account",
              remoteAddress: anyAddress(),
              headers: { "sec-fetch-site": "same-origin", "content-type": "application/json", cookie: `hoard=${here.token}`, [PAGE_SESSION_HEADER]: here.id },
              payload: JSON.stringify({ password: PASSWORDS[passwordOf.get(here.account)!] }),
            });
            assert.equal(res.statusCode, 204, res.body);
            deleted.add(here.account);
            for (const other of [...live.values()]) if (other.account === here.account) live.delete(other.id);
            cookies[s.device] = undefined;
            break;
          }
          case "endAll": {
            const which = accounts[s.account]!;
            await withTx(pools[0]!, (tx) => endSessions(tx, which, { all: true }, "admin", request().log));
            for (const other of [...live.values()]) if (other.account === which) live.delete(other.id);
            break;
          }
          case "expire": {
            const here = sessionOf(s.device);
            if (!here) break;
            await pools[0]!.query("update auth_sessions set expires_at = now() - interval '1 second' where id = $1", [here.id]);
            live.delete(here.id);
            break;
          }
        }
        await checkAgainstModel(accounts, cookies, live);
      }
    }),
    { seed, numRuns: runs ?? 60 },
  );

  for (const canary of canaries) assert.ok(!log.text.includes(canary), "no token, address or name in the log");
  assert.ok(log.text.includes('"msg":"sessions ended"'));
});

/** A client address of its own for each request, so the request limiter's 120 a minute per address never answers in place of the route. */
function anyAddress(): string {
  return `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`;
}

/** A request as startSession() reads it, logging into the apps' capture. */
function request(token?: string): SessionRequest {
  return {
    cookies: token === undefined ? {} : { hoard: token },
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:131.0) Gecko/20100101 Firefox/131.0" },
    log: { info: (fields, msg) => log.write(`${JSON.stringify({ level: 30, msg, ...fields })}\n`) },
  };
}

async function checkAgainstModel(accounts: string[], cookies: Array<string | undefined>, live: Map<string, Session>): Promise<void> {
  const { rows } = await pools[0]!.query<{ id: string; user_id: string; token_hash: Buffer } & Record<string, unknown>>(
    "select * from auth_sessions where user_id = any($1::uuid[]) and expires_at > now() order by id",
    [accounts],
  );
  assert.deepEqual(
    rows.map((r) => `${r.id} ${r.user_id}`),
    [...live.values()].map((s) => `${s.id} ${s.account}`).sort(),
    "exactly the model's sessions live",
  );
  for (const row of rows) {
    const session = live.get(row.id)!;
    assert.deepEqual(row.token_hash, sha256(session.token), "only the token's hash is stored");
    for (const value of Object.values(row)) assert.ok(!String(value).includes(session.token), "no column holds the token");
  }
  for (let d = 0; d < cookies.length; d++) {
    const token = cookies[d];
    const session = [...live.values()].find((s) => s.token === token);
    // Either instance answers for any device.
    const res = await apps[d % 2]!.inject({ url: "/api/account", remoteAddress: anyAddress(), headers: token ? { cookie: `hoard=${token}` } : {} });
    if (session) {
      assert.equal(res.statusCode, 200, `device ${d} is signed in`);
      assert.equal(res.json<{ account: { id: string } }>().account.id, session.account, `device ${d} is its session's account`);
    } else {
      assert.equal(res.statusCode, 401, `device ${d} is signed out`);
    }
  }
}
