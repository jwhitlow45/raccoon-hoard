import { randomUUID } from "node:crypto";
import type { Account } from "#shared/accounts.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";

/** Accounts (docs/design/m1-accounts.md, section 1). */

type AccountRow = { id: string; email: string; display_name: string };

function accountOf(row: AccountRow): Account {
  // A server without email never confirms an address, so it says nothing
  // either way, and every server is one until the SMTP settings exist.
  return { id: row.id, email: row.email, displayName: row.display_name, emailConfirmed: null };
}

/** The account with this ID, as its own sessions see it, or null when there is none. */
export async function readAccount(q: Queryable, id: string): Promise<Account | null> {
  const { rows } = await q.query<AccountRow>("select id, email, display_name from users where id = $1", [id]);
  const row = rows[0];
  return row ? accountOf(row) : null;
}

/** Sets the display name, which the caller has checked. Null when the account is gone. No session ends for it (section 4.6). */
export async function setDisplayName(q: Queryable, id: string, displayName: string): Promise<Account | null> {
  const { rows } = await q.query<AccountRow>("update users set display_name = $2 where id = $1 returning id, email, display_name", [id, displayName]);
  const row = rows[0];
  return row ? accountOf(row) : null;
}

/** What a sign-in checks a password against: the hash, and the auth epoch read with it (section 4.9, rule 1). */
export type Credentials = { id: string; passwordHash: string; authEpoch: number };

/** The account that uses this address, which the caller has normalized, or null. */
export async function credentialsByEmail(q: Queryable, email: string): Promise<Credentials | null> {
  const { rows } = await q.query<{ id: string; password_hash: string; auth_epoch: number }>("select id, password_hash, auth_epoch from users where email = $1", [email]);
  const row = rows[0];
  return row ? { id: row.id, passwordHash: row.password_hash, authEpoch: row.auth_epoch } : null;
}

export async function emailInUse(q: Queryable, email: string): Promise<boolean> {
  const { rows } = await q.query("select 1 from users where email = $1", [email]);
  return rows.length > 0;
}

/**
 * Makes an account. An address that another account took first, such as
 * by a second tab racing this one, meets the unique key, which answers
 * `409 email_taken` (section 4.9, rule 4) and aborts the caller's
 * transaction, never a 500.
 */
export async function createAccount(tx: Queryable, opts: { email: string; displayName: string; passwordHash: string }): Promise<string> {
  const id = randomUUID();
  try {
    await tx.query("insert into users (id, email, display_name, password_hash) values ($1, $2, $3, $4)", [id, opts.email, opts.displayName, opts.passwordHash]);
  } catch (err) {
    throw emailTakenOr(err);
  }
  return id;
}

/** The unique key on `users.email`, which every write of an address can meet. */
const EMAIL_KEY = "users_email_key";

/** `409 email_taken` for a unique violation on the address, the error itself for anything else. */
export function emailTakenOr(err: unknown): unknown {
  const { code, constraint } = (err ?? {}) as { code?: unknown; constraint?: unknown };
  return code === "23505" && constraint === EMAIL_KEY ? new HttpError(409, "email_taken") : err;
}
