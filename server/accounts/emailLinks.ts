import { createHash } from "node:crypto";
import { isToken, randomToken, sha256 } from "#core/server/tokens.ts";
import type { LinkKind } from "#shared/accounts.ts";
import { inTx, type Queryable } from "../auth/tx.ts";

/**
 * Email links (docs/design/m1-accounts.md, section 4.1): a sign-up link, a
 * reset link, a confirmation link and an email change link, each a random
 * token in the link's fragment, of which only the SHA-256 is stored, bound
 * to what it may act on. The read that the check route and each route's first step use, and
 * the one statement that spends a link, share their rules, so a link the
 * check shows as working is exactly one the route would take.
 */

export type Purpose = "signup" | "confirm" | "reset" | "email_change";

/** The purposes each route takes, by the kind of page that holds the link. Confirm email takes confirmation and email change links alike. */
export const ROUTE_PURPOSES: Record<LinkKind, readonly Purpose[]> = { signup: ["signup"], reset: ["reset"], confirm: ["confirm", "email_change"] };

/** How long each link works, in minutes (section 4.1). */
export const LINK_MINUTES = { signup: 24 * 60, confirm: 24 * 60, reset: 30, email_change: 24 * 60 } as const;
/** A reset link the owner prints with the admin command (D-261129-15). */
export const ADMIN_RESET_MINUTES = 24 * 60;

/** The reset page's link, with the token in its fragment, as the admin command prints it and the reset email carries it. */
export function resetLink(publicOrigin: string, token: string): string {
  return `${publicOrigin}/reset#token=${token}`;
}

/**
 * What still has to hold for a link bound to an account, beside being
 * unused and unexpired: the account exists, a reset or confirmation link
 * names the account's address now, a reset or email change link its auth
 * epoch now, and an email change link's asking session is still one of
 * the account's. `t` is the link's row and `u` the account's.
 */
const STILL_CURRENT = `
  (t.purpose not in ('confirm', 'reset') or t.email = u.email)
  and (t.purpose not in ('reset', 'email_change') or t.auth_epoch = u.auth_epoch)
  and (t.purpose <> 'email_change' or exists (
    select 1 from auth_sessions s where s.id = t.session_id and s.user_id = t.user_id and s.expires_at > now()))`;

/**
 * `ownersResetOnly` takes a reset link only when the server's owner printed
 * it, as while passwords are off, so one mailed before the change, or by a
 * route somebody forgot to turn off, sets no password (docs/design/sso.md,
 * section 3.4). It is refused and not spent.
 */
export type LinkRules = { ownersResetOnly?: boolean };
const fromOwner = (ownersResetOnly: string) => `(not ${ownersResetOnly}::boolean or t.purpose <> 'reset' or t.by_owner)`;

/** A link that still works, as its route's first step reads it. */
export type LiveLink = {
  purpose: Purpose;
  /** The address the link went to. For every purpose but `email_change` it is the address the link proves. */
  email: string;
  /** The account a link other than a sign-up link is bound to. */
  userId: string | null;
  /** The sign-up invite a sign-up link carries, and whether it still works. */
  invite: { id: string; live: boolean } | null;
  /**
   * The campaign invite a sign-up link carries instead
   * (docs/design/m2-campaigns.md, section 5.3). Whether it still works is
   * for a definer function to say, since the app's role reads no campaign
   * row outside a scope.
   */
  campaignInviteId: string | null;
};

/**
 * The link a token names, while it works for one of `purposes`, read
 * without spending it, or null. A token of the wrong shape names no link
 * and never reaches the query, so it answers as an unknown one does.
 */
export async function readLink(q: Queryable, token: string, purposes: readonly Purpose[], { ownersResetOnly = false }: LinkRules = {}): Promise<LiveLink | null> {
  if (!isToken(token)) return null;
  const { rows } = await q.query<{ purpose: Purpose; email: string; user_id: string | null; signup_invite_id: string | null; invite_live: boolean | null; campaign_invite_id: string | null }>(
    `select t.purpose, t.email, t.user_id, t.signup_invite_id, t.campaign_invite_id,
       i.revoked_at is null and i.expires_at > now() and i.uses < i.max_uses as invite_live
     from email_tokens t
     left join users u on u.id = t.user_id
     left join signup_invites i on i.id = t.signup_invite_id
     where t.token_hash = $1 and t.purpose = any($2) and t.used_at is null and t.expires_at > now()
       and (t.purpose = 'signup' or (u.id is not null and ${STILL_CURRENT})) and ${fromOwner("$3")}`,
    [sha256(token), purposes, ownersResetOnly],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    purpose: row.purpose,
    email: row.email,
    userId: row.user_id,
    invite: row.signup_invite_id === null ? null : { id: row.signup_invite_id, live: row.invite_live === true },
    campaignInviteId: row.campaign_invite_id,
  };
}

/**
 * Spends a sign-up link: deletes its row, since the row holds an address
 * no account owns (section 1), only while it is unused and unexpired.
 * Returns what it carried, or null. The caller holds the sign-up lock on
 * the address (`lockSignupAddress()`).
 */
export async function spendSignupLink(tx: Queryable, token: string): Promise<{ email: string; inviteId: string | null; campaignInviteId: string | null } | null> {
  if (!isToken(token)) return null;
  const { rows } = await tx.query<{ email: string; signup_invite_id: string | null; campaign_invite_id: string | null }>(
    "delete from email_tokens where token_hash = $1 and purpose = 'signup' and used_at is null and expires_at > now() returning email, signup_invite_id, campaign_invite_id",
    [sha256(token)],
  );
  const row = rows[0];
  return row ? { email: row.email, inviteId: row.signup_invite_id, campaignInviteId: row.campaign_invite_id } : null;
}

/** A spent link bound to an account: its purpose, its address, and for an email change link the session that asked. */
export type SpentLink = { purpose: Purpose; email: string; sessionId: string | null };

/**
 * Spends a link bound to `accountId`, in one statement, only while it
 * works for one of `purposes` (section 4.1). The caller holds the
 * account's row lock (section 4.9, rule 2), so nothing can change the
 * address, the epoch or the sessions between this and the caller's own
 * writes. Returns what it carried, or null. An email change link's asking
 * session is live, or the link would not have been spent.
 */
export async function spendAccountLink(tx: Queryable, token: string, purposes: readonly Purpose[], accountId: string, { ownersResetOnly = false }: LinkRules = {}): Promise<SpentLink | null> {
  if (!isToken(token)) return null;
  const { rows } = await tx.query<{ purpose: Purpose; email: string; session_id: string | null }>(
    `update email_tokens t set used_at = now()
     from users u
     where t.token_hash = $1 and t.purpose = any($2) and t.user_id = $3 and u.id = t.user_id
       and t.used_at is null and t.expires_at > now() and ${STILL_CURRENT} and ${fromOwner("$4")}
     returning t.purpose, t.email, t.session_id`,
    [sha256(token), purposes, accountId, ownersResetOnly],
  );
  const row = rows[0];
  return row ? { purpose: row.purpose, email: row.email, sessionId: row.session_id } : null;
}

/**
 * The lock every transaction that writes an address's sign-up links or
 * makes its account takes (section 4.9, rule 2), since a sign-up link has
 * no account row to lock. 64 bits of a hash of the address, as the budget
 * locks take theirs, with a prefix of its own.
 */
export async function lockSignupAddress(tx: Queryable, email: string): Promise<void> {
  if (!inTx(tx)) throw new Error("lockSignupAddress needs a transaction from withTx");
  const key = createHash("sha256").update(`raccoon-hoard signup\0${email}`).digest().readBigInt64BE(0).toString();
  await tx.query("select pg_advisory_xact_lock($1::bigint)", [key]);
}

/**
 * Makes a sign-up link to `email`, carrying the invite when there is one,
 * an owner's sign-up invite or, by `kind`, a campaign invite
 * (docs/design/m2-campaigns.md, section 5.3), and deletes every older
 * sign-up link to the address, so only the newest works. Takes the
 * address's sign-up lock first.
 */
export async function mintSignupLink(tx: Queryable, email: string, inviteId: string | null, kind: "signup" | "campaign" = "signup"): Promise<string> {
  await lockSignupAddress(tx, email);
  await tx.query("delete from email_tokens where email = $1 and purpose = 'signup'", [email]);
  const token = randomToken();
  await tx.query(
    `insert into email_tokens (token_hash, purpose, email, signup_invite_id, campaign_invite_id, expires_at)
     values ($1, 'signup', $2, $3, $4, now() + make_interval(mins => $5))`,
    [sha256(token), email, kind === "signup" ? inviteId : null, kind === "campaign" ? inviteId : null, LINK_MINUTES.signup],
  );
  return token;
}

/**
 * `mintResetLink()` (section 4.5): under the account's row lock, deletes
 * its unused reset links and stores a new one bound to the account, its
 * auth epoch and its address, for `minutes`. One to be mailed leaves the
 * owner's printed link alone, since anybody who knows the address can ask
 * for a mail and would end it before its person used it (D-261223-517).
 * Whichever is used first ends the other. Null when the account is gone. It spends no mail budget itself: a queued email charges its
 * budgets first in the same transaction (server/mail/queue.ts), so a skip
 * writes nothing and never voids the last good link, and the admin
 * command's `reset-link` prints the link instead, and alone marks it as
 * the owner's.
 */
export async function mintResetLink(tx: Queryable, accountId: string, minutes: number, { byOwner = false }: { byOwner?: boolean } = {}): Promise<{ token: string; account: { id: string; email: string } } | null> {
  if (!inTx(tx)) throw new Error("mintResetLink needs a transaction from withTx");
  const { rows } = await tx.query<{ email: string; auth_epoch: number }>("select email, auth_epoch from users where id = $1 for update", [accountId]);
  const row = rows[0];
  if (!row) return null;
  await tx.query("delete from email_tokens where user_id = $1 and purpose = 'reset' and used_at is null and (not by_owner or $2)", [accountId, byOwner]);
  const token = randomToken();
  await tx.query(
    `insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, by_owner, expires_at)
     values ($1, 'reset', $2, $3, $4, $5, now() + make_interval(mins => $6))`,
    [sha256(token), row.email, accountId, row.auth_epoch, byOwner, minutes],
  );
  return { token, account: { id: accountId, email: row.email } };
}

/**
 * Makes a confirmation link for the account's address, under its row
 * lock, while the address is still `email` and unconfirmed. Null
 * otherwise, and then it wrote nothing. Older confirmation links keep
 * working: only use and an address change void one (section 4.1).
 */
export async function mintConfirmLink(tx: Queryable, accountId: string, email: string): Promise<string | null> {
  if (!inTx(tx)) throw new Error("mintConfirmLink needs a transaction from withTx");
  const { rows } = await tx.query<{ email: string; email_confirmed_at: Date | null }>("select email, email_confirmed_at from users where id = $1 for update", [accountId]);
  const row = rows[0];
  if (!row || row.email !== email || row.email_confirmed_at !== null) return null;
  const token = randomToken();
  await tx.query(
    `insert into email_tokens (token_hash, purpose, email, user_id, expires_at)
     values ($1, 'confirm', $2, $3, now() + make_interval(mins => $4))`,
    [sha256(token), email, accountId, LINK_MINUTES.confirm],
  );
  return token;
}

/**
 * An email change request as its password check left it (section 4.6):
 * the account, the auth epoch the check read, and the session that asked.
 */
export type ChangeRequest = { accountId: string; epoch: number; sessionId: string };

/**
 * The first step of an email change request's job: under the account's
 * row lock, and only while its auth epoch is still the one the request's
 * check read and the session that asked is still live, deletes the
 * account's unused email change links, since a newer request voids them
 * (section 4.1). False when the account is gone, the epoch moved or the
 * session ended, and then it has written nothing, so a request checked
 * before a password, reset or address change never acts after it. The
 * session is read here, before anything is voided, so a request whose
 * session ended leaves the older links alike whether or not its new
 * address has an account, and they cannot tell the two apart.
 */
export async function voidEmailChangeLinks(tx: Queryable, change: ChangeRequest): Promise<boolean> {
  if (!inTx(tx)) throw new Error("voidEmailChangeLinks needs a transaction from withTx");
  const { rows } = await tx.query<{ auth_epoch: number }>("select auth_epoch from users where id = $1 for update", [change.accountId]);
  if (rows[0]?.auth_epoch !== change.epoch) return false;
  // Every end of a session takes the row lock held here (section 4.9, rule 2), so the session stays live until the commit.
  const asker = await tx.query("select 1 from auth_sessions where id = $1 and user_id = $2 and expires_at > now()", [change.sessionId, change.accountId]);
  if (asker.rowCount !== 1) return false;
  await tx.query("delete from email_tokens where user_id = $1 and purpose = 'email_change' and used_at is null", [change.accountId]);
  return true;
}

/**
 * `voidEmailChangeLinks()`, then a new email change link to `to`, bound to
 * the account, the epoch and the session that asked, while that session
 * is still live. Its address is where the account moves when the link is
 * used, never one the account has. Null when the account is gone, the
 * epoch moved or the session ended, and then the caller's transaction must
 * roll back. The insert checks the session again, though the row lock
 * `voidEmailChangeLinks()` took keeps it live until the commit.
 */
export async function mintEmailChangeLink(tx: Queryable, change: ChangeRequest, to: string): Promise<string | null> {
  if (!(await voidEmailChangeLinks(tx, change))) return null;
  const token = randomToken();
  const { rowCount } = await tx.query(
    `insert into email_tokens (token_hash, purpose, email, user_id, auth_epoch, session_id, expires_at)
     select $1, 'email_change', $2, $3, $4, s.id, now() + make_interval(mins => $6)
     from auth_sessions s where s.id = $5 and s.user_id = $3 and s.expires_at > now()`,
    [sha256(token), to, change.accountId, change.epoch, change.sessionId, LINK_MINUTES.email_change],
  );
  return rowCount === 1 ? token : null;
}

/** Spent and expired links, for the hourly cleanup (section 6). A spent sign-up link is already gone. */
export async function pruneEmailLinks(q: Queryable): Promise<number> {
  const { rowCount } = await q.query("delete from email_tokens where used_at is not null or expires_at < now()");
  return rowCount ?? 0;
}
