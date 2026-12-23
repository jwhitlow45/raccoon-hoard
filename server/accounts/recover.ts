import { endSessions, type SessionLog } from "../auth/sessions.ts";
import { afterCommit, type Queryable } from "../auth/tx.ts";
import { unlink } from "../sso/identities.ts";
import { setEmail } from "./account.ts";
import { mintResetLink } from "./emailLinks.ts";

/**
 * Takes an account back from whoever else gets into it, for the admin
 * command's `recover` (docs/design/sso.md, section 3.4, D-261223-517).
 * Every way in ends and the owner's reset link is made in the caller's one
 * transaction, whose lock on the account's row comes first. Ending them one
 * by one is not enough: whoever keeps a password, a link or a session can
 * change the account with it, and each change ends the owner's link.
 *
 * `email` is its person's own address, for an account that somebody moved
 * to a mailbox of theirs, where **Forgot password** would open it to them
 * again (D-261223-518). It is not confirmed, since the owner alone vouches
 * for it. An address another account uses answers `409 email_taken`.
 *
 * The new epoch refuses what was checked under the old one and has not
 * committed yet, such as a sign-in that waits for the lock. The sessions
 * take their trips to the sign-in provider and their fresh sign-ins there
 * with them, by the tables' own `on delete cascade`.
 */
export async function recoverAccount(tx: Queryable, accountId: string, minutes: number, log: SessionLog, { email }: { email?: string } = {}): Promise<{ token: string; devices: number }> {
  if (email !== undefined) {
    await setEmail(tx, accountId, email, { confirmed: false });
    afterCommit(tx, () => log.info({ accountId }, "email changed"));
  }
  await tx.query("update users set password_hash = null, auth_epoch = auth_epoch + 1 where id = $1", [accountId]);
  await unlink(tx, accountId);
  const ended = await endSessions(tx, accountId, { all: true }, "recovered", log);
  await tx.query("delete from email_tokens where user_id = $1", [accountId]);
  const minted = await mintResetLink(tx, accountId, minutes, { byOwner: true });
  if (minted === null) throw new Error("the account to recover is gone under its own lock");
  afterCommit(tx, () => log.info({ accountId }, "account recovered"));
  return { token: minted.token, devices: ended.length };
}
