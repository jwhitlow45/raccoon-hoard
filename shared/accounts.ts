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

/** Who can make an account without a sign-up invite (section 4.2). The admin command sets it. */
export const SIGNUP_MODES = ["open", "invite", "closed"] as const;
export type SignupMode = (typeof SIGNUP_MODES)[number];

/** The longest address `normalizeEmail()` passes, as SMTP's path limit allows. */
export const EMAIL_MAX = 254;

const LOCAL_MAX = 64;
/** The characters RFC 5321 allows unquoted in a local part, in lowercase, without the dot. */
const LOCAL_ATOM = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The one form of an email address that every account, token, limit and
 * admin argument uses (section 1), or null when the text is not one. It
 * trims spaces and tabs and lowercases A to Z, then accepts only one `@`, a
 * local part of at most 64 unquoted characters with single dots between
 * them and none at either end, and a host of two or more labels of 1 to 63
 * letters, digits and hyphens, with no hyphen at either end of a label and
 * a letter in the last, 254 characters in all. So quotes, comments, spaces,
 * commas, angle brackets, line breaks, control characters and anything
 * outside ASCII never pass, and case and space variants are one address.
 *
 * Only ASCII letters are lowercased: JavaScript's own lowercasing turns a
 * few other characters, such as the Kelvin sign, into ASCII ones, which
 * would let two different texts pass as one address.
 */
export function normalizeEmail(text: string): string | null {
  const address = trimSpaces(text).replace(/[A-Z]/g, (c) => c.toLowerCase());
  if (address.length > EMAIL_MAX) return null;
  const parts = address.split("@");
  if (parts.length !== 2) return null;
  const [local = "", host = ""] = parts;
  if (local.length === 0 || local.length > LOCAL_MAX) return null;
  if (!local.split(".").every((atom) => LOCAL_ATOM.test(atom))) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((label) => HOST_LABEL.test(label))) return null;
  if (!/[a-z]/.test(labels[labels.length - 1] ?? "")) return null;
  return address;
}

/** Spaces and tabs off both ends, by index, since a pattern anchored at the end rescans a long run of them from each start. */
function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && (text[start] === " " || text[start] === "\t")) start++;
  while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(start, end);
}
