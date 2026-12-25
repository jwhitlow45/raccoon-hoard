import { ApiError } from "./api.ts";

/**
 * The words of the account screens, from docs/design/m1-accounts.md,
 * Appendix F, in one place so each screen says a state the same way.
 */

export const WORDS = {
  busy: "The server is busy. Try again in a moment.",
  network: "Can't reach the server. Check your connection and try again.",
  wrongSignIn: "That email and password don't match. Check both and try again.",
  // The Turnstile check, on Sign in and on open Sign up.
  checkSignIn: "Confirm you're a person to sign in with this address.",
  checkSignUp: "Confirm you're a person to sign up.",
  checkUnavailable: "The check that keeps out bots isn't answering. Try again in a minute.",
  inviteGone: "This invite no longer works. Ask the person who sent it for a new one.",
  needsInvite: "You need an invite to sign up here.",
  closed: "This server isn't taking new accounts.",
  emailTaken: "That email already has an account.",
  // Words for a field the server refused as malformed, which Appendix F leaves out.
  badEmail: "Enter an email address, such as bree@example.com.",
  badName: "Use 1 to 40 characters, at least one of them visible.",
  noPassword: "Enter your password.",
  emailPrivate: "Only you and the person who runs this server see this",
  wrongPassword: "That isn't your current password.",
  passwordChanged: "Password changed. Every other device is signed out.",
  // The first password of an account made with the sign-in provider, which m1's words leave out.
  passwordSet: "Password set. Every other device is signed out.",
  deleteWarning: "This deletes your account and signs out every device. This can't be undone.",
  deleteQuestion: "Delete your account? Your password confirms it.",
  /** Where the step's next line says what confirms it. */
  deleteAsk: "Delete your account?",
  // Outcomes Appendix F leaves out.
  nameSaved: "Name saved.",
  // The look (docs/design/m6-players.md, section 5.12 and Appendix C).
  lookNotSaved: "Not saved to your account.",
  lookSaved: "Saved to your account.",
  sizeOff: "This browser can't change the interface size. Update your browser, or iOS on an iPhone, to use it.",
  easyFontSample: "Atkinson Hyperlegible Next: letters that are easier to tell apart, such as Il1 and O0.",
  othersSignedOut: "Every other device is signed out.",
  deviceSignedOut: "Signed out",
  // Sign-up by email, Forgot password, Reset password, Confirm email and the confirm banner.
  signupsSlowed: "Too many sign-ups from your network today. Try again tomorrow.",
  serverFull: "This server has taken all the sign-ups it can today. Try again tomorrow.",
  mailSlowed: "Too many emails from your network. Try again in an hour.",
  inviteMailSlowed: "This invite has sent all the sign-up links it can today. Try again tomorrow, or ask the person who sent it.",
  signupLinkGone: "This link no longer works. Each link works once, for 24 hours.",
  askInviter: "Ask the person who invited you for a new invite.",
  forgotSent: "If an account uses that address, we sent a link. It works for 30 minutes.",
  noEmail: "This server can't send email. Ask the person who runs it to reset your password.",
  passwordSaved: "Password saved. Every device is signed out. Sign in with your new password.",
  // No lifetime, since the page cannot tell an emailed link from the admin command's, which lasts 24 hours.
  resetLinkGone: "This link no longer works. Each link works once, until it expires.",
  emailConfirmed: "Email confirmed.",
  confirmLinkGone: "This link no longer works. Each link works once, for 24 hours.",
  linkSent: "Check your email for the link.",
  linksSlowed: "You've asked for a lot of links. Try again in an hour.",
  // Email change, on the Account page and at Confirm email.
  sameEmail: "That's already your email address.",
  emailMoved: "Your account now uses this address.",
  moveTaken: "This address already has an account, so it can't be added to yours.",
  changeLinkGone: "This link no longer works. Each link works once, until it expires, and only while you stay signed in on the device that asked.",
  /** What the shut line **Password** says of an account that has none. */
  noPasswordYet: "Not set",
  // An email change on a server without email, made at once, which Appendix F leaves out.
  emailChanged: "Email changed. Every other device is signed out.",
  // Words Appendix F leaves out.
  checkingLink: "Checking your link…",
  unconfirmed: "Your email address isn't confirmed yet.",
  // Any page of passwords while the server takes none (docs/design/sso.md, section 9).
  passwordLoginOff: "Signing in with a password is turned off on this server.",
  // An answer the screen has no words of its own for, which Appendix F leaves out.
  failed: "Something went wrong. Try again in a moment.",
} as const;

/** Above Sign up's and Finish signing up's form for a campaign invite (docs/design/m2-campaigns.md, Appendix F): "Sign up to join Lanterns of Vel." */
export function signUpToJoinWords(name: string): string {
  return `Sign up to join ${name}.`;
}

/**
 * A campaign that filled up before the account was made, with the
 * server's number from the refusal's `max`, or 50, the setting's default:
 * "Lanterns of Vel has 50 members, the most this server allows, so no
 * account was made. Ask your DM."
 */
export function fullAtSignUpWords(name: string, err: ApiError): string {
  const max = err.detail.max;
  const n = typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : 50;
  return `${name} has ${n} members, the most this server allows, so no account was made. Ask your DM.`;
}

/**
 * **Delete account**'s refusal while the account is the only DM of
 * campaigns (docs/design/m2-campaigns.md, section 5.6, Appendix F): "You're
 * the only DM of Lanterns of Vel and The Long Road. Make another member a
 * DM of each, or delete it, before you delete your account." The campaigns
 * come back in order between the words, as given, so the page can make
 * each name a link to its campaign's Settings, where **Leave campaign**
 * hands it on and **Delete campaign** deletes it.
 */
export function onlyDmWords<T extends object>(campaigns: readonly T[]): (string | T)[] {
  const parts: (string | T)[] = ["You're the only DM of "];
  campaigns.forEach((campaign, i) => {
    if (i > 0) parts.push(i === campaigns.length - 1 ? " and " : ", ");
    parts.push(campaign);
  });
  parts.push(`. Make another member a DM of ${campaigns.length > 1 ? "each" : "it"}, or delete it, before you delete your account.`);
  return parts;
}

/**
 * A name split before its last character, as a person sees one: an emoji,
 * or a letter with its accent, stays whole. The only-DM words keep that
 * character and the comma or full stop after it on one line, since a name
 * with no space to break at can break anywhere, and broke before the mark
 * when its last line was full.
 */
export function splitLastCharacter(name: string): [string, string] {
  const characters = Array.from(new Intl.Segmenter().segment(name), (s) => s.segment);
  const last = characters.pop() ?? "";
  return [characters.join(""), last];
}

/** "Check your email at bree@example.com for the next step." */
export function signUpSent(email: string): string {
  return `Check your email at ${email} for the next step.`;
}

/** "Check your email at new@example.com to finish.", once an email change's link is on its way. */
export function changeSent(email: string): string {
  return `Check your email at ${email} to finish.`;
}

/**
 * "Signing out didn't finish, so this device is still signed in as
 * bree@example.com.", above a signed-in page when a sign-out failed with
 * a live session in the browser, which Appendix F leaves out.
 */
export function stillSignedIn(email: string): string {
  return `Signing out didn't finish, so this device is still signed in as ${email}.`;
}

/**
 * What Reset password says in place when the device that saved it is
 * signed in to another account, which stays signed in, so no Sign in page
 * follows. Appendix F leaves it out.
 */
export function passwordSavedElsewhere(saved: string, account: { displayName: string; email: string }): string {
  return `Password saved. Every device signed in as ${saved} is signed out. This device is still signed in as ${account.displayName} (${account.email}). To sign in as ${saved}, sign out first.`;
}

/**
 * What Reset password says while passwords are off to a device signed in to
 * another account, since that reset signs the device in.
 */
export function signOutToReset(email: string, account: { displayName: string; email: string }): string {
  return `You're signed in as ${account.displayName} (${account.email}). To reset the password of ${email}, sign out first.`;
}

/** "Waiting for you to confirm new@example.com", under the address while a change waits for its link. The shut line says it so, since a full stop after an address that fills its row would stand alone in the next. */
export function changeWaiting(email: string): string {
  return `Waiting for you to confirm ${email}`;
}

/** The words for a 429 from sign-up or Forgot password, by the budget it names. */
export function signUpSlowedWords(limit: unknown, seconds: number | null): string {
  if (limit === "signup:ip") return WORDS.signupsSlowed;
  if (limit === "signup:site") return WORDS.serverFull;
  if (limit === "mail:ip") return WORDS.mailSlowed;
  if (limit === "mail:invite") return WORDS.inviteMailSlowed;
  return slowedWords(seconds);
}

/**
 * The words for an email change's `429` that names a mail budget, and
 * where they go: the account's own allowance and the server's under the
 * form, the new address's under its field. Null for any other `429`,
 * which is too many tries of the current password.
 */
export function emailChangeSlowed(limit: unknown, seconds: number | null): { field: "newEmail" | null; text: string } | null {
  if (limit === "mail:account") return { field: null, text: WORDS.linksSlowed };
  if (limit === "mail:dest") return { field: "newEmail", text: `That address has had a lot of email from this server lately. Try again ${inMinutes(seconds)}.` };
  if (limit === "mail:changes") return { field: null, text: `This server has sent all the email change links it can for now. Try again ${inMinutes(seconds)}.` };
  return null;
}

/**
 * The slowed words for a sensitive change (Appendix F). Their way out is
 * Forgot password only where it sends a link, on a server with email and
 * with passwords on. Elsewhere the owner resets the password.
 */
export function reauthSlowedWords(forgot: boolean): string {
  const way = forgot ? "use Forgot password" : "ask the person who runs this server to reset your password";
  return `Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or ${way}.`;
}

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

/**
 * The words every screen shares, for any failure it has none of its own
 * for: a full hashing queue, a limit, and anything else. "Can't reach the
 * server" is only for a request that got no answer, since any answer, a
 * 429 or a 500 among them, means the server was reached.
 */
export function commonWords(err: unknown): string {
  if (!(err instanceof ApiError)) return WORDS.failed;
  if (err.code === "network") return WORDS.network;
  if (err.code === "busy") return WORDS.busy;
  if (err.code === "password_login_off") return WORDS.passwordLoginOff;
  if (err.status === 429) return slowedWords(err.retryAfter);
  return WORDS.failed;
}
