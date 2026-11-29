import { PASSWORD_MAX, passwordProblem, type PasswordHasher, type PasswordProblem } from "#core/server/passwords.ts";
import { NEW_PASSWORD_MIN } from "#shared/accounts.ts";

/**
 * Account passwords: Hoard's rules for a new password, and hashing of the
 * password's NFC form (docs/design/m1-accounts.md, sections 1 and 9).
 *
 * Core's `passwordProblem()` counts code points without normalizing and
 * stops at 8, RaccoonVTT's room minimum. A password is the only factor
 * here, so NIST SP 800-63B revision 4 asks for 15, and the count runs on the
 * NFC form so that a password typed with combining accents counts the same
 * on every keyboard. Core keeps the 128 cap and the common list. Making the
 * minimum a parameter of core's check is a candidate for raccoon-core later.
 */

// The minimum lives in shared/accounts.ts, so the pages refuse a short password by the same count.
export { NEW_PASSWORD_MIN, PASSWORD_MAX };

/** Why a new password is refused. `breached` comes from the optional check of server/auth/pwned.ts. */
export type PasswordRejection = PasswordProblem | "too_personal" | "breached";

/** What the person is known by, which their password must not be. */
export type PasswordContext = { email: string; displayName: string };

/** The form every password is counted, hashed and verified in. */
export function normalizePassword(password: string): string {
  return password.normalize("NFC");
}

/**
 * The comparable core of a password or a context word: lowercase, with every
 * character that is not a letter, a combining mark or a digit removed, so
 * spaces, punctuation and symbols such as `@` and `+` drop out.
 */
function letters(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/**
 * True when the code points repeat with a period of at most 4, such as
 * `aaaaaaaaaaaaaaa`, `abababababababab` or `abcdabcdabcdabcdab`. A trailing
 * partial group counts too, since it adds nothing a guesser has to find.
 */
function repeatsShortGroup(codePoints: readonly string[]): boolean {
  for (let period = 1; period <= 4 && period < codePoints.length; period++) {
    let repeats = true;
    for (let i = period; i < codePoints.length; i++) {
      if (codePoints[i] !== codePoints[i - period]) {
        repeats = false;
        break;
      }
    }
    if (repeats) return true;
  }
  return false;
}

/**
 * Why a new password is refused, or null when it is acceptable. Sign-up,
 * reset and password change call it with the account's address and display
 * name, after the body's own 4,096-byte cap.
 *
 * Only one of the common list's 10,001 entries is 15 characters or longer,
 * so the list alone leaves the most guessable long passwords open. The
 * context words and short repeats close that gap (D-261129-16).
 */
export function newPasswordProblem(password: string, context: PasswordContext): PasswordRejection | null {
  const normalized = normalizePassword(password);
  const codePoints = [...normalized];
  if (codePoints.length < NEW_PASSWORD_MIN) return "too_short";
  const core = passwordProblem(normalized);
  if (core !== null) return core;

  const bare = letters(normalized);
  const at = context.email.lastIndexOf("@");
  const personal = [context.email, at >= 0 ? context.email.slice(0, at) : context.email, context.displayName, "raccoonhoard"].map(letters);
  // An empty context word, such as a name of only punctuation, would match every password made of symbols.
  if (personal.some((word) => word !== "" && word === bare)) return "too_personal";

  if (repeatsShortGroup([...normalized.toLowerCase()])) return "too_common";
  return null;
}

/** Hashes the password's NFC form, the only form `users.password_hash` holds. */
export function hashPassword(hasher: PasswordHasher, password: string): Promise<string> {
  return hasher.hash(normalizePassword(password));
}

/** Verifies the password's NFC form, so a decomposed and a composed typing of one password both sign in. */
export function verifyPassword(hasher: PasswordHasher, phc: string, password: string): Promise<boolean> {
  return hasher.verify(phc, normalizePassword(password));
}
