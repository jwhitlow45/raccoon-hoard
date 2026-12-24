import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { FastifyInstance, InjectOptions, RouteOptions } from "fastify";
import pg from "pg";
import { sha256 } from "#core/server/tokens.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { mintConfirmLink, mintEmailChangeLink, mintResetLink, mintSignupLink } from "../accounts/emailLinks.ts";
import { mintInvite } from "../accounts/invites.ts";
import { buildApp } from "../app.ts";
import { hashPassword } from "../auth/passwords.ts";
import { withTx } from "../auth/tx.ts";
import { seedInvite } from "../campaigns/fixtures.ts";
import { DEVELOPMENT_ORIGIN, loadConfig } from "../config.ts";
import { FakeTransport } from "../fixtures/mailFakes.ts";
import { startOidcProvider } from "../fixtures/oidcProvider.ts";
import { keysOf, withRoutes } from "../fixtures/routes.ts";
import { finishTrip, linkIdentity, ssoConfig, tripTo } from "../fixtures/ssoTrips.ts";
import { accountWithPassword, EMAIL_ORIGIN, emailConfig, freshIp, mailSettled, ownerPool, pageSession, prepareTestDatabase, scratchDatabase, TEST_APP_ROLE, TestHasher, testPool } from "../itesting.ts";
import { LogCapture } from "../testing.ts";

/**
 * Every route these flows add that changes anything refuses a request that
 * is not provably from the app's own pages (docs/design/m1-accounts.md,
 * sections 3 and 11, CSRF, and docs/design/m2-campaigns.md, section 12,
 * CSRF), sign-in and sign-up included, so another site
 * cannot sign a visitor in to an account it controls. Each refused request
 * carries a body that would have acted, and changes nothing.
 *
 * Each of them, and each route that writes pages, is also held to the
 * session its page was opened under, so a tab left open never acts for the
 * account signed in since (docs/design/m6-players.md, D-261223-615 and
 * D-261223-619), or is on `NOT_BOUND` with its reason. The routes come from
 * the apps as they register them, so one added anywhere fails here until it
 * is placed.
 */

const PASSWORD = "otter-lantern-maple-harbor-kettle";

let db: Awaited<ReturnType<typeof scratchDatabase>>;
let pool: pg.Pool;
let owner: pg.Pool;
let app: FastifyInstance;
/** A server with email, for the routes only such a server has. Its origin is the one its CSRF check compares. */
let mailApp: FastifyInstance;
/** A server with a sign-in provider, for the routes only such a server has. */
let ssoApp: FastifyInstance;
let sso: Awaited<ReturnType<typeof startOidcProvider>>;
/** Every route of the three servers, as each registered them. */
const registered: RouteOptions[] = [];
const hasher = new TestHasher();

/** A server the tests call, with its routes added to `registered`. One after another, since each listens for its own app. */
async function built(build: () => Promise<FastifyInstance>): Promise<FastifyInstance> {
  const { app, routes } = await withRoutes(build);
  registered.push(...routes);
  return app;
}

/** A server with neither email nor a sign-in provider. */
const plainServer = () => buildApp({ config: loadConfig({ NODE_ENV: "development", DATABASE_URL: db.url, DATABASE_APP_ROLE: TEST_APP_ROLE }), pool, log: new LogCapture(), dist: null, hasher });

before(async () => {
  db = await scratchDatabase();
  pool = testPool({ connectionString: db.url });
  owner = ownerPool(db.url);
  await prepareTestDatabase(db.url);
  app = await built(plainServer);
  const transport = new FakeTransport();
  transport.auto = true;
  mailApp = await built(() => buildApp({ config: emailConfig(db.url), pool, log: new LogCapture(), dist: null, hasher, transport }));
  sso = await startOidcProvider();
  ssoApp = await built(() => buildApp({ config: ssoConfig(db.url, sso.provider), pool, log: new LogCapture(), dist: null, hasher }));
});

after(async () => {
  await app?.close();
  await mailApp?.close();
  await ssoApp?.close();
  await sso?.close();
  await pool?.end();
  await owner?.end();
  await db?.drop();
});

/** A route, and a request that would act if it got through, made fresh for each try: its body, and a device's cookie when it needs a session. `bound` has it name that session too, as the Account page does. */
type Attempt = { body: unknown; cookie?: string; bound?: true; url?: string; trip?: string };
type Route = { method: "POST" | "DELETE"; url: string; body: () => Promise<Attempt | Record<string, unknown>>; email?: true; sso?: true; what?: string };

const keyOf = (route: Pick<Route, "method" | "url">) => `${route.method} ${route.url}`;
const nameOf = (route: Route) => (route.what === undefined ? keyOf(route) : `${keyOf(route)}, ${route.what}`);

const newAddress = () => `csrf-${randomUUID().slice(0, 8)}@example.com`;

/** A trip that ended on the question, for a person at the provider nobody here is linked to. */
async function strangersQuestion(): ReturnType<typeof tripTo> {
  sso.provider.person = { sub: randomUUID(), email: newAddress(), email_verified: true };
  const trip = await tripTo(ssoApp, sso.provider);
  assert.equal((await finishTrip(ssoApp, trip)).statusCode, 200);
  return trip;
}

/** A device of an account with no password, linked to the person the provider signs in now. */
async function linkedDevice(): Promise<string> {
  const { cookie } = await devices();
  sso.provider.person = { sub: randomUUID() };
  const { rows } = await owner.query<{ id: string }>("update users set password_hash = null where id = (select user_id from auth_sessions where token_hash = $1) returning id", [sha256(cookie)]);
  await linkIdentity(owner, sso.provider, rows[0]!.id);
  return cookie;
}

/** An account that can sign in, by its ID and address. */
async function member(): Promise<{ id: string; email: string }> {
  const email = newAddress();
  return { id: await accountWithPassword(pool, hasher, { email, password: PASSWORD }), email };
}

/** A signed-in device of a fresh account, and a second device of the same account. */
async function devices(): Promise<{ cookie: string; other: string }> {
  const email = newAddress();
  await accountWithPassword(pool, hasher, { email, password: PASSWORD });
  const signIn = async () => {
    const res = await app.inject({ method: "POST", url: "/api/sign-in", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" }, payload: JSON.stringify({ email, password: PASSWORD }) });
    return res.cookies.find((c) => c.name === "hoard")!.value;
  };
  return { cookie: await signIn(), other: await signIn() };
}

/** A signed-in device of a fresh account, and a campaign it made through its route, so it is the campaign's DM. Archived as the owner when asked. */
async function dmOfCampaign(opts: { archived?: boolean } = {}): Promise<{ cookie: string; campaignId: string; name: string }> {
  const { cookie } = await devices();
  const name = `Cross Site ${randomUUID().slice(0, 8)}`;
  const res = await app.inject({ method: "POST", url: "/api/campaigns", remoteAddress: freshIp(), headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", cookie: `hoard=${cookie}`, ...(await pageSession(pool, cookie)) }, payload: JSON.stringify({ name }) });
  const campaignId = res.json<{ campaign: { id: string } }>().campaign.id;
  if (opts.archived) await owner.query("update campaigns set archived_at = now() where id = $1", [campaignId]);
  return { cookie, campaignId, name };
}

/** A new account added to the campaign as the owner, with its role. Its ID. */
async function memberOf(campaignId: string, role: "player" | "viewer"): Promise<string> {
  const id = (await member()).id;
  await owner.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, $3)", [campaignId, id, role]);
  return id;
}

async function sessionIdOf(cookie: string): Promise<string> {
  const { rows } = await pool.query<{ id: string }>("select id from auth_sessions where token_hash = $1", [sha256(cookie)]);
  return rows[0]!.id;
}

const ROUTES: Route[] = [
  {
    method: "POST",
    url: "/api/sign-in",
    body: async () => {
      const email = `csrf-${randomUUID().slice(0, 8)}@example.com`;
      await accountWithPassword(pool, hasher, { email, password: PASSWORD });
      return { email, password: PASSWORD };
    },
  },
  { method: "POST", url: "/api/sso/start", what: "to sign in", sso: true, body: async () => ({ kind: "sign_in" }) },
  {
    method: "POST",
    url: "/api/sso/finish",
    sso: true,
    body: async () => {
      const { id } = await member();
      await linkIdentity(owner, sso.provider, id);
      const { token, returned } = await tripTo(ssoApp, sso.provider);
      return { body: returned, trip: token };
    },
  },
  {
    method: "POST",
    url: "/api/sso/answer",
    what: "making an account",
    sso: true,
    body: async () => {
      const { token, returned } = await strangersQuestion();
      return { body: { state: returned.state, answer: "new", displayName: "Cross Site", invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token }, trip: token };
    },
  },
  {
    method: "POST",
    url: "/api/sso/answer",
    what: "cancelling",
    sso: true,
    body: async () => {
      const { token, returned } = await strangersQuestion();
      return { body: { state: returned.state, answer: "cancel" }, trip: token };
    },
  },
  {
    method: "POST",
    url: "/api/sso/start",
    what: "for a link",
    sso: true,
    body: async () => ({ body: { kind: "link", password: PASSWORD }, cookie: (await devices()).cookie, bound: true }),
  },
  {
    method: "POST",
    url: "/api/sso/start",
    what: "to confirm a change",
    sso: true,
    body: async () => ({ body: { kind: "confirm", change: "delete" }, cookie: await linkedDevice(), bound: true }),
  },
  {
    method: "POST",
    url: "/api/sso/finish",
    what: "confirming a change",
    sso: true,
    body: async () => {
      const cookie = await linkedDevice();
      const { token, returned } = await tripTo(ssoApp, sso.provider, { session: cookie, start: { kind: "confirm", change: "delete" } });
      return { body: returned, cookie, trip: token };
    },
  },
  {
    method: "POST",
    url: "/api/sso/answer",
    what: "linking",
    sso: true,
    body: async () => {
      const { cookie } = await devices();
      sso.provider.person = { sub: randomUUID() };
      const { token, returned } = await tripTo(ssoApp, sso.provider, { session: cookie, start: { kind: "link", password: PASSWORD } });
      assert.equal((await finishTrip(ssoApp, { token, returned }, { session: cookie })).statusCode, 200);
      return { body: { state: returned.state, answer: "link" }, cookie, trip: token };
    },
  },
  {
    method: "DELETE",
    url: "/api/account/sso",
    sso: true,
    body: async () => {
      const cookie = await linkedDevice();
      await owner.query("update users set password_hash = $2 where id = (select user_id from auth_sessions where token_hash = $1)", [sha256(cookie), await hashPassword(hasher, PASSWORD)]);
      return { body: { password: PASSWORD }, cookie, bound: true };
    },
  },
  { method: "POST", url: "/api/sign-up-invites/check", body: async () => ({ invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token }) },
  {
    method: "POST",
    url: "/api/sign-up/invite",
    body: async () => ({ invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token, email: `csrf-${randomUUID().slice(0, 8)}@example.com`, displayName: "Cross Site", password: PASSWORD }),
  },
  { method: "DELETE", url: "/api/session", body: async () => ({ body: undefined, cookie: (await devices()).cookie }) },
  { method: "POST", url: "/api/account/name", body: async () => ({ body: { displayName: "Cross Site" }, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/account/look", body: async () => ({ body: { scale: 115, easyFont: true }, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/account/password", body: async () => ({ body: { password: PASSWORD, newPassword: "harbor-kettle-otter-lantern-maple" }, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/account/email", what: "without email", body: async () => ({ body: { password: PASSWORD, email: newAddress() }, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/account/email", what: "with email", email: true, body: async () => ({ body: { password: PASSWORD, email: newAddress() }, cookie: (await devices()).cookie, bound: true }) },
  { method: "DELETE", url: "/api/account", body: async () => ({ body: { password: PASSWORD }, cookie: (await devices()).cookie, bound: true }) },
  {
    method: "DELETE",
    url: "/api/sessions/:id",
    body: async () => {
      const { cookie, other } = await devices();
      return { body: undefined, cookie, bound: true, url: `/api/sessions/${await sessionIdOf(other)}` };
    },
  },
  { method: "POST", url: "/api/sessions/sign-out-others", body: async () => ({ body: {}, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/sign-up", email: true, body: async () => ({ email: newAddress(), invite: (await mintInvite(pool, { uses: 1, days: 1, note: null })).token }) },
  {
    method: "POST",
    url: "/api/sign-up/finish",
    email: true,
    body: async () => {
      const { invite } = await mintInvite(pool, { uses: 1, days: 1, note: null });
      return { token: await withTx(pool, (tx) => mintSignupLink(tx, newAddress(), invite.id)), displayName: "Cross Site", password: PASSWORD };
    },
  },
  { method: "POST", url: "/api/email-links/check", body: async () => ({ token: (await withTx(pool, async (tx) => mintResetLink(tx, (await member()).id, 30)))!.token, purpose: "reset" }) },
  { method: "POST", url: "/api/password/forgot", email: true, body: async () => ({ email: (await member()).email }) },
  { method: "POST", url: "/api/password/reset", body: async () => ({ token: (await withTx(pool, async (tx) => mintResetLink(tx, (await member()).id, 30)))!.token, password: "harbor-kettle-otter-lantern-maple" }) },
  {
    method: "POST",
    url: "/api/email/confirm",
    body: async () => {
      const m = await member();
      return { token: await withTx(pool, (tx) => mintConfirmLink(tx, m.id, m.email)) };
    },
  },
  {
    method: "POST",
    url: "/api/email/confirm",
    what: "with an email change link",
    body: async () => {
      const { cookie } = await devices();
      const sessionId = await sessionIdOf(cookie);
      const { rows } = await pool.query<{ user_id: string }>("select user_id from auth_sessions where id = $1", [sessionId]);
      return { token: await withTx(pool, (tx) => mintEmailChangeLink(tx, { accountId: rows[0]!.user_id, epoch: 1, sessionId }, newAddress())) };
    },
  },
  { method: "POST", url: "/api/email/confirm/send", email: true, body: async () => ({ body: {}, cookie: (await devices()).cookie, bound: true }) },
  { method: "POST", url: "/api/campaigns", body: async () => ({ body: { name: "Cross Site" }, cookie: (await devices()).cookie, bound: true }) },
  {
    method: "POST",
    url: "/api/campaigns/:id/name",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      return { body: { name: "Renamed Cross Site" }, cookie, bound: true, url: `/api/campaigns/${campaignId}/name` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/archive",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      return { body: {}, cookie, bound: true, url: `/api/campaigns/${campaignId}/archive` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/reopen",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign({ archived: true });
      return { body: {}, cookie, bound: true, url: `/api/campaigns/${campaignId}/reopen` };
    },
  },
  {
    method: "DELETE",
    url: "/api/campaigns/:id",
    body: async () => {
      const { cookie, campaignId, name } = await dmOfCampaign();
      return { body: { name }, cookie, bound: true, url: `/api/campaigns/${campaignId}` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/invites",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      return { body: { role: "player", uses: 6, days: 7 }, cookie, bound: true, url: `/api/campaigns/${campaignId}/invites` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/invites/:inviteId/code",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const { id } = await seedInvite(owner, campaignId, await accountOf(cookie));
      return { body: {}, cookie, bound: true, url: `/api/campaigns/${campaignId}/invites/${id}/code` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/invites/email",
    email: true,
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      // The server with email asks for a confirmed address before an invite.
      await owner.query("update users set email_confirmed_at = now() where id = $1", [await accountOf(cookie)]);
      return { body: { email: newAddress(), role: "player" }, cookie, bound: true, url: `/api/campaigns/${campaignId}/invites/email` };
    },
  },
  {
    method: "DELETE",
    url: "/api/campaigns/:id/invites/:inviteId",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const { id } = await seedInvite(owner, campaignId, await accountOf(cookie));
      return { body: undefined, cookie, bound: true, url: `/api/campaigns/${campaignId}/invites/${id}` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/members/:accountId/role",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const target = await memberOf(campaignId, "player");
      return { body: { role: "viewer" }, cookie, bound: true, url: `/api/campaigns/${campaignId}/members/${target}/role` };
    },
  },
  {
    method: "DELETE",
    url: "/api/campaigns/:id/members/:accountId",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const target = await memberOf(campaignId, "player");
      return { body: { endSharedInvites: true }, cookie, bound: true, url: `/api/campaigns/${campaignId}/members/${target}` };
    },
  },
  {
    method: "DELETE",
    url: "/api/campaigns/:id/held-seats/:departureId",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const { rows } = await owner.query<{ id: string }>("insert into page_owner_departures (id, campaign_id, account_id) values ($1, $2, $3) returning id", [randomUUID(), campaignId, (await member()).id]);
      return { body: undefined, cookie, bound: true, url: `/api/campaigns/${campaignId}/held-seats/${rows[0]!.id}` };
    },
  },
  {
    method: "POST",
    url: "/api/campaigns/:id/leave",
    what: "handing the campaign on",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      const heir = await memberOf(campaignId, "viewer");
      return { body: { handTo: heir }, cookie, bound: true, url: `/api/campaigns/${campaignId}/leave` };
    },
  },
  {
    method: "POST",
    url: "/api/campaign-invites/check",
    body: async () => {
      const { cookie, campaignId } = await dmOfCampaign();
      return { code: (await seedInvite(owner, campaignId, await accountOf(cookie))).code };
    },
  },
  {
    method: "POST",
    url: "/api/sign-up",
    what: "from a campaign invite",
    email: true,
    body: async () => {
      const dm = await dmOfCampaign();
      return { email: newAddress(), campaignInvite: (await seedInvite(owner, dm.campaignId, await accountOf(dm.cookie))).token };
    },
  },
  {
    method: "POST",
    url: "/api/sign-up/finish",
    what: "from a campaign invite",
    email: true,
    body: async () => {
      const dm = await dmOfCampaign();
      const { id } = await seedInvite(owner, dm.campaignId, await accountOf(dm.cookie));
      return { token: await withTx(pool, (tx) => mintSignupLink(tx, newAddress(), id, "campaign")), displayName: "Cross Site", password: PASSWORD };
    },
  },
  {
    method: "POST",
    url: "/api/sign-up/invite",
    what: "from a campaign invite",
    body: async () => {
      const dm = await dmOfCampaign();
      const { code } = await seedInvite(owner, dm.campaignId, await accountOf(dm.cookie));
      return { campaignCode: code, campaignId: dm.campaignId, email: newAddress(), displayName: "Cross Site", password: PASSWORD };
    },
  },
  {
    method: "POST",
    url: "/api/campaign-invites/join",
    body: async () => {
      const dm = await dmOfCampaign();
      const { token } = await seedInvite(owner, dm.campaignId, await accountOf(dm.cookie));
      return { body: { invite: token, campaignId: dm.campaignId }, cookie: (await devices()).cookie, bound: true };
    },
  },
];

const SIGNS_IN = "it signs in or up, before there is an account to act for";
const BY_LINK = "it acts by the link it carries, for the account that link was sent to, whoever is signed in";
const CHECKS = "it reads what a sign-up invite or an emailed link is, signed in or not, and changes nothing";
const SIGNS_OUT = "it signs out whoever is signed in on the device, which is what a person who presses it there wants";
const TRIP = "a trip that links or confirms is held to the session that began it, by the server's own record of the trip";

/**
 * Every request above that names no page's session, with why it needs none.
 * Any other that lacks one would act for whoever is signed in by the time
 * a tab left open sends it.
 */
const NOT_BOUND = new Map<string, string>([
  ["POST /api/sign-in", SIGNS_IN],
  ["POST /api/sign-up", SIGNS_IN],
  ["POST /api/sign-up, from a campaign invite", SIGNS_IN],
  ["POST /api/sign-up/finish", SIGNS_IN],
  ["POST /api/sign-up/finish, from a campaign invite", SIGNS_IN],
  ["POST /api/sign-up/invite", SIGNS_IN],
  ["POST /api/sign-up/invite, from a campaign invite", SIGNS_IN],
  ["POST /api/sso/start, to sign in", SIGNS_IN],
  ["DELETE /api/session", SIGNS_OUT],
  ["POST /api/sign-up-invites/check", CHECKS],
  ["POST /api/campaign-invites/check", "it works signed out and never uses the invite, and all it writes is a refused one's count against the address's budget and the server's"],
  ["POST /api/email-links/check", CHECKS],
  ["POST /api/password/forgot", "it sends a link to the address it carries, for somebody who can't sign in"],
  ["POST /api/password/reset", BY_LINK],
  ["POST /api/email/confirm", BY_LINK],
  ["POST /api/email/confirm, with an email change link", BY_LINK],
  ["POST /api/sso/finish", SIGNS_IN],
  ["POST /api/sso/finish, confirming a change", TRIP],
  ["POST /api/sso/answer, linking", TRIP],
  ["POST /api/sso/answer, making an account", SIGNS_IN],
  ["POST /api/sso/answer, cancelling", "it ends the question of the trip this browser's own cookie names, and changes no account"],
]);

/** The routes that write a campaign's pages, each with a body it takes. */
const CAMPAIGN = randomUUID();
const PAGE = randomUUID();
const PAGE_WRITES: Array<{ method: "POST" | "DELETE"; url: string; body?: unknown }> = [
  { method: "POST", url: "/api/campaigns/:id/pages", body: { type: "person", title: "Left open" } },
  { method: "POST", url: "/api/campaigns/:id/pages/match", body: { q: "Left" } },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/duplicate", body: {} },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/body", body: { baseRev: 0, saveId: randomUUID(), doc: { type: "doc", content: [{ type: "paragraph" }] }, newLinks: {} } },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/properties", body: { title: "Left open" } },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/cover", body: { cover: null } },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/type", body: { type: "place" } },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/audience", body: { audience: "party" } },
  { method: "DELETE", url: "/api/campaigns/:id/pages/:pageId" },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/restore", body: {} },
  { method: "DELETE", url: "/api/campaigns/:id/trash/:pageId" },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/images", body: Buffer.from("not a picture") },
  { method: "POST", url: "/api/campaigns/:id/pages/:pageId/images/fetch", body: { url: "https://example.com/left-open.png" } },
];

async function accountOf(cookie: string): Promise<string> {
  const { rows } = await pool.query<{ user_id: string }>("select user_id from auth_sessions where token_hash = $1", [sha256(cookie)]);
  return rows[0]!.user_id;
}

/** The request a route's attempt makes, with the headers a test adds. */
async function attempt(route: Route, headers: Record<string, string>): Promise<InjectOptions> {
  const made = await route.body();
  const { body, cookie, bound, url, trip }: Attempt = "body" in made ? (made as Attempt) : { body: made };
  const cookies = [...(cookie ? [`hoard=${cookie}`] : []), ...(trip ? [`hoard-sso=${trip}`] : [])].join("; ");
  return {
    method: route.method,
    url: url ?? route.url,
    remoteAddress: freshIp(),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(cookies ? { cookie: cookies } : {}), ...(bound && cookie ? { [PAGE_SESSION_HEADER]: await sessionIdOf(cookie) } : {}), ...headers },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  };
}

/** The headers each refused request carries, for a server at `own`. */
function refused(own: string): Array<[string, Record<string, string>]> {
  return [
    ["Sec-Fetch-Site: cross-site", { "sec-fetch-site": "cross-site" }],
    ["Sec-Fetch-Site: same-site", { "sec-fetch-site": "same-site" }],
    ["Sec-Fetch-Site: none", { "sec-fetch-site": "none" }],
    ["a wrong Origin", { origin: "https://evil.example" }],
    ["Origin: null", { origin: "null" }],
    ["no Origin and no Sec-Fetch-Site", {}],
    ["Sec-Fetch-Site: cross-site beside the app's own Origin", { "sec-fetch-site": "cross-site", origin: own }],
  ];
}

/**
 * Everything these routes could change: sessions and their tokens,
 * accounts, their addresses, names, passwords, epochs and confirmations,
 * invite uses, email links, made, spent or deleted, and campaigns, their
 * names and whether they are archived, their members and their invites,
 * with each one's code, uses and revocation, the seats held for those who
 * left, and linked identities and
 * trips to the sign-in provider. Read once the mail queue has
 * run whatever a request queued, as the owner, whom row-level security
 * does not bind.
 */
async function counts(): Promise<Record<string, unknown>> {
  await mailSettled(mailApp);
  const { rows } = await owner.query(
    `select (select count(*)::int from auth_sessions) as sessions,
       (select string_agg(encode(token_hash, 'hex'), ',' order by id) from auth_sessions) as tokens,
       (select count(*)::int from users) as users,
       (select string_agg(email || display_name || coalesce(password_hash, '-') || auth_epoch || ui_scale || easy_font || coalesce(email_confirmed_at::text, '-'), ',' order by id) from users) as accounts,
       (select coalesce(sum(uses), 0)::int from signup_invites) as uses,
       (select string_agg(encode(token_hash, 'hex') || coalesce(used_at::text, '-'), ',' order by token_hash) from email_tokens) as links,
       (select string_agg(id::text || name || coalesce(archived_at::text, '-'), ',' order by id) from campaigns) as campaigns,
       (select string_agg(campaign_id::text || account_id::text || role, ',' order by campaign_id, account_id) from campaign_members) as members,
       (select string_agg(id::text || coalesce(encode(code_hash, 'hex'), '-') || uses || coalesce(revoked_at::text, '-'), ',' order by id) from campaign_invites) as invites,
       (select string_agg(id::text || coalesce(freed_at::text, '-'), ',' order by id) from page_owner_departures) as departures,
       (select string_agg(issuer || subject || user_id || label, ',' order by issuer, subject) from sso_identities) as identities,
       (select string_agg(encode(token_hash, 'hex') || kind || coalesce(subject, '-'), ',' order by token_hash) from sso_flows) as trips,
       (select string_agg(encode(token_hash, 'hex') || change, ',' order by token_hash) from sso_proofs) as proofs`,
  );
  return rows[0]!;
}

for (const route of ROUTES) {
  // A route only a server with email has is tried on one, at its own origin.
  const own = route.email ? EMAIL_ORIGIN : DEVELOPMENT_ORIGIN;
  const on = () => (route.email ? mailApp : route.sso ? ssoApp : app);
  describe(nameOf(route), () => {
    for (const [what, headers] of refused(own)) {
      test(`refuses ${what}, changing nothing`, async () => {
        const request = await attempt(route, headers);
        const before = await counts();
        const res = await on().inject(request);
        assert.equal(res.statusCode, 403);
        assert.deepEqual(res.json(), { error: "cross_origin" });
        assert.equal(res.headers["set-cookie"], undefined);
        assert.deepEqual(await counts(), before);
      });
    }

    test("refuses text/plain, the body a cross-site form can send without a preflight", async () => {
      const request = await attempt(route, { "sec-fetch-site": "same-origin" });
      const before = await counts();
      const res = await on().inject({ ...request, headers: { ...request.headers, "content-type": "text/plain" }, payload: request.payload ?? "{}" });
      assert.equal(res.statusCode, 415);
      assert.deepEqual(await counts(), before);
    });

    test("takes the app's own origin when the browser sends no Sec-Fetch-Site, as over plain http", async () => {
      const request = await attempt(route, { origin: own });
      const before = await counts();
      const res = await on().inject(request);
      assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body}`);
      // The two checks only read, so only they change nothing.
      if (!route.url.endsWith("/check")) assert.notDeepEqual(await counts(), before, "the same request from the app's own page acts");
    });

    if (NOT_BOUND.has(nameOf(route))) return;

    test("answers 409 to a page opened under another session, and to one that names none, changing nothing", async () => {
      const request = await attempt(route, { "sec-fetch-site": "same-origin" });
      assert.ok(PAGE_SESSION_HEADER in request.headers!, "it names its page's session, or is on NOT_BOUND with why it needs none");
      const { [PAGE_SESSION_HEADER]: _own, ...unnamed } = request.headers!;
      // The tab was left open on one account's page, and the device has signed in to another since.
      const left = await sessionIdOf((await devices()).cookie);
      const before = await counts();
      for (const headers of [{ ...unnamed, [PAGE_SESSION_HEADER]: left }, unnamed]) {
        const res = await on().inject({ ...request, headers });
        assert.equal(res.statusCode, 409, res.body);
        assert.deepEqual(res.json(), { error: "session_changed" });
        assert.equal(res.headers["set-cookie"], undefined);
        assert.deepEqual(await counts(), before);
      }
      // The same request with its own session acts, so the refusal is the name's and nothing else's.
      const res = await on().inject({ ...request, remoteAddress: freshIp() });
      assert.ok(res.statusCode < 300, `${res.statusCode} ${res.body}`);
      assert.notDeepEqual(await counts(), before);
    });
  });
}

/** Every route that can change something, of those an app registered. */
const writes = (routes: readonly RouteOptions[]) => keysOf(routes).filter((key) => !/^(GET|HEAD) /.test(key));

/** The routes that can change something and stand in neither table above. */
function unplaced(routes: readonly RouteOptions[]): string[] {
  const placed = new Set([...ROUTES, ...PAGE_WRITES].map(keyOf));
  return writes(routes).filter((key) => !placed.has(key));
}

describe("every route that writes", () => {
  test("is in one of the two tables, so it is held to its page's session or says why not, and neither table names a route that is gone", () => {
    assert.deepEqual(unplaced(registered), []);
    const known = new Set(writes(registered));
    for (const route of [...ROUTES, ...PAGE_WRITES]) assert.ok(known.has(keyOf(route)), `${keyOf(route)} is registered`);
    const rows = new Set(ROUTES.map(nameOf));
    for (const [name, why] of NOT_BOUND) assert.ok(rows.has(name) && why.length > 20, `${name} is a row above, with its reason`);
  });

  test("fails here until it is placed, wherever it is added", async () => {
    const { app: more, routes } = await withRoutes(plainServer, (fastify) => {
      void fastify.register(async (r) => {
        r.post("/api/account/new-thing", async () => ({}));
        r.put("/api/campaigns/:id/new-thing", async () => ({}));
      });
    });
    await more.close();
    assert.deepEqual(unplaced(routes), ["POST /api/account/new-thing", "PUT /api/campaigns/:id/new-thing"]);
  });

  for (const route of PAGE_WRITES) {
    test(`${keyOf(route)} answers 409 to a page opened under another session, and to one that names none, before it looks for the campaign`, async () => {
      const [left, now] = [(await devices()).cookie, (await devices()).cookie];
      const send = async (named: Record<string, string>) => {
        const image = Buffer.isBuffer(route.body);
        const headers = { "sec-fetch-site": "same-origin", cookie: `hoard=${now}`, ...(route.body === undefined ? {} : { "content-type": image ? "image/png" : "application/json" }), ...named };
        const url = route.url.replace(":id", CAMPAIGN).replace(":pageId", PAGE);
        const res = await app.inject({ method: route.method, url, remoteAddress: freshIp(), headers, ...(route.body === undefined ? {} : { payload: image ? (route.body as Buffer) : JSON.stringify(route.body) }) });
        return [res.statusCode, res.json()];
      };
      assert.deepEqual(await send(await pageSession(pool, left)), [409, { error: "session_changed" }]);
      assert.deepEqual(await send({}), [409, { error: "session_changed" }]);
      assert.deepEqual(await send(await pageSession(pool, now)), [404, { error: "not_found" }], "under its own it gets as far as the campaign, which is made up");
    });
  }
});

describe("the Account page's two lists", () => {
  for (const [url, on] of [
    ["/api/sessions", () => app],
    ["/api/account/sso", () => ssoApp],
  ] as const) {
    test(`GET ${url} answers 409 to a page opened under another session, and to one that names none, and shows it nothing`, async () => {
      const [left, now] = [(await devices()).cookie, (await devices()).cookie];
      const read = (named: Record<string, string>) => on().inject({ url, remoteAddress: freshIp(), headers: { cookie: `hoard=${now}`, ...named } });
      for (const named of [await pageSession(pool, left), {}]) {
        const res = await read(named);
        assert.deepEqual([res.statusCode, res.json()], [409, { error: "session_changed" }]);
      }
      assert.equal((await read(await pageSession(pool, now))).statusCode, 200);
    });
  }
});
