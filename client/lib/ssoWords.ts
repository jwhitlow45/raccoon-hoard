import type { SensitiveChange, ServerConfig } from "#shared/accounts.ts";
import { commonWords } from "./accountWords.ts";
import { ApiError } from "./api.ts";
import type { TripFor } from "./ssoTrip.ts";

/**
 * The words of single sign-on's screens, from docs/design/sso.md, section
 * 9, in one place so each screen says a state the same way. Words that
 * send a person to a password, or to **Forgot password**, show only where
 * that works.
 */

export const SSO_WORDS = {
  orPassword: "or with a password",
  orCurrentPassword: "or with your current password",
  expired: "That took too long, or was started somewhere else. Try again.",
  linkCancelled: "Linking was cancelled.",
  confirmCancelled: "Nothing was confirmed.",
  cardTitle: "Single sign-on",
  unlinks: "Unlinking signs out your other devices.",
  onlyWayIn: "It's the only way into this account. Set a password to unlink it.",
  linkAnother: "To link another, ask whoever runs this server for a reset link.",
  unlinked: "Unlinked. Sign in with your password from now on.",
  alreadyLinked: "This account is already linked. Unlink it first.",
  noPassword: "This account has no password.",
  setOneFirst: "Set one with Forgot password first.",
  askForReset: "Ask whoever runs this server for a reset link.",
  confirmed: "Confirmed. Make this change within 5 minutes.",
  confirmAgain: "That confirmation ran out. Confirm again.",
  usePassword: "Use your current password.",
  haveAccount: "I already have an account",
  needsInvite: "To make a new one, ask whoever runs this server for an invite.",
  loading: "Checking how you sign in…",
  unread: "Can't tell how you sign in right now. Try again under Single sign-on.",
  noForgot: "If you can't sign in, ask whoever runs this server for a reset link.",
} as const;

export const signInWith = (name: string) => `Sign in with ${name}`;
/** What **Unlink** asks, under the line that says it signs the other devices out. */
export const unlinkQuestion = (name: string) => `Unlink ${name}? From then on you sign in with your password.`;

/** What `/sso` says while the server finishes the trip. */
export function finishingWords(what: TripFor, name: string): string {
  if (what.kind === "link") return `Linking ${name}…`;
  return what.kind === "confirm" ? `Confirming with ${name}…` : `Signing in with ${name}…`;
}

/** What `/sso` says once **Use another account** has begun a trip, which its person may have stopped on the way. */
export const onTheWay = (name: string) => `Going to ${name}… If its page doesn't open, try again.`;

/** What still works beside the provider for whoever reads a failure: their password, **Forgot password**, or neither. */
export type Ways = { password: boolean; forgot: boolean };

/** The words for a trip that failed, or never began. */
export function tripError(err: unknown, what: TripFor, name: string, ways: Ways): string {
  if (!(err instanceof ApiError)) return commonWords(err);
  const orPassword = ways.password && what.kind !== "link" ? ", or use your password." : ".";
  switch (err.code) {
    case "sso_cancelled":
      if (what.kind === "link") return SSO_WORDS.linkCancelled;
      return what.kind === "confirm" ? SSO_WORDS.confirmCancelled : `Signing in with ${name} was cancelled.`;
    case "sso_expired":
      return SSO_WORDS.expired;
    case "sso_failed":
      return `Signing in with ${name} didn't work. Try again${orPassword}`;
    case "sso_unavailable":
      return `${name} isn't answering. Try again soon${orPassword}`;
    case "sso_taken":
      return `${typeof err.detail.label === "string" ? err.detail.label : "That person"} is already linked to another account here. Sign in with ${name} to use that one.`;
    case "sso_linked":
      return SSO_WORDS.alreadyLinked;
    case "sso_not_linked":
      return `Link ${name} first.`;
    case "sso_wrong_person":
      return `That isn't the ${name} account linked here.`;
    case "sso_use_password":
      return SSO_WORDS.usePassword;
    case "sso_not_fresh":
      return `${name} didn't show a new sign-in. Try once more. If that fails too, ${wayAround(what, ways)}`;
    default:
      return commonWords(err);
  }
}

/** The way past a provider that never says when somebody signed in. A deletion is the owner's to make, in one step where a reset link takes the person four. */
function wayAround(what: TripFor, ways: Ways): string {
  if (ways.password) return "use your current password.";
  if (ways.forgot) return "set a password with Forgot password and use that.";
  return what.kind === "confirm" && what.change === "delete" ? "ask whoever runs this server to delete your account." : "ask whoever runs this server for a reset link.";
}

/** An address that an account here already has, which ends the question. */
export function takenWords(email: string, name: string, passwordLogin: boolean): string {
  return `An account here already uses ${email}. ${passwordLogin ? `Sign in with your password, then link ${name} in your account.` : SSO_WORDS.askForReset}`;
}

export const notVerifiedWords = (name: string) => `${name} didn't say that your email address is verified, so it can't be used for a new account. Whoever runs ${name} can change that.`;
export const nobodyWords = (label: string) => `No account here is linked to ${label}.`;
export const againWords = (label: string, name: string) => `Still ${label}. Sign out of ${name} in this browser, or wait a minute, then try again.`;
export const willUse = (email: string) => `It will use ${email}.`;
export const useAnother = (name: string) => `Use another ${name} account`;
export const orSignOutAt = (name: string) => `Or sign out at ${name} first.`;
/** At Sign in, for somebody who said they have an account already. */
export const signInToLink = (name: string) => `Sign in with your password, then link ${name} in your account.`;
/** In place of an invite, where anybody may sign up with a password. */
export const signUpToLink = (name: string) => `To make a new one, sign up with your email address, then link ${name} in your account.`;
export const LINK_BY_OWNER = `Already have an account here? ${SSO_WORDS.askForReset}`;

export const linkQuestion = (label: string) => `Link ${label} to this account?`;
export const someoneElse = (name: string) => `Someone else? Sign out at ${name} first.`;

export const linkOffer = (name: string, passwordLogin: boolean) =>
  passwordLogin ? `Sign in with ${name} instead of a password. Your password keeps working too.` : `You're signed in. Link ${name} now, since this browser is the only way into your account until you do.`;
export const linkedTo = (label: string, name: string) => `Linked to ${label} on ${name}.`;
export const linkedNow = (name: string) => `Linked. You can now sign in with ${name}.`;
export const staysLinked = (label: string, name: string) => `${label} on ${name} still opens this account. Unlink it under Single sign-on if you don't know it.`;
export const confirmWith = (name: string) => `Confirm it's you by signing in to ${name} again.`;

/** On Reset password, for a linked account. */
export const resetUnlinks = (name: string) => `This also unlinks ${name}. If you didn't link it, whoever did loses the account.`;
/** Above the provider's button, after **Sign out** of a linked account. */
export const stillAtProvider = (name: string) => `You may still be signed in to ${name}.`;

/** How an account proves it is its person's before a sensitive change (docs/design/sso.md, section 3.3). */
export type Proof =
  /** The current password alone. */
  | "password"
  /** Either the current password or a fresh sign-in at the provider. */
  | "either"
  | "provider"
  /** This browser holds a fresh sign-in for this change. */
  | "confirmed"
  /** Neither a password nor a link at this provider. */
  | "none"
  /** An account with no password, whose link the page has not read yet. */
  | "unknown";

/**
 * Which of them this account has now, by the server's own rule: a fresh
 * sign-in counts for an account with no password, or while passwords are
 * off. `sso` is what `GET /api/account/sso` said, or null before it did.
 */
export function proofFor(change: SensitiveChange, account: { hasPassword: boolean }, config: { sso: object | null; passwordLogin: boolean }, sso: { link: object | null; confirmed: SensitiveChange | null } | null): Proof {
  const alone = account.hasPassword ? "password" : "none";
  if (config.sso === null || (account.hasPassword && config.passwordLogin)) return alone;
  if (sso === null) return account.hasPassword ? "password" : "unknown";
  if (sso.confirmed === change) return "confirmed";
  if (sso.link === null) return alone;
  return account.hasPassword ? "either" : "provider";
}

/** Whether **Forgot password** gives a link here. */
export const canForgot = (config: { email: boolean; passwordLogin: boolean }) => config.email && config.passwordLogin;

/** Whether anybody may sign up here with an address and a password. */
export const signsUpByAddress = (config: { email: boolean; passwordLogin: boolean; signup: ServerConfig["signup"] }) => config.passwordLogin && config.email && config.signup === "open";

/** Whether somebody whose trip began on the page `from` has a password to use instead. Nobody on Sign up has one yet. */
export const hasPasswordInstead = (config: { passwordLogin: boolean }, from: string) => config.passwordLogin && !from.startsWith("/signup");

/** For an account with neither: "This account has no password. Set one with Forgot password first." */
export const noWayWords = (forgot: boolean) => `${SSO_WORDS.noPassword} ${forgot ? SSO_WORDS.setOneFirst : SSO_WORDS.askForReset}`;
