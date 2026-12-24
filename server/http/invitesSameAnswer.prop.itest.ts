import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import pg from "pg";
import { runSettings } from "#core/testing/property.ts";
import { randomToken } from "#core/server/tokens.ts";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { buildApp } from "../app.ts";
import { SessionStore } from "../auth/sessions.ts";
import { withTx } from "../auth/tx.ts";
import { seedCampaign, seedInvite } from "../campaigns/fixtures.ts";
import { newInviteCode } from "../campaigns/invites.ts";
import { loadConfig } from "../config.ts";
import { freshIp, insertAccount, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * One answer for every invite that does not work (docs/design/m2-campaigns.md,
 * section 5.7, and section 12's Same answer row): at the check, signed in
 * or not, and at the join, an unknown, malformed, expired, used-up or
 * revoked invite, an expired or replaced code, an archived campaign, a
 * code that cannot be one in any shape, and at the join a `campaignId`
 * that is not the invite's, each answer the same status, body and
 * headers, the date aside, after exactly one failure row under the
 * address, and one under the server for a code.
 */

const { seed, runs } = runSettings(process.env);

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
let dm: string;
let joiner: { id: string; cookie: string };
let reference: Record<"check" | "join", { status: number; body: string; headers: Record<string, unknown> }>;

const REASONS = ["unknown", "malformed", "expired", "used", "revoked", "codeExpired", "codeReplaced", "archived", "otherCampaign"] as const;
type Reason = (typeof REASONS)[number];

before(async () => {
  db = await scratchDatabase();
  await prepareTestDatabase(db.url);
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  app = await buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null });
  dm = await insertAccount(owner);
  const id = await insertAccount(owner);
  const store = new SessionStore(pool, { name: "hoard", secure: false });
  const row = await withTx(pool, (tx) => store.startSession(tx, { cookies: {}, headers: {}, log: { info: () => undefined } }, id));
  assert.ok(row);
  joiner = { id, cookie: row.token };
  // The answer an invite that never existed gets, which every other reason must match.
  const unknown = { invite: randomToken(), campaignId: randomUUID() };
  reference = { check: shape(await send("check", unknown, freshIp(), false)), join: shape(await send("join", unknown, freshIp(), true)) };
  assert.equal(reference.check.status, 410);
  assert.equal(reference.check.body, JSON.stringify({ error: "invite_gone" }));
});

after(async () => {
  await app?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

async function send(route: "check" | "join", body: Record<string, unknown>, ip: string, signedIn: boolean): Promise<LightMyRequestResponse> {
  const headers = { "sec-fetch-site": "same-origin", "content-type": "application/json", ...(signedIn ? { cookie: `hoard=${joiner.cookie}`, ...(await pageSession(owner, joiner.cookie)) } : {}) };
  return app.inject({ method: "POST", url: `/api/campaign-invites/${route}`, remoteAddress: ip, headers, payload: JSON.stringify(body) });
}

function shape(res: LightMyRequestResponse): { status: number; body: string; headers: Record<string, unknown> } {
  const { date: _date, ...headers } = res.headers;
  return { status: res.statusCode, body: res.body, headers };
}

/** A body that names an invite that does not work for `reason`, by its link or its code, in the campaign it would name at the join. */
async function failing(reason: Reason, byCode: boolean, typedCode: string): Promise<Record<string, unknown>> {
  const campaignId = await seedCampaign(owner, [[dm, "dm"]], { archived: reason === "archived" });
  const ended = reason === "expired" || reason === "used" || reason === "revoked" ? reason : undefined;
  const made = await seedInvite(owner, campaignId, dm, { ended, codeEnded: reason === "codeExpired" });
  let code = made.code!;
  if (reason === "codeReplaced") await owner.query("update campaign_invites set code_hash = sha256(convert_to($2, 'UTF8')) where id = $1", [made.id, newInviteCode()]);
  const otherCampaign = reason === "otherCampaign" ? await seedCampaign(owner, [[dm, "dm"]]) : campaignId;
  if (reason === "unknown") code = newInviteCode();
  if (reason === "malformed") return byCode ? { code: typedCode, campaignId } : { invite: `${made.token}!`, campaignId };
  const secret = byCode ? { code } : { invite: reason === "unknown" ? randomToken() : made.token };
  return { ...secret, campaignId: otherCampaign };
}

/** Text that is no code: the wrong length, a U, a letter no alphabet has, or past 40 characters. */
const notACode = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.constantFrom("", "K7QH2MXA4", "K7QH2MXA4FF", "K7QH 2MXA 4U", "K7QH2MXA4\u00e9", "K7QH2MXA4F".padEnd(41, " ")),
  fc.array(fc.constantFrom(..."0123456789ABCDEFGHJKMNPQRSTVWXYZ- "), { minLength: 41, maxLength: 60 }).map((c) => c.join("")),
);

test("every invite that does not work answers the same at the check and the join, after one failure row each", async () => {
  await fc.assert(
    fc.asyncProperty(fc.constantFrom(...REASONS), fc.boolean(), fc.constantFrom("check", "join"), fc.boolean(), notACode, async (reason, byCode, route, signedIn, typed) => {
      // A code that parses names some invite, and only `malformed` sends one that cannot.
      if (reason === "malformed" && byCode && /^[0-9A-HJKMNP-TV-Z]{10}$/i.test(typed.replace(/[\s-]/g, "").replace(/[ILO]/gi, "0"))) return;
      // A link has no code to expire or replace, and the check names no campaign.
      if (!byCode && (reason === "codeExpired" || reason === "codeReplaced")) return;
      if (route === "check" && reason === "otherCampaign") return;
      const body = await failing(reason, byCode, typed);
      const ip = freshIp();
      const res = await send(route, body, ip, route === "join" || signedIn);
      assert.deepEqual(shape(res), reference[route], `${reason} ${byCode ? "code" : "link"} at the ${route}`);
      const { rows } = await owner.query<{ key: string; n: number }>("select key, count(*)::int as n from rate_events where key = any($1) group by key order by key", [[`invite:ip:${ip}`, `join:ip:${ip}`]]);
      assert.deepEqual(rows, [{ key: `invite:ip:${ip}`, n: 1 }]);
    }),
    { seed, numRuns: runs ?? 120 },
  );
});

test("a refused code adds one row to the server's count, and a refused link none", async () => {
  const before = (await owner.query<{ n: number }>("select count(*)::int as n from rate_events where key = 'invite:site'")).rows[0]!.n;
  await send("check", { code: formatInviteCode(newInviteCode()) }, freshIp(), false);
  await send("join", { code: "nonsense", campaignId: randomUUID() }, freshIp(), true);
  await send("check", { invite: randomToken() }, freshIp(), false);
  await send("join", { invite: "x", campaignId: randomUUID() }, freshIp(), true);
  const after = (await owner.query<{ n: number }>("select count(*)::int as n from rate_events where key = 'invite:site'")).rows[0]!.n;
  assert.equal(after - before, 2);
});
