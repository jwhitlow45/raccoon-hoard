/**
 * What the server and the client agree on about accounts
 * (docs/design/m1-accounts.md, sections 1 and 3).
 */

/** An account as its own sessions see it, from `GET /api/account`. */
export type Account = {
  id: string;
  /** Shown only to the account itself and to the person who runs the server. */
  email: string;
  displayName: string;
  /** Whether the address is confirmed. Null on a server without email, which never confirms one. */
  emailConfirmed: boolean | null;
};
