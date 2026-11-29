import type { ApiError } from "./api.ts";

/**
 * The words of the account screens, from docs/design/m1-accounts.md,
 * Appendix F, in one place so each screen says a state the same way.
 */

export const WORDS = {
  busy: "The server is busy. Try again in a moment.",
  network: "Can't reach the server. Check your connection and try again.",
  wrongSignIn: "That email and password don't match. Check both and try again.",
  inviteGone: "This invite no longer works. Ask the person who sent it for a new one.",
  needsInvite: "You need an invite to sign up here.",
  closed: "This server isn't taking new accounts.",
  emailTaken: "That email already has an account.",
  // Words for a field the server refused as malformed, which Appendix F leaves out.
  badEmail: "Enter an email address, such as bree@example.com.",
  badName: "Use 1 to 40 characters.",
  noPassword: "Enter your password.",
  emailPrivate: "Only you and the person who runs this server see this",
  wrongPassword: "That isn't your current password.",
  reauthSlowed: "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or use Forgot password.",
  passwordChanged: "Password changed. Every other device is signed out.",
  deleteWarning: "This deletes your account and signs out every device. It can't be undone.",
  // Outcomes Appendix F leaves out.
  nameSaved: "Name saved.",
  othersSignedOut: "Every other device is signed out.",
} as const;

/** What a refused new password's reason says (Appendix F). */
export const PASSWORD_REASONS = {
  too_short: "Use at least 15 characters.",
  too_long: "Use at most 128 characters.",
  too_common: "That password is too common or too simple to guess. Pick another.",
  too_personal: "Don't use your email address or your name in your password.",
  breached: "That password has turned up in a data breach. Pick another.",
} as const;

/** The words for a `password_rejected` answer's reason. A reason this page does not know reads as too common, the closest. */
export function passwordWords(reason: unknown): string {
  return typeof reason === "string" && Object.hasOwn(PASSWORD_REASONS, reason) ? PASSWORD_REASONS[reason as keyof typeof PASSWORD_REASONS] : PASSWORD_REASONS.too_common;
}

/** "in 4 minutes", from a Retry-After in seconds, rounded up to whole minutes. */
export function inMinutes(seconds: number | null): string {
  const minutes = Math.max(1, Math.ceil((seconds ?? 60) / 60));
  return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** "Too many tries from your network. Try again in 4 minutes." */
export function slowedWords(seconds: number | null): string {
  return `Too many tries from your network. Try again ${inMinutes(seconds)}.`;
}

/** The words every screen shares: a full hashing queue, a lost connection, and anything else the server did not explain. */
export function commonWords(err: ApiError): string {
  if (err.code === "busy") return WORDS.busy;
  if (err.code === "network") return WORDS.network;
  return "Something went wrong. Try again in a moment.";
}
