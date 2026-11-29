import type { Account } from "#shared/accounts.ts";
import type { Queryable } from "../auth/tx.ts";

/** Accounts (docs/design/m1-accounts.md, section 1). */

type AccountRow = { id: string; email: string; display_name: string };

/** The account with this ID, as its own sessions see it, or null when there is none. */
export async function readAccount(q: Queryable, id: string): Promise<Account | null> {
  const { rows } = await q.query<AccountRow>("select id, email, display_name from users where id = $1", [id]);
  const row = rows[0];
  if (!row) return null;
  // A server without email never confirms an address, so it says nothing
  // either way, and every server is one until the SMTP settings exist.
  return { id: row.id, email: row.email, displayName: row.display_name, emailConfirmed: null };
}
