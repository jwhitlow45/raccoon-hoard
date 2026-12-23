import { isToken } from "#core/server/tokens.ts";
import { mailSafeName, type Role } from "#shared/campaigns.ts";

/**
 * Every email the server sends, in the words of docs/design/m1-accounts.md,
 * Appendix B, and the campaign invite's of docs/design/m2-campaigns.md,
 * Appendix B. Each is plain text, builds its links from PUBLIC_ORIGIN and
 * never from a request's `Host` header, names the server's host and ends
 * by naming it again.
 *
 * None of them takes text a person typed, such as a note, but the
 * campaign invite, which takes the inviter's display name and the
 * campaign's name only when `mailSafeName()` passes each
 * (docs/design/m2-campaigns.md, section 6): a plain-text mail client turns
 * anything shaped like a URL into a link, so a name could otherwise become
 * one. Beside those names, the only values that reach an email are the
 * origin, a token, which is checked to be one, the sign-in provider's name
 * from the settings, and the campaign invite's role and days, which come
 * from the server's own lists.
 *
 * Each link sits on a line of its own, so a mail client that links URLs
 * never takes the punctuation after it into the link.
 */
export type EmailText = { subject: string; text: string };

/** A link to a page of the app, with a token in its fragment, which never reaches a server log or a Referer. */
function link(origin: string, path: string, fragment?: { name: string; token: string }): string {
  if (fragment && !isToken(fragment.token)) throw new Error("an email link takes a token from randomToken()");
  return `${origin}${path}${fragment ? `#${fragment.name}=${fragment.token}` : ""}`;
}

/** The host a reader knows the server by, with its port when the origin names one. */
function hostOf(origin: string): string {
  return new URL(origin).host;
}

/** Paragraphs, then the signature that names the server. */
function body(origin: string, paragraphs: string[]): string {
  return `${[...paragraphs, `Raccoon Hoard at ${hostOf(origin)}`].join("\n\n")}\n`;
}

export function signupEmail(origin: string, token: string): EmailText {
  return {
    subject: "Finish signing up for Raccoon Hoard",
    text: body(origin, [
      `Someone asked to sign up at ${hostOf(origin)} with this address. To finish, open this link within 24 hours:`,
      link(origin, "/welcome", { name: "token", token }),
      "If it wasn't you, ignore this email. No account is made until the link is opened.",
    ]),
  };
}

/** `unlinks` is the sign-in provider's name when the account is linked there, since the reset ends that (docs/design/sso.md, section 3.2). */
export function accountExistsEmail(origin: string, resetToken: string, unlinks: string | null = null): EmailText {
  return {
    subject: "You already have a Raccoon Hoard account",
    text: body(origin, [
      `Someone asked to sign up at ${hostOf(origin)} with this address, which already has an account. Sign in:`,
      link(origin, "/signin"),
      unlinks === null ? "Forgot your password? This link sets a new one within 30 minutes:" : `Forgot your password, or never set one? This link sets one within 30 minutes, and unlinks ${unlinks}:`,
      link(origin, "/reset", { name: "token", token: resetToken }),
      "If it wasn't you, ignore this email. Your account is unchanged.",
    ]),
  };
}

export function resetEmail(origin: string, token: string): EmailText {
  return {
    subject: "Reset your Raccoon Hoard password",
    text: body(origin, [
      "Open this link within 30 minutes to set a new password:",
      link(origin, "/reset", { name: "token", token }),
      "Every device is signed out when you do, and you then sign in with the new password. If you didn't ask, ignore this email.",
    ]),
  };
}

export function confirmEmail(origin: string, token: string): EmailText {
  return {
    subject: "Confirm your email for Raccoon Hoard",
    text: body(origin, ["Open this link within 24 hours and tap Confirm to confirm this address:", link(origin, "/confirm", { name: "token", token })]),
  };
}

/**
 * The email change link names its kind in its fragment, `#change=` where a
 * confirmation link has `#token=`, so Confirm email can say why a change
 * link no longer works before anything asks the server, which answers
 * every refused link alike (docs/design/m1-accounts.md, As built, commit
 * 10).
 */
export function emailChangeEmail(origin: string, token: string): EmailText {
  return {
    subject: "Confirm your new email for Raccoon Hoard",
    text: body(origin, [
      `Someone asked to move a Raccoon Hoard account at ${hostOf(origin)} to this address. Open this link and tap Confirm:`,
      link(origin, "/confirm", { name: "change", token }),
      "It works for 24 hours, while you stay signed in on the device that asked. If it wasn't you, ignore this email and nothing changes.",
    ]),
  };
}

export function addressTakenEmail(origin: string): EmailText {
  return {
    subject: "This address already has a Raccoon Hoard account",
    text: body(origin, [`Someone asked to move another account at ${hostOf(origin)} to this address, but it already has one, so nothing changed.`]),
  };
}

/**
 * How a person who did not make a change takes the account back. While
 * passwords are off, **Forgot password** sends nothing, so an email then
 * sends them to whoever runs the server (docs/design/sso.md, section 3.4).
 */
export type WayBack = "forgot" | "owner";

export function passwordChangedEmail(origin: string, way: WayBack): EmailText {
  const undo = way === "forgot" ? ["Every other device was signed out. If this wasn't you, reset your password:", link(origin, "/forgot")] : [`Every other device was signed out. If this wasn't you, ask whoever runs ${hostOf(origin)} for a reset link.`];
  return { subject: "Your Raccoon Hoard password was changed", text: body(origin, undo) };
}

/** The owner's link signs in the browser it is used in, so with passwords off one device stays. */
export function passwordResetEmail(origin: string, way: WayBack): EmailText {
  const undo = way === "forgot" ? ["Every device was signed out. If this wasn't you, reset it again:", link(origin, "/forgot")] : [`Every device but the one that reset it was signed out. If this wasn't you, ask whoever runs ${hostOf(origin)} for a new reset link.`];
  return { subject: "Your Raccoon Hoard password was reset", text: body(origin, undo) };
}

/** The account's name at the provider stays out: whoever linked it chose that text, and an email must not carry a link of theirs. */
export function ssoLinkedEmail(origin: string, way: WayBack, provider: string): EmailText {
  const linked = `It was linked to ${provider}, which can now open it.`;
  const undo = way === "forgot" ? [`${linked} If this wasn't you, reset your password, which also unlinks ${provider}:`, link(origin, "/forgot")] : [`${linked} If this wasn't you, ask whoever runs ${hostOf(origin)} for a reset link, which also unlinks ${provider}.`];
  return { subject: "Your Raccoon Hoard account has a new way to sign in", text: body(origin, undo) };
}

/** Only an account whose password signs it in is ever unlinked by its person, so its way back is always **Forgot password**. */
export function ssoUnlinkedEmail(origin: string, _way: WayBack, provider: string): EmailText {
  return {
    subject: "Your Raccoon Hoard account lost a way to sign in",
    text: body(origin, [`Signing in with ${provider} no longer opens it, and every other device was signed out. If this wasn't you, reset your password:`, link(origin, "/forgot")]),
  };
}

export function emailChangedEmail(origin: string): EmailText {
  return {
    subject: "Your Raccoon Hoard email was changed",
    text: body(origin, [
      `The account that used this address now uses another one, and every other device was signed out. If this wasn't you, contact the person who runs ${hostOf(origin)}.`,
    ]),
  };
}

/** The role as the campaign invite says it, in lowercase (docs/design/m2-campaigns.md, Appendix B). */
const ROLE_WITH_ARTICLE: Record<Role, string> = { dm: "a DM", player: "a player", viewer: "a viewer" };

/**
 * A DM's campaign invite (docs/design/m2-campaigns.md, section 6, Appendix
 * B, D-261201-14). It names the inviter and the campaign only when
 * `mailSafeName()` passes each, and says "Someone" or "a campaign" in its
 * place, so no name shaped like a link or a phone number reaches a mail
 * client that would make it one. Its subject holds no name. The same
 * email goes whether or not the address has an account.
 */
export function campaignInviteEmail(origin: string, invite: { inviter: string; campaign: string; role: Role; days: number; token: string }): EmailText {
  const inviter = mailSafeName(invite.inviter) ? invite.inviter : "Someone";
  const campaign = mailSafeName(invite.campaign) ? invite.campaign : "a campaign";
  return {
    subject: "You're invited to a campaign on Raccoon Hoard",
    text: body(origin, [
      `${inviter} invited you to join ${campaign} as ${ROLE_WITH_ARTICLE[invite.role]} on Raccoon Hoard at ${hostOf(origin)}. Open this link within ${invite.days} days to see the campaign and join it:`,
      link(origin, "/join", { name: "invite", token: invite.token }),
      "If you weren't expecting this, ignore this email.",
    ]),
  };
}

export function testEmail(origin: string): EmailText {
  return { subject: "Test email from Raccoon Hoard", text: body(origin, [`The SMTP settings on ${hostOf(origin)} work.`]) };
}
