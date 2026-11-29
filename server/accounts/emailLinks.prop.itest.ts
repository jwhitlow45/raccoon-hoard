import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { sha256 } from "#core/server/tokens.ts";
import { LINK_KINDS, type LinkKind } from "#shared/accounts.ts";
import { buildApp } from "../app.ts";
import { withTx } from "../auth/tx.ts";
import { runSchema } from "../db.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { accountWithPassword, emailConfig, linkToken, mailSettled, scratchDatabase, TestHasher } from "../itesting.ts";
import { LogCapture } from "../testing.ts";
import { mintConfirmLink } from "./emailLinks.ts";
import { setSignupMode } from "./signupMode.ts";

/**
 * Email links against a model (docs/design/m1-accounts.md, sections 4.1
 * and 11, Tokens): random sign-up, reset and confirmation links issued
 * through their routes and jobs on either of two app instances, uses at
 * the right route and at the wrong ones, two uses of one link at once,
 * password changes and address changes (each raising the auth epoch, as
 * they do), and expiries set in SQL. Its invariants, checked after every
 * step:
 *
 * - **Every token at every check:** each token ever issued passes the
 *   check route for its own kind exactly while the model says it works,
 *   and never for another kind.
 * - **At most once, and only at its own route:** a use succeeds exactly
 *   when the model says the link works and the route takes its purpose,
 *   and a refusal anywhere spends nothing.
 * - **Two at once, one through:** two uses of one link on two instances
 *   at once let one through when it works, and none when it does not.
 * - **Nothing reaches the log** but IDs: no token or address.
 */

const { seed, runs } = runSettings(process.env);
const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let apps: FastifyInstance[];
let transports: FakeTransport[];
const hasher = new TestHasher();
const log = new LogCapture();

before(async () => {
  db = await scratchDatabase();
  pool = new pg.Pool({ connectionString: db.url });
  await runSchema(pool);
  await setSignupMode(pool, "open");
  transports = [new FakeTransport(), new FakeTransport()];
  for (const t of transports) t.auto = true;
  apps = await Promise.all(transports.map((transport) => buildApp({ config: emailConfig(db.url, { SIGNUPS_PER_IP_PER_DAY: "1000", SIGNUPS_PER_DAY: "100000" }), pool, log, dist: null, hasher, transport })));
});

after(async () => {
  await Promise.all((apps ?? []).map((app) => app.close()));
  await pool?.end();
  await db?.drop();
});

/** The route that spends each kind of link. */
const ROUTES: Record<LinkKind, string> = { signup: "/api/sign-up/finish", reset: "/api/password/reset", confirm: "/api/email/confirm" };

type Step =
  | { kind: "signUp"; slot: number; instance: number }
  | { kind: "forgot"; slot: number; instance: number }
  | { kind: "confirmLink"; slot: number }
  | { kind: "use"; token: number; route: LinkKind; instance: number }
  | { kind: "race"; token: number }
  | { kind: "passwordChange"; slot: number }
  | { kind: "addressChange"; slot: number }
  | { kind: "expire"; token: number };

const nat = fc.nat({ max: 1_000 });
const instance = fc.integer({ min: 0, max: 1 });
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("signUp" as const), slot: nat, instance }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("forgot" as const), slot: nat, instance }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("confirmLink" as const), slot: nat }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("use" as const), token: nat, route: fc.constantFrom(...LINK_KINDS), instance }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("race" as const), token: nat }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("passwordChange" as const), slot: nat }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("addressChange" as const), slot: nat }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("expire" as const), token: nat }) },
);

/** An account as the model holds it. */
type Account = { id: string; email: string; epoch: number };
/** A link as the model holds it: what it is bound to, and what it was issued under. */
type Link = { token: string; kind: LinkKind; email: string; account: Account | null; epoch: number; used: boolean; expired: boolean; serial: number };

test("random issues, uses, password and address changes and expiries leave exactly the model's links working", { timeout: 600_000 }, async () => {
  const canaries: string[] = [];
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 8, maxLength: 30, size: "medium" }), async (steps) => {
      const fresh = () => {
        const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
        canaries.push(email);
        return email;
      };
      // Two addresses with accounts and two without, and every address an account moves to.
      const accounts = new Map<string, Account>();
      const slots: string[] = [];
      for (let i = 0; i < 2; i++) {
        const email = fresh();
        accounts.set(email, { id: await accountWithPassword(pool, hasher, { email, password: PASSWORD }), email, epoch: 1 });
        slots.push(email);
      }
      slots.push(fresh(), fresh());
      const links: Link[] = [];
      let serial = 0;
      const accountAt = (slot: number) => accounts.get(slots[slot % slots.length]!) ?? null;

      /** Whether a link works, by the rules of section 4.1. */
      const works = (link: Link): boolean => {
        if (link.used || link.expired) return false;
        if (link.kind === "signup") {
          // Only the newest sign-up link to an address, and only while no account uses it.
          const newest = Math.max(...links.filter((l) => l.kind === "signup" && l.email === link.email).map((l) => l.serial));
          return newest === link.serial && !accounts.has(link.email);
        }
        const account = link.account!;
        if (account.email !== link.email) return false;
        if (link.kind === "confirm") return true;
        const newest = Math.max(...links.filter((l) => l.kind === "reset" && l.account === account).map((l) => l.serial));
        return newest === link.serial && account.epoch === link.epoch;
      };

      const issue = (kind: LinkKind, email: string, account: Account | null, token: string) => {
        canaries.push(token);
        links.push({ token, kind, email, account, epoch: account?.epoch ?? 0, used: false, expired: false, serial: ++serial });
      };

      /** The email the step just sent to `email`, or undefined when it sent none. */
      const sentTo = async (on: number, email: string, before: number) => {
        await mailSettled(apps[on]!);
        return transports[on]!.sent.slice(before).filter((m) => m.to === email).at(-1);
      };

      for (const s of steps) {
        // The mail budgets have tests of their own, so every step starts with them unspent.
        await pool.query("delete from rate_events");
        switch (s.kind) {
          case "signUp": {
            const email = slots[s.slot % slots.length]!;
            const before = transports[s.instance]!.sent.length;
            assert.equal((await post(apps[s.instance]!, "/api/sign-up", { email })).statusCode, 202);
            const mail = await sentTo(s.instance, email, before);
            const account = accounts.get(email);
            if (account) issue("reset", email, account, linkToken(mail, "/reset"));
            else issue("signup", email, null, linkToken(mail, "/welcome"));
            break;
          }
          case "forgot": {
            const email = slots[s.slot % slots.length]!;
            const before = transports[s.instance]!.sent.length;
            assert.equal((await post(apps[s.instance]!, "/api/password/forgot", { email })).statusCode, 202);
            const mail = await sentTo(s.instance, email, before);
            const account = accounts.get(email);
            if (account) issue("reset", email, account, linkToken(mail, "/reset"));
            else assert.equal(mail, undefined, "nothing goes to an address no account uses");
            break;
          }
          case "confirmLink": {
            const account = accountAt(s.slot);
            if (!account) break;
            const token = await withTx(pool, (tx) => mintConfirmLink(tx, account.id, account.email));
            // An account a sign-up link made, or one a confirmation already confirmed, gets none.
            const { rows } = await pool.query<{ confirmed: boolean }>("select email_confirmed_at is not null as confirmed from users where id = $1", [account.id]);
            if (rows[0]?.confirmed) assert.equal(token, null);
            else issue("confirm", account.email, account, token!);
            break;
          }
          case "use":
          case "race": {
            const link = links[s.token % Math.max(1, links.length)];
            if (!link) break;
            const route = s.kind === "use" ? s.route : link.kind;
            const ok = works(link) && route === link.kind;
            const answers = s.kind === "use" ? [await spend(apps[s.instance]!, route, link.token)] : await Promise.all(apps.map((app) => spend(app, route, link.token)));
            const through = answers.filter((r) => r.statusCode < 300).length;
            assert.equal(through, ok ? 1 : 0, `${s.kind} of a ${link.kind} link at ${route}: ${answers.map((r) => `${r.statusCode} ${r.body}`).join(", ")}`);
            for (const r of answers) if (r.statusCode >= 300) assert.deepEqual(r.json(), { error: "link_gone" });
            if (!ok) break;
            link.used = true;
            if (link.kind === "signup") {
              const id = answers.find((r) => r.statusCode < 300)!.json<{ account: { id: string } }>().account.id;
              accounts.set(link.email, { id, email: link.email, epoch: 1 });
            } else if (link.kind === "reset") {
              link.account!.epoch++;
            }
            break;
          }
          case "passwordChange": {
            const account = accountAt(s.slot);
            if (!account) break;
            await pool.query("update users set auth_epoch = auth_epoch + 1 where id = $1", [account.id]);
            account.epoch++;
            break;
          }
          case "addressChange": {
            const account = accountAt(s.slot);
            if (!account) break;
            const to = fresh();
            await pool.query("update users set email = $2, auth_epoch = auth_epoch + 1 where id = $1", [account.id, to]);
            accounts.delete(account.email);
            account.email = to;
            account.epoch++;
            accounts.set(to, account);
            slots.push(to);
            break;
          }
          case "expire": {
            const link = links[s.token % Math.max(1, links.length)];
            if (!link) break;
            await pool.query("update email_tokens set expires_at = now() - interval '1 second' where token_hash = $1", [sha256(link.token)]);
            link.expired = true;
            break;
          }
        }
        for (const link of links) {
          for (const kind of LINK_KINDS) {
            const res = await post(apps[randomInt(2)]!, "/api/email-links/check", { token: link.token, purpose: kind });
            const expected = works(link) && kind === link.kind;
            assert.equal(res.statusCode, expected ? 200 : 410, `a ${link.kind} link at the ${kind} check`);
            if (expected) assert.equal(res.json<{ email: string }>().email, link.email);
          }
        }
      }
    }),
    { seed, numRuns: runs ?? 40 },
  );
  for (const canary of canaries) assert.ok(!log.text.includes(canary), "no token or address in the log");
});

function post(app: FastifyInstance, url: string, body: unknown): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url,
    remoteAddress: `10.${randomInt(256)}.${randomInt(256)}.${randomInt(256)}`,
    headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
    payload: JSON.stringify(body),
  });
}

/** A use of a link at the route for `route`'s kind of link, with what that route needs beside the token. */
function spend(app: FastifyInstance, route: LinkKind, token: string): Promise<LightMyRequestResponse> {
  const extra = route === "signup" ? { displayName: "Canary", password: PASSWORD } : route === "reset" ? { password: "harbor-kettle-otter-lantern-maple" } : {};
  return post(app, ROUTES[route], { token, ...extra });
}
