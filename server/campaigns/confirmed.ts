import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";

/**
 * The confirmation gate (docs/design/m2-campaigns.md, section 4, and the
 * assurance case's Accounts and sign-in): on a server with email, an
 * account confirms its address before it creates a campaign, makes an
 * invite or joins one, else `403 email_unconfirmed`. A server without
 * email confirms no address, so it asks nothing. An account deleted since
 * its session was read answers as its ended session does.
 */
export async function requireConfirmed(q: Queryable, accountId: string, email: boolean): Promise<void> {
  if (!email) return;
  const { rows } = await q.query<{ confirmed: boolean }>("select email_confirmed_at is not null as confirmed from users where id = $1", [accountId]);
  const row = rows[0];
  if (!row) throw new HttpError(401, "no_session");
  if (!row.confirmed) throw new HttpError(403, "email_unconfirmed");
}
