import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { FastifyReply } from "fastify";
import type pg from "pg";
import { isToken, randomToken, sha256 } from "#core/server/tokens.ts";
import type { Config } from "../config.ts";
import { deviceLabel } from "./device.ts";
import { afterCommit, inTx, type Queryable } from "./tx.ts";

/**
 * Account sessions (docs/design/m1-accounts.md, sections 4.3 and 4.4). A
 * session is an opaque token in a cookie. The database keeps only its hash,
 * so a leaked table cannot be replayed as cookies.
 *
 * The expiry slides: 180 days after last use. Writing that on every request
 * would turn every read into a write, so the row's expiry is refreshed at
 * most once a day, and `last_seen_at` (shown in the **Signed-in devices**
 * list) at most every 10 minutes. The row decides: the cookie is set only
 * when a token is minted, and for longer than any session lasts
 * (D-261129-41), so no other answer carries a cookie, and none that
 * arrives late can put back a token a rotation replaced.
 *
 * Copied from raccoon-vtt's server/auth/sessions.ts at commit d2768be0258d.
 * A session here belongs to an account and stores a device label, never the
 * user agent. Ask tokens, display sessions, promotion and RaccoonVTT's
 * `create()` and `ensure()` are gone: `startSession()` makes every session,
 * `endSessions()` ends every one, and `rotate()` is kept for the password
 * change. RaccoonVTT's cookie slides with the row, which Hoard's does not.
 */
export const SESSION_DAYS = 180;
export const SESSION_MAX_AGE_S = SESSION_DAYS * 24 * 60 * 60;

/** The cookie's Max-Age: 400 days, the most browsers keep, so the session's row ends it first. */
export const COOKIE_MAX_AGE_S = 400 * 24 * 60 * 60;

/**
 * How long a rotated session's previous token can still sign it out, and
 * do nothing else (D-261129-40): long enough for a sign-out sent from
 * another tab with the cookie it read before the rotation's answer.
 */
export const PREVIOUS_TOKEN_SIGN_OUT_S = 120;

/** The most sessions an account keeps. A new one past it ends the least recently used. */
export const SESSION_CAP = 50;

export type CookieSettings = { name: string; secure: boolean };

/**
 * Production uses the `__Host-` prefix, which browsers accept only with
 * Secure, Path=/ and no Domain, so no subdomain or plain-http page can plant
 * or overwrite the cookie. Development over http://localhost cannot set a
 * Secure cookie, so it uses a plain name instead. Cookies ignore ports, so
 * the name differs from RaccoonVTT's `rvtt` for both apps on one laptop.
 */
export function cookieSettings(config: Pick<Config, "production">): CookieSettings {
  return config.production ? { name: "__Host-hoard", secure: true } : { name: "hoard", secure: false };
}

/** Refuses to boot a production server with the development cookie, which a browser would send over plain HTTP. */
export function assertCookieSettings(config: Pick<Config, "production" | "publicOrigin">, cookie: CookieSettings): void {
  if (!config.production) return;
  if (cookie.name !== "__Host-hoard" || !cookie.secure) {
    throw new Error("Refusing to start in production with the development session cookie.");
  }
  // A Secure cookie is never sent over plain http, so every sign-in would
  // silently fail. config.ts refuses this first, and this keeps the cookie's
  // own rule beside it.
  if (!config.publicOrigin.startsWith("https://")) {
    throw new Error("Refusing to start in production with a PUBLIC_ORIGIN that is not https.");
  }
}

export type SessionRow = {
  id: string;
  accountId: string;
  token: string;
  /** The row's expiry is more than a day old, so slide it. */
  slide: boolean;
  /** `last_seen_at` is more than 10 minutes old. */
  touch: boolean;
};

/** The request's live session, once its expiry has slid. */
export type SessionContext = { sessionId: string; accountId: string };

/** What a session needs from a request: its cookie, its user agent for the device label, and a logger. */
export type SessionRequest = {
  cookies: Record<string, string | undefined>;
  headers: IncomingHttpHeaders;
  log: SessionLog;
};

/** Where `sessions ended` lines go: a request's logger, or the admin command's stderr. */
export type SessionLog = { info(fields: Record<string, unknown>, msg: string): void };

/** Why sessions ended, as the `sessions ended` line gives it (section 4.4). */
export type EndReason = "sign_out" | "revoked" | "sign_out_others" | "password_change" | "reset" | "email_change" | "deleted" | "admin" | "replaced" | "over_cap" | "unlinked" | "recovered";

/** Which of an account's sessions end: one by ID, all of them, or all but one. */
export type EndTarget = { one: string } | { all: true } | { allBut: string };

/** A session ID as Postgres writes a UUID. Anything else names no session. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How long a cookie value that named no session is answered from memory. */
const UNKNOWN_TTL_MS = 60_000;
const UNKNOWN_MAX = 10_000;

/**
 * The only way a session ends. It locks the account's row first (section
 * 4.9, rule 2), so it waits for any sign-in, password change or deletion of
 * that account in flight, then deletes the target's rows of that account
 * only. A session of another account, or an ID that is not a UUID, matches
 * nothing, exactly as a missing one does. Returns the IDs it deleted, and
 * once the transaction commits writes one `sessions ended` line with the
 * account's ID, the count and the reason, and never a token, when it
 * deleted any.
 */
export async function endSessions(tx: Queryable, accountId: string, target: EndTarget, reason: EndReason, log: SessionLog): Promise<string[]> {
  if (!inTx(tx)) throw new Error("endSessions needs a transaction from withTx");
  await tx.query("select 1 from users where id = $1 for update", [accountId]);
  let ids: string[];
  if ("one" in target) {
    ids = SESSION_ID.test(target.one) ? await deleted(tx, "delete from auth_sessions where user_id = $1 and id = $2 returning id", [accountId, target.one]) : [];
  } else if ("allBut" in target) {
    ids = await deleted(tx, "delete from auth_sessions where user_id = $1 and id <> $2 returning id", [accountId, target.allBut]);
  } else {
    ids = await deleted(tx, "delete from auth_sessions where user_id = $1 returning id", [accountId]);
  }
  // A call that ended nothing, such as a sign-out that lost a race or
  // "Sign out all other devices" with no other devices, writes no line, so
  // the line always means a session ended.
  if (ids.length > 0) {
    afterCommit(tx, () => {
      log.info({ accountId, count: ids.length, reason }, "sessions ended");
      for (const listener of endedListeners) listener(ids);
    });
  }
  return ids;
}

type SessionsEndedListener = (sessionIds: readonly string[]) => void;
const endedListeners = new Set<SessionsEndedListener>();

/**
 * Hears each end of sessions once it commits, and each rotated session
 * once its reply is sent (afterRotation()), with their IDs, until the
 * function it returns is called. The live socket closes their sockets
 * there, right after the commit, with no hold (docs/design/m5-coediting.md,
 * section 5.9, D-261222-14). The admin command's `sign-out` runs in a
 * process of its own, where nothing listens.
 */
export function onSessionsEnded(listener: SessionsEndedListener): () => void {
  endedListeners.add(listener);
  return () => endedListeners.delete(listener);
}

/**
 * After a rotation commits, has the sockets of the rotated session close
 * once the reply that carries the new cookie is sent, or its connection is
 * lost (docs/design/m5-coediting.md, section 5.9, D-261223-110): a socket
 * opened with the old token, a stolen copy's too, then ends, and the
 * device's own tabs, closed only once the new cookie has reached them, ask
 * again with it. The session itself goes on, so no `sessions ended` line.
 *
 * A reply whose connection was lost while the change ran, during its hash
 * or its breach check, closed before this is called, and its `close` never
 * comes again, so its sockets close at once (M5A1-ASTRA-09). Called only
 * after the commit, so a change that rolls back tells nobody.
 */
export function afterRotation(reply: FastifyReply, sessionId: string): void {
  const tell = () => {
    for (const listener of endedListeners) listener([sessionId]);
  };
  if (reply.raw.closed) tell();
  else reply.raw.once("close", tell);
}

async function deleted(tx: Queryable, sql: string, values: unknown[]): Promise<string[]> {
  const { rows } = await tx.query<{ id: string }>(sql, values);
  return rows.map((row) => row.id);
}

export class SessionStore {
  readonly cookie: CookieSettings;
  #pool: Pick<pg.Pool, "query">;
  #now: () => number;
  // One lookup per request, shared by the rate limiter's key and every
  // `session()` call the route makes.
  #memo = new WeakMap<object, Promise<SessionRow | null>>();
  /**
   * Hashes of cookie values that named no live session a moment ago, keyed
   * by the sha256 #find computes anyway. The rate limiter looks up every
   * token-shaped cookie before it can count the request, so a client
   * sending an invented one would otherwise cost a query on every request,
   * even once its address is over the limit. Remembering the miss is safe
   * because a token becomes valid only when `startSession()` mints it, and
   * nobody can send a token before the answer that sets it.
   */
  #unknown = new Map<string, number>();
  /** Each looked-up row's one refresh, and whether its session was still there. */
  #refreshes = new WeakMap<SessionRow, Promise<boolean>>();

  constructor(pool: Pick<pg.Pool, "query">, cookie: CookieSettings, now: () => number = Date.now) {
    this.#pool = pool;
    this.cookie = cookie;
    this.#now = now;
  }

  /** The session the request's cookie names, without side effects. */
  lookup(req: Pick<SessionRequest, "cookies">, q: Queryable = this.#pool): Promise<SessionRow | null> {
    let found = this.#memo.get(req);
    if (!found) {
      found = this.#find(req.cookies[this.cookie.name], q);
      this.#memo.set(req, found);
    }
    return found;
  }

  /** The lookup, plus the sliding expiry. Every route that acts for a session calls this. */
  async session(req: Pick<SessionRequest, "cookies">, q: Queryable = this.#pool): Promise<SessionContext | null> {
    const row = await this.lookup(req, q);
    if (!row) return null;
    let refresh = this.#refreshes.get(row);
    if (!refresh && (row.slide || row.touch)) {
      // Kept per row, so concurrent calls in one request write once and all
      // wait for its answer.
      refresh = this.#refresh(req, row, q);
      this.#refreshes.set(row, refresh);
    }
    if (refresh && !(await refresh)) return null;
    return { sessionId: row.id, accountId: row.accountId };
  }

  /**
   * Slides the expiry or moves the last use. The lookup ran before the
   * route, so meanwhile another request may have rotated this session's
   * token or ended it. The write therefore names the token it was looked up
   * by and a live expiry: a session that changed is left alone and acts
   * for nobody.
   */
  async #refresh(req: Pick<SessionRequest, "cookies">, row: SessionRow, q: Queryable): Promise<boolean> {
    const { rows } = await q.query(
      `update auth_sessions set last_seen_at = now(),
         expires_at = case when $2 then now() + make_interval(days => $3) else expires_at end
       where id = $1 and token_hash = $4 and expires_at > now()
       returning id`,
      [row.id, row.slide, SESSION_DAYS, sha256(row.token)],
    );
    if (rows.length === 0) {
      this.#memo.set(req, Promise.resolve(null));
      return false;
    }
    return true;
  }

  /**
   * The session a sign-out ends: the one the cookie names, or one rotated
   * in the last 2 minutes whose previous token the cookie holds
   * (D-261129-40). A tab that read the cookie before another tab's
   * password change answered sends the token the change replaced, and its
   * sign-out must still end the session. No other route takes the
   * previous token, and this read skips the memory of unknown tokens, which
   * holds any cookie the request limiter found no session for.
   */
  async signOutTarget(req: Pick<SessionRequest, "cookies">): Promise<{ id: string; accountId: string } | null> {
    const row = await this.lookup(req);
    if (row) return { id: row.id, accountId: row.accountId };
    const token = req.cookies[this.cookie.name];
    if (!isToken(token)) return null;
    const { rows } = await this.#pool.query<{ id: string; user_id: string }>(
      `select id, user_id from auth_sessions
       where previous_token_hash = $1 and rotated_at > now() - make_interval(secs => $2) and expires_at > now()`,
      [sha256(token), PREVIOUS_TOKEN_SIGN_OUT_S],
    );
    const found = rows[0];
    return found ? { id: found.id, accountId: found.user_id } : null;
  }

  /**
   * Makes a session for `accountId`, the one way any flow signs a device in
   * (section 4.3), and remembers it for the rest of the request. The caller
   * sets the cookie once its transaction commits.
   *
   * It locks the account that owns the session the request's cookie names,
   * and `accountId`'s, in ascending ID order (section 4.9, rule 5), so two
   * devices swapping accounts at once cannot deadlock. With `epoch`, a
   * password change, reset or email change that committed since the
   * caller's check makes it return null and change nothing, as does an
   * account deleted meanwhile. Then it ends the cookie's old session, so a
   * session planted before sign-in is useless and a device holds one,
   * inserts the new one and ends the account's least recently used
   * sessions beyond 50.
   */
  async startSession(tx: Queryable, req: SessionRequest, accountId: string, epoch?: number): Promise<SessionRow | null> {
    if (!inTx(tx)) throw new Error("startSession needs a transaction from withTx");
    const cookie = req.cookies[this.cookie.name];
    const planted = isToken(cookie)
      ? (await tx.query<{ id: string; user_id: string }>("select id, user_id from auth_sessions where token_hash = $1", [sha256(cookie)])).rows[0]
      : undefined;

    // Postgres orders UUIDs by their bytes, which is the order of their lowercase text.
    const owners = [...new Set([accountId, planted?.user_id].filter((id): id is string => id !== undefined))].sort();
    let current: number | null = null;
    for (const owner of owners) {
      const { rows } = await tx.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1 for update", [owner]);
      if (owner === accountId) current = rows[0]?.auth_epoch ?? null;
    }
    if (current === null || (epoch !== undefined && current !== epoch)) return null;

    if (planted) await endSessions(tx, planted.user_id, { one: planted.id }, "replaced", req.log);
    const token = randomToken();
    const id = randomUUID();
    await tx.query(
      `insert into auth_sessions (id, user_id, token_hash, device_label, expires_at)
       values ($1, $2, $3, $4, now() + make_interval(days => $5))`,
      [id, accountId, sha256(token), deviceLabel(userAgent(req.headers)), SESSION_DAYS],
    );
    // The new session is kept whatever the clocks say: `now()` is when this
    // transaction began, so a session touched since could look more recent.
    const { rows: over } = await tx.query<{ id: string }>(
      `select id from auth_sessions where user_id = $1 and id <> $2
       order by last_seen_at desc, created_at desc, id offset $3`,
      [accountId, id, SESSION_CAP - 1],
    );
    for (const old of over) await endSessions(tx, accountId, { one: old.id }, "over_cap", req.log);

    const row: SessionRow = { id, accountId, token, slide: false, touch: false };
    this.#remember(tx, req, row);
    return row;
  }

  /**
   * Gives a session a new token, as RaccoonVTT's `rotate()` does, for the
   * device that just changed its password (section 4.6), so a copy of its
   * old cookie stops working with every other session. The caller holds
   * the account's row lock and has checked the session is still there, so
   * nothing can end it in between. The caller sets the new cookie once its
   * transaction commits. The old token's hash is kept with the time it was
   * replaced, for `signOutTarget()` alone.
   */
  async rotate(tx: Queryable, req: Pick<SessionRequest, "cookies">, session: SessionContext): Promise<SessionRow> {
    if (!inTx(tx)) throw new Error("rotate needs a transaction from withTx");
    const token = randomToken();
    const { rowCount } = await tx.query(
      `update auth_sessions set previous_token_hash = token_hash, rotated_at = now(),
         token_hash = $3, last_seen_at = now(), expires_at = now() + make_interval(days => $4)
       where id = $1 and user_id = $2`,
      [session.sessionId, session.accountId, sha256(token), SESSION_DAYS],
    );
    if (rowCount !== 1) throw new Error("the session vanished while its account was locked");
    const row: SessionRow = { id: session.sessionId, accountId: session.accountId, token, slide: false, touch: false };
    this.#remember(tx, req, row);
    return row;
  }

  /**
   * Has the rest of the request act as this session, once its transaction
   * has committed and said so. A caller may still roll back, and a session
   * that may never have been is worth less than signing in again.
   */
  #remember(tx: Queryable, req: Pick<SessionRequest, "cookies">, row: SessionRow): void {
    afterCommit(tx, (known) => {
      if (known) this.#memo.set(req, Promise.resolve(row));
    });
  }

  /** For a token just minted, and only then: a sign-in, either sign-up, or a rotation. */
  setCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(this.cookie.name, token, {
      path: "/",
      httpOnly: true,
      secure: this.cookie.secure,
      sameSite: "strict",
      maxAge: COOKIE_MAX_AGE_S,
    });
  }

  clearCookie(reply: FastifyReply): void {
    reply.clearCookie(this.cookie.name, { path: "/", httpOnly: true, secure: this.cookie.secure, sameSite: "strict" });
  }

  /** Deletes expired sessions. */
  async cleanup(): Promise<number> {
    const result = await this.#pool.query("delete from auth_sessions where expires_at < now()");
    return result.rowCount ?? 0;
  }

  async #find(token: string | undefined, q: Queryable): Promise<SessionRow | null> {
    if (!isToken(token)) return null;
    const hash = sha256(token);
    const key = hash.toString("hex");
    const now = this.#now();
    const until = this.#unknown.get(key);
    if (until !== undefined) {
      if (until > now) return null;
      this.#unknown.delete(key);
    }
    const { rows } = await q.query<{ id: string; user_id: string; slide: boolean; touch: boolean }>(
      `select id, user_id,
         expires_at < now() + make_interval(days => $2) - interval '1 day' as slide,
         last_seen_at < now() - interval '10 minutes' as touch
       from auth_sessions where token_hash = $1 and expires_at > now()`,
      [hash, SESSION_DAYS],
    );
    const row = rows[0];
    if (!row) {
      this.#rememberUnknown(key, now);
      return null;
    }
    return { id: row.id, accountId: row.user_id, token, slide: row.slide, touch: row.touch };
  }

  #rememberUnknown(key: string, now: number): void {
    // Oldest first, because a Map keeps insertion order.
    for (const [old, until] of this.#unknown) {
      if (this.#unknown.size < UNKNOWN_MAX && until > now) break;
      this.#unknown.delete(old);
    }
    this.#unknown.set(key, now + UNKNOWN_TTL_MS);
  }
}

function userAgent(headers: IncomingHttpHeaders): string | undefined {
  const ua = headers["user-agent"];
  return typeof ua === "string" && ua !== "" ? ua : undefined;
}
