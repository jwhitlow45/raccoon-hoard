/**
 * The 10-character invite code a person types (docs/design/m2-campaigns.md,
 * section 1, D-261201-25): Crockford base32, 50 random bits, shown in
 * groups of four. The server and the Join page both parse and format it,
 * so it lives here, and the generator, which needs the server's random
 * bytes, is `newInviteCode()` in server/campaigns/invites.ts.
 *
 * Copied from raccoon-vtt's server/auth/displaySessions.ts at commit
 * d2768be0258d: `parseDisplayCode()` and `formatDisplayCode()`, renamed,
 * with the alphabet and the length the generator shares.
 */

export const INVITE_CODE_LENGTH = 10;

/** Crockford's alphabet: no I, L, O or U, so a code read off a phone survives being typed on another. */
export const INVITE_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const CANONICAL = /^[0-9A-HJKMNP-TV-Z]{10}$/;

/** The longest input `parseInviteCode()` reads. Anything longer is no code, whatever it holds. */
export const INVITE_CODE_INPUT_MAX = 40;

/**
 * The canonical code, or null when the input cannot be one. The page shows
 * it in groups ("K7QH 2MXA 4F"), so spaces and hyphens are ignored, and the
 * standard decoding applies: any case, I and L read as 1, O as 0.
 */
export function parseInviteCode(input: string): string | null {
  if (input.length > INVITE_CODE_INPUT_MAX) return null;
  const code = input.replace(/[\s-]/g, "").toUpperCase().replace(/[IL]/g, "1").replaceAll("O", "0");
  return CANONICAL.test(code) ? code : null;
}

/** "K7QH 2MXA 4F": groups of four, as the DM's screen shows it. */
export function formatInviteCode(code: string): string {
  return code.replace(/(.{4})(?=.)/g, "$1 ");
}
