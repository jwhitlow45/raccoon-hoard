import { endSessions, type SessionLog } from "../auth/sessions.ts";
import { afterCommit, inTx, type Queryable } from "../auth/tx.ts";

/**
 * Deletes an account and everything it holds at once
 * (docs/design/m1-accounts.md, section 4.6, and the assurance case's
 * Personal data): its sessions, the links sent to its address, sign-up
 * links included, which name the address but no account, and the account
 * itself, whose other links go with it. It takes the account's row lock
 * first (section 4.9, rule 2), so a sign-in, a change or the admin command
 * acting on the same account waits for it or goes first, never between.
 *
 * It has two callers: **Delete account**, after the current password
 * (`by: "self"`), and the admin command's `delete-account`, without it
 * (`by: "owner"`, D-261129-25). Once the transaction commits it writes one
 * `account deleted` line with the account's ID and who deleted it, beside
 * the `sessions ended` line of `endSessions()`. False when there is no such
 * account, and then it has changed nothing.
 */
export async function deleteAccount(tx: Queryable, accountId: string, opts: { by: "self" | "owner"; log: SessionLog }): Promise<boolean> {
  if (!inTx(tx)) throw new Error("deleteAccount needs a transaction from withTx");
  const { rows } = await tx.query<{ email: string }>("select email from users where id = $1 for update", [accountId]);
  const email = rows[0]?.email;
  if (email === undefined) return false;
  // By the address, so a sign-up link sent to it, which has no account, goes too.
  await tx.query("delete from email_tokens where email = $1", [email]);
  await endSessions(tx, accountId, { all: true }, "deleted", opts.log);
  await tx.query("delete from users where id = $1", [accountId]);
  afterCommit(tx, () => opts.log.info({ accountId, by: opts.by }, "account deleted"));
  return true;
}
