import type { SignupMode } from "#shared/accounts.ts";
import type { Queryable } from "../auth/tx.ts";

/**
 * The sign-up mode (docs/design/m1-accounts.md, sections 2 and 4.2). It
 * lives in `server_settings`, set by the admin command, rather than in a
 * setting, so the owner changes it without a restart, and the server reads
 * it on each sign-up.
 */

export async function storedSignupMode(q: Queryable): Promise<SignupMode> {
  const { rows } = await q.query<{ signup_mode: SignupMode }>("select signup_mode from server_settings");
  // The schema inserts the row and its check allows only the three modes.
  return rows[0]?.signup_mode ?? "invite";
}

export async function setSignupMode(q: Queryable, mode: SignupMode): Promise<void> {
  await q.query("update server_settings set signup_mode = $1, updated_at = now()", [mode]);
}

/** The mode that applies: open sign-up needs email, so a server without it treats a stored `open` as `invite`. */
export function effectiveSignupMode(stored: SignupMode, hasEmail: boolean): SignupMode {
  return stored === "open" && !hasEmail ? "invite" : stored;
}
