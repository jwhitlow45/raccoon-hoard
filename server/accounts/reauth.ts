import type { FastifyRequest } from "fastify";
import { limitIp, limitKey, REAUTH_TRY } from "../auth/budgets.ts";
import { enforce, HttpError } from "../auth/http.ts";
import { verifyPassword } from "../auth/passwords.ts";
import type { SessionContext } from "../auth/sessions.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import type { AuthDeps } from "../http/deps.ts";

/**
 * The current password that every sensitive change asks for
 * (docs/design/m1-accounts.md, sections 4.6 and 4.9), and the lock the
 * change then takes. A stolen session cookie alone must not change the
 * password, the address or delete the account, and must not try passwords
 * without end from many addresses either, so the account has a limit of
 * its own beside the client address's.
 */

/**
 * Checks the current password: one `reauth:try` slot for the account
 * whatever the result, then the account's and the client address's
 * failure delays, then one verify in the hashing queue. A wrong password
 * adds a failure to both, logs `reauth failed` and answers `403
 * wrong_password`. Returns the auth epoch read with the hash, which the
 * change must find unmoved.
 */
export async function checkCurrentPassword(deps: Pick<AuthDeps, "pool" | "config" | "hasher" | "limits">, req: FastifyRequest, accountId: string, password: string): Promise<{ epoch: number }> {
  const { pool, hasher, limits } = deps;
  const ip = limitIp(req, deps.config);
  enforce(await withTx(pool, (tx) => limits.reserve(tx, limitKey.reauthTry(accountId), REAUTH_TRY.seconds, REAUTH_TRY.limit)), "reauth:try", req.log);
  enforce(await limits.growingDelay(limitKey.reauth(accountId)), "reauth", req.log);
  enforce(await limits.growingDelay(limitKey.signinIp(ip)), "signin:ip", req.log);
  const { rows } = await pool.query<{ password_hash: string | null; auth_epoch: number }>("select password_hash, auth_epoch from users where id = $1", [accountId]);
  const row = rows[0];
  // Deleting an account deletes its sessions, so this is a deletion committed since the session was read.
  if (!row) throw new HttpError(401, "no_session");
  // An account with no password has none to match, whatever was typed.
  if (row.password_hash === null || !(await verifyPassword(hasher, row.password_hash, password))) {
    await limits.record(pool, [limitKey.reauth(accountId), limitKey.signinIp(ip)]);
    // A wrong current password on a live session is the plainest sign of a
    // stolen cookie, so it leaves a line as a failed sign-in does.
    req.log.info({ accountId, reason: "wrong_password" }, "reauth failed");
    throw new HttpError(403, "wrong_password");
  }
  return { epoch: row.auth_epoch };
}

/**
 * The first step of every change a password check authorized (section
 * 4.9, rule 1): the account's row lock, then the epoch the check read,
 * then this session, still there. A password change, reset or email
 * change that committed since the check answers `403 wrong_password`, as
 * if the password were wrong now, and a session ended meanwhile `401
 * no_session`.
 */
export async function lockForChange(tx: Queryable, session: SessionContext, epoch?: number): Promise<void> {
  const { rows } = await tx.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1 for update", [session.accountId]);
  const row = rows[0];
  if (!row) throw new HttpError(401, "no_session");
  if (epoch !== undefined && row.auth_epoch !== epoch) throw new HttpError(403, "wrong_password");
  const { rows: live } = await tx.query("select 1 from auth_sessions where id = $1 and user_id = $2 and expires_at > now()", [session.sessionId, session.accountId]);
  if (live.length === 0) throw new HttpError(401, "no_session");
}
