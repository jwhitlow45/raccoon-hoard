import { randomUUID } from "node:crypto";
import type { Account, Look, LookScale } from "#shared/accounts.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";

/** Accounts (docs/design/m1-accounts.md, section 1). */

type AccountRow = { id: string; email: string; display_name: string; email_confirmed_at: Date | null; has_password: boolean; ui_scale: LookScale; easy_font: boolean };

const ACCOUNT_COLUMNS = "id, email, display_name, email_confirmed_at, password_hash is not null as has_password, ui_scale, easy_font";

/**
 * An account as its own sessions see it. `email` is whether the server
 * sends email: a server without it asks nobody to confirm an address, so it
 * says nothing either way, even for one the sign-in provider confirmed, or
 * a link did while it had SMTP.
 */
function accountOf(row: AccountRow, email: boolean): Account {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    emailConfirmed: email ? row.email_confirmed_at !== null : null,
    hasPassword: row.has_password,
    look: { scale: row.ui_scale, easyFont: row.easy_font },
  };
}

/** The account with this ID, as its own sessions see it on a server with or without email, or null when there is none. */
export async function readAccount(q: Queryable, id: string, email: boolean): Promise<Account | null> {
  const { rows } = await q.query<AccountRow>(`select ${ACCOUNT_COLUMNS} from users where id = $1`, [id]);
  const row = rows[0];
  return row ? accountOf(row, email) : null;
}

/** Sets the display name, which the caller has checked. Null when the account is gone. No session ends for it (section 4.6). */
export async function setDisplayName(q: Queryable, id: string, displayName: string, email: boolean): Promise<Account | null> {
  const { rows } = await q.query<AccountRow>(`update users set display_name = $2 where id = $1 returning ${ACCOUNT_COLUMNS}`, [id, displayName]);
  const row = rows[0];
  return row ? accountOf(row, email) : null;
}

/** Sets how the account's devices draw the app (docs/design/m6-players.md, section 5.12). False when the account is gone. */
export async function setLook(q: Queryable, id: string, look: Look): Promise<boolean> {
  const { rowCount } = await q.query("update users set ui_scale = $2, easy_font = $3 where id = $1", [id, look.scale, look.easyFont]);
  return rowCount === 1;
}

/** What a sign-in checks a password against: the hash, null for an account without a password, and the auth epoch read with it (section 4.9, rule 1). */
export type Credentials = { id: string; passwordHash: string | null; authEpoch: number };

/** The account that uses this address, which the caller has normalized, or null. */
export async function credentialsByEmail(q: Queryable, email: string): Promise<Credentials | null> {
  const { rows } = await q.query<{ id: string; password_hash: string | null; auth_epoch: number }>("select id, password_hash, auth_epoch from users where email = $1", [email]);
  const row = rows[0];
  return row ? { id: row.id, passwordHash: row.password_hash, authEpoch: row.auth_epoch } : null;
}

export async function emailInUse(q: Queryable, email: string): Promise<boolean> {
  const { rows } = await q.query("select 1 from users where email = $1", [email]);
  return rows.length > 0;
}

/**
 * Makes an account, with its address confirmed when an emailed link made
 * it (section 4.2) or the sign-in provider verified it, and with no
 * password when it signs in at the provider (docs/design/sso.md, section
 * 3.1). An address that another account took first, such as by a second tab
 * racing this one, meets the unique key, which answers `409 email_taken`
 * (section 4.9, rule 4) and aborts the caller's transaction, never a 500.
 */
export async function createAccount(tx: Queryable, opts: { email: string; displayName: string; passwordHash: string | null; confirmed?: boolean }): Promise<string> {
  const id = randomUUID();
  try {
    await tx.query("insert into users (id, email, display_name, password_hash, email_confirmed_at) values ($1, $2, $3, $4, case when $5 then now() end)", [
      id,
      opts.email,
      opts.displayName,
      opts.passwordHash,
      opts.confirmed === true,
    ]);
  } catch (err) {
    throw emailTakenOr(err);
  }
  return id;
}

/**
 * Moves the account to `email`, which the caller has normalized and holds
 * the account's row lock for, and raises its auth epoch, which voids every
 * link and every password check made before it (section 4.1). The address
 * is confirmed when a link to it proved it, and unconfirmed otherwise. An
 * address another account uses meets the unique key, which answers `409
 * email_taken` and aborts the caller's transaction (section 4.9, rule 4).
 */
export async function setEmail(tx: Queryable, id: string, email: string, opts: { confirmed: boolean }): Promise<void> {
  try {
    await tx.query("update users set email = $2, email_confirmed_at = case when $3 then now() end, auth_epoch = auth_epoch + 1 where id = $1", [id, email, opts.confirmed]);
  } catch (err) {
    throw emailTakenOr(err);
  }
}

/** The unique key on `users.email`, which every write of an address can meet. */
const EMAIL_KEY = "users_email_key";

/** `409 email_taken` for a unique violation on the address, the error itself for anything else. */
export function emailTakenOr(err: unknown): unknown {
  const { code, constraint } = (err ?? {}) as { code?: unknown; constraint?: unknown };
  return code === "23505" && constraint === EMAIL_KEY ? new HttpError(409, "email_taken") : err;
}
