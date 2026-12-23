import type { FastifyReply, FastifyRequest } from "fastify";
import { isToken, randomToken, sha256 } from "#core/server/tokens.ts";
import type { SensitiveChange } from "#shared/accounts.ts";
import type { SessionContext } from "../auth/sessions.ts";
import type { Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";

/**
 * Proofs of a fresh sign-in at the provider, which stand in for the current
 * password (docs/design/sso.md, section 3.3). One is for one change, in one
 * session, and its token is in a cookie of the browser that got it, so a
 * copied session cookie alone never makes the change. The database holds
 * the token's hash.
 */

/** How long a proof counts, by the database's clock and the cookie's own. */
export const PROOF_SECONDS = 300;

/** `__Host-` in production, as the session's cookie has. */
export function proofCookieName(config: Pick<Config, "production">): string {
  return config.production ? "__Host-hoard-sso-proof" : "hoard-sso-proof";
}

export function setProofCookie(reply: FastifyReply, config: Pick<Config, "production">, token: string): void {
  reply.setCookie(proofCookieName(config), token, { path: "/", httpOnly: true, secure: config.production, sameSite: "strict", maxAge: PROOF_SECONDS });
}

/** A proof as the change that found it spends it. */
export type Proof = { tokenHash: Buffer; change: SensitiveChange };

/** Saves a proof in place of the session's last one, and gives its token. The caller holds the account's row lock, with its epoch and the link read under it. */
export async function saveProof(tx: Queryable, change: SensitiveChange, { sessionId, accountId }: SessionContext, epoch: number): Promise<string> {
  const token = randomToken();
  await tx.query("delete from sso_proofs where session_id = $1", [sessionId]);
  await tx.query("insert into sso_proofs (token_hash, change, session_id, user_id, auth_epoch) values ($1, $2, $3, $4, $5)", [sha256(token), change, sessionId, accountId, epoch]);
  return token;
}

/** The proof this browser holds for its session, still counting, or null. A password, address or reset since then has moved the account's epoch and ended it. */
export async function heldProof(q: Queryable, req: Pick<FastifyRequest, "cookies">, config: Pick<Config, "production">, session: SessionContext): Promise<(Proof & { epoch: number }) | null> {
  const token = req.cookies[proofCookieName(config)];
  if (!isToken(token)) return null;
  const tokenHash = sha256(token);
  const { rows } = await q.query<{ change: SensitiveChange; auth_epoch: number }>(
    `select p.change, p.auth_epoch from sso_proofs p join users u on u.id = p.user_id and u.auth_epoch = p.auth_epoch
     where p.token_hash = $1 and p.session_id = $2 and p.user_id = $3 and p.created_at > now() - make_interval(secs => $4)`,
    [tokenHash, session.sessionId, session.accountId, PROOF_SECONDS],
  );
  const row = rows[0];
  return row ? { tokenHash, change: row.change, epoch: row.auth_epoch } : null;
}

/** Uses a proof up, in the transaction that makes its change. False when another change did, or its 5 minutes ended. */
export async function spendProof(tx: Queryable, { tokenHash, change }: Proof, session: SessionContext): Promise<boolean> {
  const { rowCount } = await tx.query("delete from sso_proofs where token_hash = $1 and change = $2 and session_id = $3 and created_at > now() - make_interval(secs => $4)", [
    tokenHash,
    change,
    session.sessionId,
    PROOF_SECONDS,
  ]);
  return rowCount === 1;
}

/** Deletes proofs nobody used. */
export async function pruneProofs(q: Queryable): Promise<number> {
  const { rowCount } = await q.query("delete from sso_proofs where created_at < now() - make_interval(secs => $1)", [PROOF_SECONDS]);
  return rowCount ?? 0;
}
