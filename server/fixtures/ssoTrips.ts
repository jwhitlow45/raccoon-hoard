import assert from "node:assert/strict";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { SSO_RETURNED } from "#shared/accounts.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { loadConfig, type Config } from "../config.ts";
import { freshIp, TEST_APP_ROLE } from "../itesting.ts";
import type { OidcProvider } from "./oidcProvider.ts";

/**
 * Trips to the test provider (./oidcProvider.ts) through the server's own
 * routes, as a browser makes them, for the integration tests of single
 * sign-on.
 */

const SAME_ORIGIN = { "content-type": "application/json", "sec-fetch-site": "same-origin" };

/** A development server's settings with this provider. */
export function ssoConfig(databaseUrl: string, provider: OidcProvider, env: Record<string, string> = {}): Config {
  return loadConfig({
    NODE_ENV: "development",
    DATABASE_URL: databaseUrl,
    DATABASE_APP_ROLE: TEST_APP_ROLE,
    OIDC_ISSUER: provider.issuer,
    OIDC_CLIENT_ID: provider.clientId,
    ...(provider.clientSecret === null ? {} : { OIDC_CLIENT_SECRET: provider.clientSecret }),
    OIDC_PROVIDER_NAME: "Test provider",
    ...env,
  });
}

/** Links whoever the provider signs in now to an account, straight in SQL. */
export async function linkIdentity(owner: pg.Pool, provider: OidcProvider, accountId: string, subject: string = provider.person.sub): Promise<void> {
  await owner.query("delete from sso_identities where issuer = $1 and subject = $2", [provider.issuer, subject]);
  await owner.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, 'bree')", [provider.issuer, subject, accountId]);
}

export type RequestFrom = { ip?: string; session?: string };

function headers(opts: { session?: string | undefined; trip?: string | null }): Record<string, string> {
  const cookies = [...(opts.session ? [`hoard=${opts.session}`] : []), ...(opts.trip ? [`hoard-sso=${opts.trip}`] : [])];
  return { ...SAME_ORIGIN, ...(cookies.length > 0 ? { cookie: cookies.join("; ") } : {}) };
}

/** The header that names a device's session, which the page has from the account's answer. None for a token that opens no session. */
export async function pageOf(app: FastifyInstance, session: string | undefined): Promise<Record<string, string>> {
  if (session === undefined) return {};
  const res = await app.inject({ url: "/api/account", remoteAddress: freshIp(), headers: { cookie: `hoard=${session}` } });
  return res.statusCode === 200 ? { [PAGE_SESSION_HEADER]: res.json<{ sessionId: string }>().sessionId } : {};
}

export async function startTrip(app: FastifyInstance, from: RequestFrom = {}, body: unknown = { kind: "sign_in" }): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: "/api/sso/start", remoteAddress: from.ip ?? freshIp(), headers: { ...headers({ session: from.session }), ...(await pageOf(app, from.session)) }, payload: JSON.stringify(body) });
}

/** What the finish takes, as the callback's fragment gives it to the page. */
export type Returned = { state: string } & Partial<Record<Exclude<keyof typeof SSO_RETURNED, "state">, string>>;

/** The provider's return through the callback, as the browser follows it, with no cookie: a `Strict` one does not come along. */
export async function followReturn(app: FastifyInstance, address: string): Promise<Returned> {
  const { pathname, search } = new URL(address);
  const res = await app.inject({ url: `${pathname}${search}`, remoteAddress: freshIp(), headers: { "sec-fetch-site": "cross-site" } });
  assert.equal(res.statusCode, 303);
  const location = String(res.headers.location);
  assert.ok(location.startsWith("/sso#"), location);
  return Object.fromEntries(new URLSearchParams(location.slice("/sso#".length))) as Returned;
}

/** A trip as far as the page at `/sso`: the browser's token, and what the page holds. `start` is the start's body, a sign-in's by default. */
export async function tripTo(app: FastifyInstance, provider: OidcProvider, opts: RequestFrom & { cancel?: boolean; start?: unknown } = {}): Promise<{ token: string; url: string; returned: Returned }> {
  const started = await startTrip(app, opts, opts.start);
  assert.equal(started.statusCode, 200, started.body);
  const token = started.cookies.find((c) => c.name === "hoard-sso")?.value;
  assert.ok(token, "the start sets the trip's cookie");
  const { url } = started.json<{ url: string }>();
  return { token, url, returned: await followReturn(app, provider.authorize(url, { cancel: opts.cancel === true })) };
}

export function finishTrip(app: FastifyInstance, trip: { token: string | null; returned: unknown }, from: RequestFrom = {}): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url: "/api/sso/finish", remoteAddress: from.ip ?? freshIp(), headers: headers({ session: from.session, trip: trip.token }), payload: JSON.stringify(trip.returned) });
}

/** The page's answer to a trip's question. The page holds the `state` its own trip came back with. */
export function answerTrip(app: FastifyInstance, trip: { token: string | null; returned: { state: string } }, answer: Record<string, unknown>, from: RequestFrom = {}): Promise<LightMyRequestResponse> {
  const payload = JSON.stringify({ state: trip.returned.state, ...answer });
  return app.inject({ method: "POST", url: "/api/sso/answer", remoteAddress: from.ip ?? freshIp(), headers: headers({ session: from.session, trip: trip.token }), payload });
}
