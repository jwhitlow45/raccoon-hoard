import { endSessions, type SessionLog } from "../auth/sessions.ts";
import { afterCommit, inTx, type Queryable } from "../auth/tx.ts";

/**
 * Deletes an account and everything it holds at once
 * (docs/design/m1-accounts.md, section 4.6, and the assurance case's
 * Personal data): its sessions, the links sent to its address, sign-up
 * links included, which name the address but no account, its memberships
 * and what names it in each campaign, one campaign at a time
 * (`leaveEachCampaign()`), and the account itself, whose other links go
 * with it. It takes the account's row lock
 * first (section 4.9, rule 2), so a sign-in, a change or the admin command
 * acting on the same account waits for it or goes first, never between,
 * and then marks the row (`users.deleting`), which `hoard_forget_account()`
 * asks for and which no commit keeps while the row stands.
 * Its caller has run `lockForDeletion()` in the same transaction, which
 * locks every campaign the account is in or named in, in order, before
 * that row, so the walk of `leaveEachCampaign()` meets only campaigns it
 * holds already.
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
  // The mark hoard_forget_account() asks for, which no commit keeps while the row stands (CSL-SOL-06).
  await tx.query("update users set deleting = true where id = $1", [accountId]);
  // By the address, so a sign-up link sent to it, which has no account, goes too.
  await tx.query("delete from email_tokens where email = $1", [email]);
  await endSessions(tx, accountId, { all: true }, "deleted", opts.log);
  await leaveEachCampaign(tx, accountId);
  await tx.query("delete from users where id = $1", [accountId]);
  afterCommit(tx, () => opts.log.info({ accountId, by: opts.by }, "account deleted"));
  return true;
}

/**
 * Takes the account out of each campaign it is a member of or whose rows
 * name it, one campaign at a time, in the order of the campaigns' IDs,
 * before its row goes (LEAVE-AT-CAPS, docs/design/m4-audiences.md,
 * section 7). The pool gives each query 30 seconds, its triggers and
 * cascades included. A membership's delete only opens the account's reader
 * cleanup there, which the app runs after the commit (D-261223-44), and the
 * account's own delete would clear it from every campaign's pages, history
 * and images, so in one query for the account the work of all its campaigns
 * would add up. In
 * each campaign's scope, it deletes the membership, which the policy
 * `members_remove` lets only that scope do and which must take exactly one
 * row, since one that matched none would raise nothing and leave the work
 * to the account's cascade. Then `hoard_forget_account()` does there what
 * the cascade would. The scope the transaction had is set again after:
 * account scope for **Delete account**, none for the admin command. The
 * caller holds every one of these campaigns' locks already, taken in the
 * same order before the account's row (`lockForDeletion()`).
 */
async function leaveEachCampaign(tx: Queryable, accountId: string): Promise<void> {
  const before = await tx.query<{ account: string; campaign: string }>(
    "select coalesce(current_setting('hoard.account_id', true), '') as account, coalesce(current_setting('hoard.campaign_id', true), '') as campaign",
  );
  const scope = before.rows[0];
  if (scope === undefined) throw new Error("the transaction's scope was not read");
  const { rows } = await tx.query<{ id: string; member: boolean }>(
    `select c.id, exists (select 1 from campaign_members m where m.campaign_id = c.id and m.account_id = $1) as member
       from (select campaign_id as id from campaign_members where account_id = $1 union select hoard_named_campaigns($1)) c
      order by c.id`,
    [accountId],
  );
  for (const { id: campaign, member } of rows) {
    await tx.query("select set_config('hoard.account_id', $1, true), set_config('hoard.campaign_id', $2, true)", [accountId, campaign]);
    if (member) {
      const { rowCount } = await tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [campaign, accountId]);
      if (rowCount !== 1) throw new Error("an account's membership was not deleted in its campaign's scope");
    }
    await tx.query("select hoard_forget_account()");
  }
  await tx.query("select set_config('hoard.account_id', $1, true), set_config('hoard.campaign_id', $2, true)", [scope.account, scope.campaign]);
}
