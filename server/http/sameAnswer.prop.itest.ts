import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { normalizeEmail } from "#shared/accounts.ts";
import { setSignupMode } from "../accounts/signupMode.ts";
import { buildApp } from "../app.ts";
import { loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, emailConfig, freshIp, mailSettled, pageSession, prepareTestDatabase, recordingPool, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * The same answer for every address (docs/design/m1-accounts.md, sections
 * 4.8 and 11, Same answer and Same time), over generated addresses in
 * generated case and spacing: a wrong password to a live account, to a
 * deleted one and to an address that never had one answers the same
 * status, body and headers, the date aside, after exactly one verify each.
 * On a server without email every account is unconfirmed, so the live
 * accounts are unconfirmed ones. On a server with email, sign-up and
 * Forgot password answer a confirmed, an unconfirmed, a deleted and an
 * unknown address alike, after the same statements, since everything that
 * reads the address runs in the mail queue after the answer, and so does
 * an email change asked for by a signed-in account.
 */

const { seed, runs } = runSettings(process.env);

const ATOM_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+/=?^_`{|}~-".split("");
const atom = fc.array(fc.constantFrom(...ATOM_CHARS), { minLength: 1, maxLength: 10 }).map((c) => c.join(""));
const local = fc.array(atom, { minLength: 1, maxLength: 3 }).map((a) => a.join("."));
const label = fc.array(fc.constantFrom(..."abcxyz019".split("")), { minLength: 1, maxLength: 8 }).map((c) => c.join(""));
const host = fc.tuple(fc.array(label, { minLength: 1, maxLength: 2 }), fc.constantFrom("com", "org", "example")).map(([labels, top]) => [...labels, top].join("."));
const address = fc.tuple(local, host).map(([l, h]) => `${l}@${h}`);
/** The address as someone might type it: any case, with spaces or tabs around it. */
const typed = fc.tuple(address, fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), fc.constantFrom("", " ", "\t", "  ")).map(([a, flips, pad]) => `${pad}${[...a].map((c, i) => (flips[i % 8] ? c.toUpperCase() : c)).join("")}${pad}`);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let app: FastifyInstance;
let mailApp: FastifyInstance;
const statements: string[] = [];
const hasher = new TestHasher();

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  await prepareTestDatabase(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, hasher });
  const transport = new FakeTransport();
  transport.auto = true;
  mailApp = await buildApp({ config: emailConfig(db.url), pool: recordingPool(pool, statements), log: new LogCapture(), dist: null, hasher, transport });
  await setSignupMode(pool, "open");
});

after(async () => {
  await app?.close();
  await mailApp?.close();
  await pool?.end();
  await db?.drop();
});

function wrongSignIn(email: string): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: "/api/sign-in",
    remoteAddress: freshIp(),
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    payload: JSON.stringify({ email, password: "not-the-password-at-all" }),
  });
}

function answer(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

test("a live, a deleted and an unknown address answer a wrong password alike, after one verify each", { timeout: 120_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(typed, typed, typed, async (live, deleted, unknown) => {
      const [liveEmail, deletedEmail, unknownEmail] = [live, deleted, unknown].map((t) => normalizeEmail(t) ?? "");
      fc.pre(new Set([liveEmail, deletedEmail, unknownEmail, ""]).size === 4);
      await pool.query("delete from users where email = any($1)", [[liveEmail, deletedEmail, unknownEmail]]);
      await accountWithPassword(pool, hasher, { email: liveEmail!, password: "otter-lantern-maple-harbor-kettle" });
      const gone = await accountWithPassword(pool, hasher, { email: deletedEmail!, password: "otter-lantern-maple-harbor-kettle" });
      await pool.query("delete from users where id = $1", [gone]);

      const answers = [];
      for (const email of [live, deleted, unknown]) {
        const before = hasher.verifies;
        answers.push(answer(await wrongSignIn(email)));
        assert.equal(hasher.verifies - before, 1);
      }
      assert.equal(answers[0]?.status, 401);
      assert.deepEqual(answers[1], answers[0]);
      assert.deepEqual(answers[2], answers[0]);
    }),
    { seed, numRuns: runs ?? 25 },
  );
});

/** One request to a route that queues mail, and the statements it ran before its answer. */
async function queued(url: string, email: string, opts: { cookie?: string; password?: string } = {}): Promise<{ answer: ReturnType<typeof answer>; statements: string[] }> {
  statements.length = 0;
  const headers = { "content-type": "application/json", "sec-fetch-site": "same-origin", ...(opts.cookie ? { cookie: `hoard=${opts.cookie}` } : {}), ...(await pageSession(pool, opts.cookie)) };
  const body = opts.password === undefined ? { email } : { email, password: opts.password };
  const res = await mailApp.inject({ method: "POST", url, remoteAddress: freshIp(), headers, payload: JSON.stringify(body) });
  const ran = [...statements];
  await mailSettled(mailApp);
  return { answer: answer(res), statements: ran };
}

test("sign-up and Forgot password answer a confirmed, an unconfirmed, a deleted and an unknown address alike, after the same statements", { timeout: 120_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(typed, typed, typed, typed, async (confirmed, unconfirmed, deleted, unknown) => {
      const emails = [confirmed, unconfirmed, deleted, unknown].map((t) => normalizeEmail(t) ?? "");
      fc.pre(new Set([...emails, ""]).size === 5);
      await pool.query("delete from users where email = any($1)", [emails]);
      // Every address starts with its mail budgets unspent, so no answer can differ by a skip either.
      await pool.query("delete from rate_events");
      const confirmedId = await accountWithPassword(pool, hasher, { email: emails[0]!, password: "otter-lantern-maple-harbor-kettle" });
      await pool.query("update users set email_confirmed_at = now() where id = $1", [confirmedId]);
      await accountWithPassword(pool, hasher, { email: emails[1]!, password: "otter-lantern-maple-harbor-kettle" });
      const gone = await accountWithPassword(pool, hasher, { email: emails[2]!, password: "otter-lantern-maple-harbor-kettle" });
      await pool.query("delete from users where id = $1", [gone]);

      for (const url of ["/api/sign-up", "/api/password/forgot"]) {
        const answers = [];
        for (const email of [confirmed, unconfirmed, deleted, unknown]) answers.push(await queued(url, email));
        assert.equal(answers[0]?.answer.status, 202, url);
        for (const other of answers.slice(1)) {
          assert.deepEqual(other.answer, answers[0]?.answer, url);
          assert.deepEqual(other.statements, answers[0]?.statements, `${url}: the same statements before the answer`);
        }
      }
    }),
    { seed, numRuns: runs ?? 15 },
  );
});

test("an email change answers a confirmed, an unconfirmed, a deleted and an unknown new address alike, after the same statements", { timeout: 120_000 }, async () => {
  const password = "otter-lantern-maple-harbor-kettle";
  await fc.assert(
    fc.asyncProperty(typed, typed, typed, typed, typed, async (own, confirmed, unconfirmed, deleted, unknown) => {
      const emails = [own, confirmed, unconfirmed, deleted, unknown].map((t) => normalizeEmail(t) ?? "");
      fc.pre(new Set([...emails, ""]).size === 6);
      await pool.query("delete from users where email = any($1)", [emails]);
      // The asking account's own mail allowance starts unspent, so no answer can differ by a skip either.
      await pool.query("delete from rate_events");
      await accountWithPassword(pool, hasher, { email: emails[0]!, password });
      const confirmedId = await accountWithPassword(pool, hasher, { email: emails[1]!, password });
      await pool.query("update users set email_confirmed_at = now() where id = $1", [confirmedId]);
      await accountWithPassword(pool, hasher, { email: emails[2]!, password });
      const gone = await accountWithPassword(pool, hasher, { email: emails[3]!, password });
      await pool.query("delete from users where id = $1", [gone]);
      const signIn = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify({ email: own, password }) });
      const cookie = signIn.cookies.find((c) => c.name === "hoard")!.value;

      const answers = [];
      for (const email of [confirmed, unconfirmed, deleted, unknown]) answers.push(await queued("/api/account/email", email, { cookie, password }));
      assert.equal(answers[0]?.answer.status, 202, answers[0]?.answer.body);
      for (const other of answers.slice(1)) {
        assert.deepEqual(other.answer, answers[0]?.answer);
        assert.deepEqual(other.statements, answers[0]?.statements, "the same statements before the answer");
      }
    }),
    { seed, numRuns: runs ?? 15 },
  );
});
