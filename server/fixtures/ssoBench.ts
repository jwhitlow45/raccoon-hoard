import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { randomToken, sha256 } from "#core/server/tokens.ts";
import { buildApp } from "../app.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";
import { accountWithPassword, emailConfig, freshIp, mailSettled, ownerPool, prepareTestDatabase, scratchDatabase, TestHasher, testPool } from "../itesting.ts";
import type { OutgoingMail } from "../mail/transport.ts";
import { LogCapture } from "../testing.ts";
import { FakeTransport } from "./mailFakes.ts";
import { startOidcProvider, type OidcProvider } from "./oidcProvider.ts";
import { linkIdentity, pageOf, ssoConfig } from "./ssoTrips.ts";

/**
 * Servers of one database with a provider that signs real tokens, and
 * people with accounts and devices there, for the tests of what an account
 * does with single sign-on: linking, confirming and passwords off
 * (docs/design/sso.md, sections 3.2 to 3.4).
 */

export const PASSWORD = "otter-lantern-maple-harbor-kettle";

export type Member = { id: string; email: string };
export type ServerKind = { email?: boolean; passwordLogin?: boolean; autoCreate?: boolean };

export async function startSsoBench() {
  const db = await scratchDatabase();
  const pool = testPool({ connectionString: db.url });
  const owner = ownerPool(db.url);
  await prepareTestDatabase(db.url);
  const running = await startOidcProvider();
  const provider: OidcProvider = running.provider;
  const hasher = new TestHasher();
  const log = new LogCapture();
  const servers = new Map<string, { app: FastifyInstance; transport: FakeTransport }>();
  /** Everything of a trip that no log line may hold. */
  const canaries: string[] = [PASSWORD, provider.clientSecret ?? ""];

  function configOf({ email = false, passwordLogin = true, autoCreate = false }: ServerKind = {}): Config {
    const sso = ssoConfig(db.url, provider, { OIDC_AUTO_CREATE: String(autoCreate), OIDC_PASSWORD_LOGIN: String(passwordLogin) });
    return email ? { ...emailConfig(db.url), sso: sso.sso, passwordLogin } : sso;
  }

  /** A server of that kind, made once. Without a word: no email, passwords on, and accounts by invite alone. */
  async function server({ email = false, passwordLogin = true, autoCreate = false }: ServerKind = {}): Promise<{ app: FastifyInstance; transport: FakeTransport }> {
    const key = JSON.stringify([email, passwordLogin, autoCreate]);
    const found = servers.get(key);
    if (found) return found;
    const transport = new FakeTransport();
    transport.auto = true;
    const made = { app: await buildApp({ config: configOf({ email, passwordLogin, autoCreate }), pool, log, dist: null, hasher, transport }), transport };
    servers.set(key, made);
    return made;
  }

  /** Has the provider sign in a person nobody here has met, and gives their `sub`. */
  function someoneNew(change: Partial<OidcProvider["person"]> = {}): OidcProvider["person"] {
    const name = `canary-${randomUUID().slice(0, 8)}`;
    canaries.push(name);
    provider.person = { sub: `sub-${name}`, name: `Name ${name}`, preferred_username: `user-${name}`, email: `${name}@example.com`, email_verified: true, ...change };
    provider.lies = {};
    return provider.person;
  }

  /** An account with a password, or without one, and linked to whoever the provider signs in now where `linked` says so. */
  async function member(opts: { password?: boolean; linked?: boolean } = {}): Promise<Member> {
    const email = `canary-${randomUUID().slice(0, 8)}@example.com`;
    canaries.push(email);
    const id = await accountWithPassword(owner, hasher, { email, password: PASSWORD });
    if (opts.password === false) await owner.query("update users set password_hash = null where id = $1", [id]);
    if (opts.linked === true) await linkIdentity(owner, provider, id);
    return { id, email };
  }

  /** A device of the account's, signed in straight in SQL: its cookie. */
  async function device({ id }: Member): Promise<string> {
    const session = randomToken();
    canaries.push(session);
    await owner.query("insert into auth_sessions (id, user_id, token_hash, device_label, expires_at) values ($1, $2, $3, 'Test', now() + interval '100 days')", [randomUUID(), id, sha256(session)]);
    return session;
  }

  async function count(from: string, values: unknown[] = []): Promise<number> {
    return (await owner.query<{ n: number }>(`select count(*)::int as n from ${from}`, values)).rows[0]!.n;
  }

  /** Sends `work` while the owner's transaction holds what `hold` took, does `meanwhile` once it waits, and commits. */
  async function whileHeld<T>(hold: (tx: Queryable) => Promise<unknown>, work: () => Promise<T>, meanwhile: (tx: Queryable) => Promise<unknown> = async () => undefined): Promise<T> {
    let pending: Promise<T> | undefined;
    await withTx(owner, async (tx) => {
      await hold(tx);
      pending = work();
      while ((await count("pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")) === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      await meanwhile(tx);
    });
    return pending!;
  }

  return {
    pool,
    owner,
    provider,
    hasher,
    log,
    canaries,
    configOf,
    server,
    someoneNew,
    member,
    device,
    count,
    whileHeld,
    lives: async (session: string): Promise<boolean> => (await count("auth_sessions where token_hash = $1", [sha256(session)])) === 1,
    linksOf: async ({ id }: Member): Promise<string[]> => (await owner.query<{ subject: string }>("select subject from sso_identities where user_id = $1", [id])).rows.map((r) => r.subject),
    /** The lines written since `from`, but for the requests' own. */
    linesSince: (from: number): Record<string, unknown>[] => log.entries().slice(from).filter((l) => l.req === undefined && l.res === undefined),
    /** The emails a server with email has sent to an address, oldest first, once every queued one went. */
    async mailTo(on: { app: FastifyInstance; transport: FakeTransport }, address: string): Promise<OutgoingMail[]> {
      await mailSettled(on.app);
      return on.transport.sent.filter((mail) => mail.to === address);
    },
    async close(): Promise<void> {
      for (const { app } of servers.values()) await app.close();
      await running.close();
      await pool.end();
      await owner.end();
      await db.drop();
    },
  };
}

export type SsoBench = Awaited<ReturnType<typeof startSsoBench>>;

/** A request as the app's own page sends it, which names the session it was read under. */
export async function call(app: FastifyInstance, method: "GET" | "POST" | "DELETE", url: string, opts: { session?: string | undefined; cookies?: Record<string, string>; body?: unknown; ip?: string } = {}): Promise<LightMyRequestResponse> {
  const cookies = Object.entries({ ...(opts.session ? { hoard: opts.session } : {}), ...opts.cookies }).map(([name, value]) => `${name}=${value}`);
  return app.inject({
    method,
    url,
    remoteAddress: opts.ip ?? freshIp(),
    headers: { "sec-fetch-site": "same-origin", ...(opts.body === undefined ? {} : { "content-type": "application/json" }), ...(cookies.length > 0 ? { cookie: cookies.join("; ") } : {}), ...(await pageOf(app, opts.session ?? opts.cookies?.hoard)) },
    ...(opts.body === undefined ? {} : { payload: JSON.stringify(opts.body) }),
  });
}

/** `200` or `204`, or the status with the error's code. */
export const code = (res: LightMyRequestResponse): string => (res.statusCode < 300 ? String(res.statusCode) : `${res.statusCode} ${res.json<{ error: string }>().error}`);
/** The cookie an answer sets by this name, or undefined. */
export const cookieSet = (res: LightMyRequestResponse, name = "hoard"): string | undefined => res.cookies.find((c) => c.name === name)?.value;

/** No line of the log holds any of `secrets`, each of which must be one worth looking for. */
export function assertUnlogged(log: LogCapture, secrets: readonly string[]): void {
  for (const secret of secrets.filter((text) => text !== "")) {
    assert.ok(secret.length >= 8, `too short to look for: ${secret}`);
    assert.ok(!log.text.includes(secret), `the log holds ${secret}`);
  }
}
