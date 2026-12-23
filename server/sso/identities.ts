import { DisplayName, EMAIL_MAX, hasVisibleCharacter, normalizeEmail } from "#shared/accounts.ts";
import type { Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";
import type { Profile } from "./oidc.ts";

/**
 * Which account a person at the provider signs in to (docs/design/sso.md,
 * sections 2 and 3.1). The issuer and `sub` alone say it, never an address
 * or a name, which a provider can give to somebody else.
 */

export type Identity = { issuer: string; subject: string };

/** The account linked to this identity, or null. */
export async function linkedAccount(q: Queryable, { issuer, subject }: Identity): Promise<string | null> {
  const { rows } = await q.query<{ user_id: string }>("select user_id from sso_identities where issuer = $1 and subject = $2", [issuer, subject]);
  return rows[0]?.user_id ?? null;
}

/**
 * Links an identity to an account whose row the caller holds, or has just
 * made. False when the identity is some account's already, which the
 * table's key decides, whatever else was under way.
 */
export async function linkIdentity(tx: Queryable, { issuer, subject, label }: Identity & { label: string }, accountId: string): Promise<boolean> {
  const { rowCount } = await tx.query("insert into sso_identities (issuer, subject, user_id, label) values ($1, $2, $3, $4) on conflict (issuer, subject) do nothing", [issuer, subject, accountId, label]);
  return rowCount === 1;
}

/** An account's link at the provider the settings name. One at an earlier provider counts for nothing (D-261223-507). */
export async function linkOf(q: Queryable, accountId: string, issuer: string): Promise<{ subject: string; label: string; linkedAt: Date } | null> {
  const { rows } = await q.query<{ subject: string; label: string; created_at: Date }>("select subject, label, created_at from sso_identities where user_id = $1 and issuer = $2", [accountId, issuer]);
  const row = rows[0];
  return row ? { subject: row.subject, label: row.label, linkedAt: row.created_at } : null;
}

/** Deletes an account's link, at whichever provider it is. The caller holds the account's row lock. False when it had none. */
export async function unlink(tx: Queryable, accountId: string): Promise<boolean> {
  const { rowCount } = await tx.query("delete from sso_identities where user_id = $1", [accountId]);
  return rowCount === 1;
}

/**
 * How many accounts have no way in: no link at this provider, and no
 * password or none that counts. Only a reset link opens one: the owner's,
 * or one from **Forgot password** while passwords are on and the server
 * sends mail (docs/design/sso.md, sections 3.2 and 3.4).
 */
export async function lockedOutAccounts(q: Queryable, { sso, passwordLogin }: Pick<Config, "sso" | "passwordLogin">): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `select count(*)::int as n from users u where (u.password_hash is null or not $1::boolean)
       and not exists (select 1 from sso_identities i where i.user_id = u.id and i.issuer = $2)`,
    [passwordLogin, sso?.issuer ?? ""],
  );
  return rows[0]!.n;
}

const LABEL_MAX = 200;
/** Characters that draw nothing or turn the text around them, and halves of a pair, which Postgres would refuse. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;

/**
 * What the provider calls the person, for that person to read before they
 * link it and in Account after: the name they sign in with there, else the
 * address, the full name or the `sub`.
 */
export function labelOf(profile: Profile, subject: string): string {
  for (const text of [profile.preferredUsername, profile.email, profile.name, subject]) {
    const whole = [...(text ?? "").replace(UNSEEN, "").trim()];
    // Some providers send an address as the username too, and a cut one names another domain.
    if (whole.length > LABEL_MAX && whole.includes("@")) continue;
    const label = whole.slice(0, LABEL_MAX).join("");
    if (hasVisibleCharacter(label)) return label;
  }
  return "?";
}

/** The address the provider gives, verified or not, for its person alone to read beside the label before they link it. Whole or not at all, since a cut one names another domain. */
export function shownAddress(profile: Profile): string | null {
  const address = (profile.email ?? "").replace(UNSEEN, "").trim();
  return hasVisibleCharacter(address) && address.length <= EMAIL_MAX ? address : null;
}

/** The address a new account gets: the provider's, when it calls it verified and it is one Hoard takes. */
export function verifiedAddress(profile: Profile): string | null {
  return profile.emailVerified && profile.email !== null ? normalizeEmail(profile.email) : null;
}

/** A display name to suggest, never saved unasked, since other members see it. Never an address, which they must not see. */
export function suggestedName(profile: Profile): string {
  for (const text of [profile.name, profile.preferredUsername]) {
    const name = DisplayName.safeParse(text);
    if (name.success && !name.data.includes("@")) return name.data;
  }
  return "";
}
