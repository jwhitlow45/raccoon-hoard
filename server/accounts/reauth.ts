import type { FastifyRequest } from "fastify";
import type { SensitiveChange } from "#shared/accounts.ts";
import { limitIp, limitKey, REAUTH_TRY } from "../auth/budgets.ts";
import { enforce, HttpError } from "../auth/http.ts";
import { verifyPassword } from "../auth/passwords.ts";
import type { SessionContext } from "../auth/sessions.ts";
import { withTx, type Queryable } from "../auth/tx.ts";
import type { AuthDeps } from "../http/deps.ts";
import { heldProof, spendProof, type Proof } from "../sso/proofs.ts";

/**
 * The current password that every sensitive change asks for
 * (docs/design/m1-accounts.md, sections 4.6 and 4.9), and the lock the
 * change then takes. A stolen session cookie alone must not change the
 * password, the address or delete the account, and must not try passwords
 * without end from many addresses either, so the account has a limit of
 * its own beside the client address's.
 *
 * On a server with a sign-in provider, a fresh sign-in there stands in for
 * the password where the account has none, and beside it while passwords
 * are off (docs/design/sso.md, section 3.3). Nowhere else, since a second
 * way would give a thief two things to try.
 */

/** What let a change pass its check: the auth epoch the check read, and the proof of a fresh sign-in that the change must use up, when one stood in for the password. */
export type Authority = { epoch: number; proof?: Proof };

type Reauth = Pick<AuthDeps, "pool" | "config" | "hasher" | "limits">;

/**
 * The check a sensitive change makes: the current password as typed, or
 * without one the proof this browser holds for that very change. A missing
 * proof answers `403 sso_confirm_needed` and takes no slot, since nothing
 * was guessed. The proof is used up by `lockForChange()`, in the
 * transaction that makes the change, so a refusal before it, such as a new
 * password that breaks a rule, leaves it.
 */
export async function authorizeChange(deps: Reauth, req: FastifyRequest, session: SessionContext, change: SensitiveChange, password: string | undefined): Promise<Authority> {
  const { pool, config } = deps;
  if (config.sso !== null) {
    const { rows } = await pool.query<{ has_password: boolean }>("select password_hash is not null as has_password from users where id = $1", [session.accountId]);
    const hasPassword = rows[0]?.has_password === true;
    if (proofCounts(config, hasPassword) && (password === undefined || !hasPassword)) {
      const held = await heldProof(pool, req, config, session);
      if (held?.change !== change) throw new HttpError(403, "sso_confirm_needed");
      return { epoch: held.epoch, proof: held };
    }
  }
  if (password === undefined) throw new HttpError(400, "invalid_body", { extra: { field: "password" } });
  return checkCurrentPassword(deps, req, session.accountId, password);
}

/** Whether a fresh sign-in at the provider confirms a change of this account. */
export function proofCounts(config: Pick<AuthDeps["config"], "sso" | "passwordLogin">, hasPassword: boolean): boolean {
  return config.sso !== null && (!hasPassword || !config.passwordLogin);
}

/**
 * Checks the current password: one `reauth:try` slot for the account
 * whatever the result, then the account's and the client address's
 * failure delays, then one verify in the hashing queue. A wrong password
 * adds a failure to both, logs `reauth failed` and answers `403
 * wrong_password`. Returns the auth epoch read with the hash, which the
 * change must find unmoved.
 */
export async function checkCurrentPassword(deps: Reauth, req: FastifyRequest, accountId: string, password: string): Promise<{ epoch: number }> {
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
 * The first step of every change a check authorized (section 4.9, rule
 * 1): the account's row lock, then the epoch the check read, then this
 * session, still there, and last the proof the check took, used up. A
 * password change, reset or email change that committed since the check
 * answers `403 wrong_password`, as if the password were wrong now, or `403
 * sso_confirm_needed` where a proof stood in for it, and a session ended
 * meanwhile `401 no_session`.
 */
export async function lockForChange(tx: Queryable, session: SessionContext, by?: Authority): Promise<void> {
  const notNow = () => new HttpError(403, by?.proof ? "sso_confirm_needed" : "wrong_password");
  const { rows } = await tx.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1 for update", [session.accountId]);
  const row = rows[0];
  if (!row) throw new HttpError(401, "no_session");
  if (by !== undefined && row.auth_epoch !== by.epoch) throw notNow();
  const { rows: live } = await tx.query("select 1 from auth_sessions where id = $1 and user_id = $2 and expires_at > now()", [session.sessionId, session.accountId]);
  if (live.length === 0) throw new HttpError(401, "no_session");
  if (by?.proof && !(await spendProof(tx, by.proof, session))) throw notNow();
}
