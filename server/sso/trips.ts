import { createHmac } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import { isToken, sha256 } from "#core/server/tokens.ts";
import type { SensitiveChange } from "#shared/accounts.ts";
import type { SessionContext } from "../auth/sessions.ts";
import type { Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";
import type { Identity } from "./identities.ts";
import type { TripSecrets } from "./oidc.ts";

/**
 * A trip to the sign-in provider and back (docs/design/sso.md, section 3).
 * The browser that begins one holds its token in a cookie, and the database
 * only the token's hash. `state`, the nonce and the PKCE verifier are all
 * made from the token when they are needed, so no table or backup holds any
 * of them, and only that browser can end the trip or answer the question it
 * ends on. The page holds `state` alone, which the provider sent back to it,
 * to say which question it answers.
 */

/** How long a trip lasts, by the database's clock and the cookie's own. */
export const TRIP_SECONDS = 600;
/**
 * How long the cleanup leaves a trip that signed somebody in. A sign-out
 * sent as the 10 minutes end may read the session's name a moment later,
 * and the minute on top is ample for that session's own cookie to arrive,
 * by which any later sign-out ends it.
 */
const MADE_SECONDS = TRIP_SECONDS + 60;

/** Who began a trip that is for an account: the session that alone may end it, and the account's auth epoch then, so a password change voids it. */
export type Began = { session: SessionContext; epoch: number };

export type LinkTrip = Began & { kind: "link" };
export type ConfirmTrip = Began & { kind: "confirm"; change: SensitiveChange };
/** What a trip is for. Only signing in needs no account to begin with. */
export type Trip = { kind: "sign_in" } | LinkTrip | ConfirmTrip;

/** Whom the provider sent back, while the page asks its question. */
export type Named = Identity & {
  /** What the provider calls them, for them to read. */
  label: string;
  /** The address of a new account: the provider's, when it calls it verified. Null for a link, which needs none. */
  email: string | null;
};

/** `__Host-` in production, as the session's cookie has, so no sibling subdomain can plant a trip of its own. */
export function tripCookieName(config: Pick<Config, "production">): string {
  return config.production ? "__Host-hoard-sso" : "hoard-sso";
}

const attributes = (config: Pick<Config, "production">) => ({ path: "/", httpOnly: true, secure: config.production, sameSite: "strict" }) as const;

export function setTripCookie(reply: FastifyReply, config: Pick<Config, "production">, token: string): void {
  reply.setCookie(tripCookieName(config), token, { ...attributes(config), maxAge: TRIP_SECONDS });
}

/** Has the browser drop its trip's cookie, for a device that signed out or deleted its account. */
export function clearTripCookie(reply: FastifyReply, config: Pick<Config, "production">): void {
  reply.clearCookie(tripCookieName(config), attributes(config));
}

/** The token of the trip this browser is on, or null. */
export function tripToken(req: Pick<FastifyRequest, "cookies">, config: Pick<Config, "production">): string | null {
  const token = req.cookies[tripCookieName(config)];
  return isToken(token) ? token : null;
}

/** What goes to the provider for the trip with this token, each under a word of its own, so none gives another away. */
export function tripSecrets(token: string): TripSecrets {
  const made = (word: string) => createHmac("sha256", Buffer.from(token, "base64url")).update(`hoard sso ${word}`).digest("base64url");
  return { state: made("state"), nonce: made("nonce"), verifier: made("verifier") };
}

export async function beginTrip(q: Queryable, token: string, trip: Trip): Promise<void> {
  const began = trip.kind === "sign_in" ? null : trip;
  await q.query("insert into sso_flows (token_hash, kind, change, session_id, user_id, auth_epoch) values ($1, $2, $3, $4, $5, $6)", [
    sha256(token),
    trip.kind,
    trip.kind === "confirm" ? trip.change : null,
    began?.session.sessionId ?? null,
    began?.session.accountId ?? null,
    began?.epoch ?? null,
  ]);
}

type TripRow = { kind: Trip["kind"]; change: SensitiveChange | null; session_id: string | null; user_id: string | null; auth_epoch: number | null };
const TRIP_COLUMNS = "kind, change, session_id, user_id, auth_epoch";

function tripOf(row: TripRow): Trip {
  if (row.kind === "sign_in") return { kind: "sign_in" };
  // The table's checks hold them to it.
  if (row.session_id === null || row.user_id === null || row.auth_epoch === null) throw new Error("a trip for an account names none");
  const began: Began = { session: { sessionId: row.session_id, accountId: row.user_id }, epoch: row.auth_epoch };
  if (row.kind === "link") return { ...began, kind: "link" };
  if (row.change === null) throw new Error("a trip to confirm a change names none");
  return { ...began, kind: "confirm", change: row.change };
}

/** A trip its finish took, and when it began. `live` is false for one past its 10 minutes. */
export type Taken = { trip: Trip; begunAt: Date; live: boolean };

/**
 * Marks the trip as it reads it, so a second finish, or one at the same
 * moment, finds none to take. The mark stays, so a late finish never ends a
 * question that waits. The row stays too, for a sign-out to drop while the
 * provider answers: whatever the finish then makes, it makes with
 * `askAbout()`, `keepMade()` or `spendTrip()` in one transaction, and they
 * find no row.
 */
export async function takeTrip(q: Queryable, token: string): Promise<Taken | null> {
  const { rows } = await q.query<TripRow & { created_at: Date; live: boolean }>(
    `update sso_flows set taken = true where token_hash = $1 and not taken returning ${TRIP_COLUMNS}, created_at, created_at > now() - make_interval(secs => $2) as live`,
    [sha256(token), TRIP_SECONDS],
  );
  const row = rows[0];
  return row ? { trip: tripOf(row), begunAt: row.created_at, live: row.live } : null;
}

/**
 * Has a trip that was taken wait for its person's answer, for the rest of
 * its 10 minutes. Nothing is bound to anybody yet: on a shared browser the
 * provider answers for whoever is signed in there (docs/design/sso.md,
 * D-261223-508). False when a sign-out ended the trip meanwhile.
 */
export async function askAbout(q: Queryable, token: string, who: Named): Promise<boolean> {
  const { rowCount } = await q.query("update sso_flows set issuer = $2, subject = $3, label = $4, email = $5 where token_hash = $1", [sha256(token), who.issuer, who.subject, who.label, who.email]);
  return rowCount === 1;
}

/** The question that waits on this browser's answer, or null. The trip's own kind, never the answer, says what may be bound. */
export async function readQuestion(q: Queryable, token: string): Promise<{ trip: Trip; who: Named } | null> {
  const { rows } = await q.query<TripRow & { issuer: string; subject: string; label: string; email: string | null }>(
    `select ${TRIP_COLUMNS}, issuer, subject, label, email from sso_flows
     where token_hash = $1 and subject is not null and created_at > now() - make_interval(secs => $2)`,
    [sha256(token), TRIP_SECONDS],
  );
  const row = rows[0];
  return row ? { trip: tripOf(row), who: { issuer: row.issuer, subject: row.subject, label: row.label, email: row.email } } : null;
}

/**
 * Uses the trip up, or the question it ended on, with the session it
 * signed in, in the transaction that starts the session. The row keeps the
 * session for a sign-out (`closeTrip()`) until the cleanup deletes it.
 * False when another answer used it, or a sign-out ended it.
 */
export async function keepMade(tx: Queryable, token: string, sessionId: string): Promise<boolean> {
  const { rowCount } = await tx.query("update sso_flows set made_session = $2, issuer = null, subject = null, label = null, email = null where token_hash = $1 and made_session is null", [sha256(token), sessionId]);
  return rowCount === 1;
}

/** Uses a trip up that signs nobody in, in the transaction that acts on what the provider answered. False when a sign-out ended it. */
export async function spendTrip(tx: Queryable, token: string): Promise<boolean> {
  const { rowCount } = await tx.query("delete from sso_flows where token_hash = $1", [sha256(token)]);
  return rowCount === 1;
}

/** Uses a question up, in the transaction that acts on its answer. False when another answer did. */
export async function useQuestion(tx: Queryable, token: string): Promise<boolean> {
  const { rowCount } = await tx.query("delete from sso_flows where token_hash = $1 and subject is not null", [sha256(token)]);
  return rowCount === 1;
}

/**
 * Ends the trip a browser that leaves is on, or the question it waits with,
 * and gives the session it already made, for the caller to end too. A
 * finish or an answer under way either commits first, which the delete
 * waits for and the read then sees, or finds no row and makes nothing. The
 * browser may not have that session's cookie yet, and would get it after
 * the sign-out. A trip to sign in belongs to no session, so none ends with
 * one. No transaction of the caller's may be open around it with an
 * account's lock, since a finish takes the account's first and the trip's
 * after.
 */
export async function closeTrip(pool: Queryable, token: string): Promise<{ id: string; accountId: string } | null> {
  await pool.query("delete from sso_flows where token_hash = $1 and made_session is null", [sha256(token)]);
  const { rows } = await pool.query<{ id: string; user_id: string }>("select s.id, s.user_id from sso_flows f join auth_sessions s on s.id = f.made_session where f.token_hash = $1", [sha256(token)]);
  const made = rows[0];
  return made ? { id: made.id, accountId: made.user_id } : null;
}

/** Deletes every trip past its 10 minutes that nobody finished, with the questions nobody answered, and those that signed somebody in a minute later. */
export async function pruneTrips(q: Queryable): Promise<number> {
  const { rowCount } = await q.query("delete from sso_flows where created_at < now() - make_interval(secs => case when made_session is null then $1::int else $2::int end)", [TRIP_SECONDS, MADE_SECONDS]);
  return rowCount ?? 0;
}
