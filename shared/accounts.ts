import { z } from "zod";

/**
 * What the server and the client agree on about accounts
 * (docs/design/m1-accounts.md, sections 1 and 3): the answers' shapes, the
 * address rule and the request bodies, which the server checks and the
 * client checks before it sends.
 */

/** The sizes the interface draws at, in percent, as `users.ui_scale`'s check in db/schema.sql has them. */
export const LOOK_SCALES = [85, 100, 115, 130] as const;
export type LookScale = (typeof LOOK_SCALES)[number];

/** How the account's own devices draw the app (docs/design/m6-players.md, section 5.12): its size in percent, and the easy-read font. */
export type Look = { scale: LookScale; easyFont: boolean };

/** What a new account has, and what a device draws before it knows better. */
export const DEFAULT_LOOK: Look = { scale: 100, easyFont: false };

/** An account as its own sessions see it, from `GET /api/account`. */
export type Account = {
  id: string;
  /** Shown only to the account itself and to the person who runs the server. */
  email: string;
  displayName: string;
  /** Whether the address is confirmed. Null on a server without email, which asks nobody to confirm one. */
  emailConfirmed: boolean | null;
  /** Whether it has a password. An account made with the sign-in provider has none until it sets one (docs/design/sso.md). */
  hasPassword: boolean;
  look: Look;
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

/** What `GET /api/config` tells every page before it draws. */
export type ServerConfig = {
  /** The sign-up mode that applies, so a server without email never says `open`. */
  signup: SignupMode;
  /** Whether the server sends email. */
  email: boolean;
  /** Turnstile's site key when the server asks for the check, else null. */
  turnstileSiteKey: string | null;
  /** Whether the server adds an image from its address (IMAGE_FETCH, docs/design/m4b-images.md, section 5.5). */
  imageFetch: boolean;
  /**
   * The provider people sign in with, by the name its buttons give it, and whether a person with no invite may make an
   * account with it now, or null without single sign-on (docs/design/sso.md).
   */
  sso: { name: string; newAccounts: boolean } | null;
  /** Whether people sign in with a password too. Only a server with single sign-on turns it off. */
  passwordLogin: boolean;
};

/** The most bytes of UTF-8 a password field takes as sent, before anything else reads it (section 1). */
export const PASSWORD_FIELD_BYTES = 4_096;
/** The most code points a password has in its NFC form, the same for every password field. */
export const PASSWORD_MAX_CODE_POINTS = 128;
/** A display name's length in code points, once trimmed and normalized (section 4.6). */
export const DISPLAY_NAME_MAX = 40;

const utf8 = new TextEncoder();

/** Code points, not UTF-16 units, so an emoji counts as one. */
function codePoints(text: string): number {
  return [...text].length;
}

/** The fewest code points a new password has in its NFC form, the first of the rules in server/auth/passwords.ts. */
export const NEW_PASSWORD_MIN = 15;

/**
 * Whether a new password is too short by that rule, so a page can refuse
 * it before it sends anything, such as a password change, which checks the
 * current password first.
 */
export function newPasswordTooShort(text: string): boolean {
  return codePoints(text.normalize("NFC")) < NEW_PASSWORD_MIN;
}

// zod compiles its object checks with `new Function` unless told not to,
// and tests first whether it may. The app's pages refuse eval under their
// Content Security Policy and Trusted Types, so even that test is a
// violation in the console. Set before the schemas below are made, since
// each reads it once, when it is made.
z.config({ jitless: true });

/** An address in its one form (`normalizeEmail()`), or the field fails. */
export const Address = z
  .string()
  .max(1_024)
  .transform((text, ctx) => {
    const email = normalizeEmail(text);
    if (email === null) {
      ctx.addIssue({ code: "custom", message: "not an email address" });
      return z.NEVER;
    }
    return email;
  });

/**
 * Any password as sent, capped by its bytes so the NFC pass and the count
 * never run over a huge text. The text stays as typed: the hasher and the
 * rules normalize it themselves (server/auth/passwords.ts).
 */
const PasswordText = z.string().refine((text) => utf8.encode(text).length <= PASSWORD_FIELD_BYTES, "too many bytes");

/**
 * A password typed to prove who someone is, at sign-in or for a sensitive
 * change: 1 to 128 code points once normalized. A new password must have
 * 15 or more, so every password sign-up takes, sign-in takes too.
 */
const CurrentPassword = PasswordText.refine((text) => {
  const n = codePoints(text.normalize("NFC"));
  return n >= 1 && n <= PASSWORD_MAX_CODE_POINTS;
}, "1 to 128 characters");

/** A new password, whose rules answer with their own reason (`password_rejected`) rather than here. */
const NewPassword = PasswordText;

/**
 * Whether some code point of a name is one other members can see: a letter,
 * number, punctuation or symbol that is neither a default ignorable code
 * point nor U+2800 BRAILLE PATTERN BLANK. A letter test alone passes
 * U+3164 HANGUL FILLER, U+115F, U+FFA0 and U+2800, which draw as blank, and
 * a lone combining mark or a run of zero-width characters has no such code
 * point at all (D-261129-36, D-261201-23). Shared by display names here and
 * by campaign names.
 */
export function hasVisibleCharacter(text: string): boolean {
  for (const c of text) {
    if (c !== "\u2800" && /^[\p{L}\p{N}\p{P}\p{S}]$/u.test(c) && !/^\p{Default_Ignorable_Code_Point}$/u.test(c)) return true;
  }
  return false;
}

/**
 * 1 to 40 code points once trimmed and normalized, well formed, with no
 * control or format characters and at least one visible character
 * (section 4.6, D-261201-23, D-261201-99). A lone surrogate is refused
 * because node-postgres would store it in `text` as U+FFFD without a word.
 * Names already stored are not checked again: no fallback shows for them.
 */
export const DisplayName = z
  .string()
  .max(1_024)
  .transform((text) => text.normalize("NFC").trim())
  .refine((name) => {
    const n = codePoints(name);
    return n >= 1 && n <= DISPLAY_NAME_MAX && name.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(name) && hasVisibleCharacter(name);
  }, "1 to 40 characters");

/**
 * A sign-up invite as its link carries it. Its shape is checked by the
 * route, which answers a malformed one as it does an unknown one
 * (section 4.1), so here it is only bounded.
 */
const InviteToken = z.string().max(256);

const TurnstileToken = z.string().max(2_048).optional();

/**
 * A campaign invite a sign-up carries in place of a sign-up invite
 * (docs/design/m2-campaigns.md, sections 4 and 5.3): a link's token or a
 * code as typed. As with a sign-up invite, the route answers a malformed
 * one as it does an unknown one, `410 invite_gone`, so here each is only
 * bounded.
 */
const CampaignInviteFields = { campaignInvite: InviteToken.optional(), campaignCode: InviteToken.optional() };

/** How many invites of any kind a sign-up body carries. A sign-up link carries one at most. */
function invitesIn(body: { invite?: string; campaignInvite?: string; campaignCode?: string }): number {
  return [body.invite, body.campaignInvite, body.campaignCode].filter((value) => value !== undefined).length;
}

/** Whether a sign-up body carries a campaign invite, by link or by code. */
export function carriesCampaignInvite(body: { campaignInvite?: string; campaignCode?: string }): boolean {
  return body.campaignInvite !== undefined || body.campaignCode !== undefined;
}

export const SignInBody = z.object({ email: Address, password: CurrentPassword, turnstileToken: TurnstileToken });
export const InviteCheckBody = z.object({ invite: InviteToken });

/**
 * Sign-up on a server without email: exactly one invite, a sign-up invite
 * or a campaign invite, and with a campaign invite the campaign its
 * preview showed, so an invite for another campaign makes nothing.
 * `turnstileToken` is for a campaign invite's code, when the server's
 * count of wrong codes asks for one.
 */
export const InviteSignUpBody = z
  .object({
    invite: InviteToken.optional(),
    ...CampaignInviteFields,
    campaignId: z.string().max(64).optional(),
    email: Address,
    displayName: DisplayName,
    password: NewPassword,
    turnstileToken: TurnstileToken,
  })
  .refine((body) => invitesIn(body) === 1, { path: ["invite"], message: "one invite" })
  .refine((body) => (body.campaignId !== undefined) === carriesCampaignInvite(body), { path: ["campaignId"], message: "the campaign of a campaign invite" });

export const NameBody = z.object({ displayName: DisplayName });
export const LookBody = z.object({ scale: z.literal(LOOK_SCALES), easyFont: z.boolean() });
/**
 * The changes that ask who is there again. Each takes the current password,
 * or none when a fresh sign-in at the provider stands in for it
 * (docs/design/sso.md, section 3.3), which the server decides, so a missing
 * password is an invalid body only where nothing stands in.
 */
export const SENSITIVE_CHANGES = ["password", "email", "delete"] as const;
export type SensitiveChange = (typeof SENSITIVE_CHANGES)[number];
export const PasswordChangeBody = z.object({ password: CurrentPassword.optional(), newPassword: NewPassword });
export const EmailChangeBody = z.object({ password: CurrentPassword.optional(), email: Address });
export const DeleteAccountBody = z.object({ password: CurrentPassword.optional() });

/**
 * An email link's token as its link carries it. As with an invite, the
 * route checks its shape and answers a malformed one as it does an unknown
 * one (section 4.1), so here it is only bounded.
 */
const LinkToken = z.string().max(256);

/**
 * Which kind of link a page holds, as the check route reads it: each is
 * the purposes of the route that spends it (section 4.1), so a link passes
 * the check only on the page whose route would take it.
 */
export const LINK_KINDS = ["signup", "reset", "confirm"] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const SignUpBody = z
  .object({ email: Address, invite: InviteToken.optional(), ...CampaignInviteFields, turnstileToken: TurnstileToken })
  .refine((body) => invitesIn(body) <= 1, { path: ["invite"], message: "one invite at most" });
export const FinishSignUpBody = z.object({ token: LinkToken, displayName: DisplayName, password: NewPassword });
export const LinkCheckBody = z.object({ token: LinkToken, purpose: z.enum(LINK_KINDS) });
export const ForgotBody = z.object({ email: Address });
export const ResetBody = z.object({ token: LinkToken, password: NewPassword });
export const ConfirmBody = z.object({ token: LinkToken });

/** What the provider's return may hold, and the most of each. The callback hands these on, and the finish takes them. */
export const SSO_RETURNED = { code: 4_096, state: 128, iss: 512, error: 128 } as const;

/** `another` asks the provider to let the person choose an account there. A link takes the current password before the trip, and a confirm names the one change its sign-in is for. */
export const SsoStartBody = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sign_in"), another: z.boolean().default(false) }),
  z.object({ kind: z.literal("link"), password: CurrentPassword }),
  z.object({ kind: z.literal("confirm"), change: z.enum(SENSITIVE_CHANGES) }),
]);
export const UnlinkBody = z.object({ password: CurrentPassword });
export const SsoFinishBody = z.object({
  state: z.string().max(SSO_RETURNED.state).default(""),
  code: z.string().max(SSO_RETURNED.code).optional(),
  iss: z.string().max(SSO_RETURNED.iss).optional(),
  error: z.string().max(SSO_RETURNED.error).optional(),
});

/**
 * What the provider's return leads to. `ask_new` is a person nobody here is
 * linked to, whom the page asks what they want: `name` is a display name to
 * suggest, and `email` the address a new account would get, null when the
 * provider verified none, so none can be made. `ask_link` asks whether the
 * person at the provider is the one to link, whose `email` there is only
 * for reading. `confirm` is a fresh sign-in, which this browser may now use
 * for its change once.
 */
export type SsoFinished = { kind: "sign_in"; account: Account } | { kind: "confirm"; change: SensitiveChange } | { kind: "ask_new"; label: string; name: string; email: string | null } | { kind: "ask_link"; label: string; email: string | null };

/** The trip a question belongs to, by the `state` the provider's return carried, so an older tab's answer never answers a newer tab's question. */
const answered = { state: z.string().max(SSO_RETURNED.state) };

/**
 * The answer to the page's question. A new account takes an invite as
 * sign-up without email does, one at most, or none where the server lets
 * anyone make one.
 */
export const SsoAnswerBody = z.discriminatedUnion("answer", [
  z.object({ ...answered, answer: z.literal("cancel") }),
  z.object({ ...answered, answer: z.literal("link") }),
  z
    .object({
      ...answered,
      answer: z.literal("new"),
      displayName: DisplayName,
      invite: InviteToken.optional(),
      ...CampaignInviteFields,
      campaignId: z.string().max(64).optional(),
      turnstileToken: TurnstileToken,
    })
    .refine((body) => invitesIn(body) <= 1, { path: ["invite"], message: "one invite at most" })
    .refine((body) => (body.campaignId !== undefined) === carriesCampaignInvite(body), { path: ["campaignId"], message: "the campaign of a campaign invite" }),
]);

/** What a used answer gives. `campaignId` is the campaign a new account joined with its invite. */
export type SsoAnswered = { kind: "sign_in"; account: Account; campaignId?: string } | { kind: "link" };

/** `GET /api/account/sso`: whom the account is linked to at the provider, by the name the provider gives them, and the change this browser has a fresh sign-in for. */
export type AccountSso = { link: { label: string; linkedAt: string } | null; confirmed: SensitiveChange | null };

/** What **Sign out** answers for an account linked at the provider, whose own session goes on. For any other it answers `204`. */
export type SignedOut = { linked: true };

export type SignInInput = z.input<typeof SignInBody>;
export type InviteSignUpInput = z.input<typeof InviteSignUpBody>;
export type SignUpInput = z.input<typeof SignUpBody>;
export type FinishSignUpInput = z.input<typeof FinishSignUpBody>;
export type SsoStartInput = z.input<typeof SsoStartBody>;
export type SsoFinishInput = z.input<typeof SsoFinishBody>;
export type SsoAnswerInput = z.input<typeof SsoAnswerBody>;

/** What `POST /api/email-links/check` answers for a link that still works. */
export type LinkInfo = {
  /** The address the link went to, which it proves. */
  email: string;
  /** Whether a sign-up link carries an invite, a sign-up invite or a campaign invite. Always false for the other kinds. */
  invite: boolean;
  /** For a reset link, there and true when the account is linked to the sign-in provider, which the reset undoes. */
  linked?: true;
  /** For a sign-up link that carries a campaign invite, the campaign the account joins, so Finish signing up can name it. */
  campaign?: { id: string; name: string };
};

/**
 * What both sign-up routes that make an account answer: the account,
 * signed in, and for a sign-up from a campaign invite the campaign it
 * joined, which the page opens (docs/design/m2-campaigns.md, section 5.3).
 */
export type SignedUp = { account: Account; campaignId?: string };

/**
 * Which budget a `429 rate_limited` from sign-up or Forgot password spent,
 * so the page can say which. Each is the client address's, the server's or
 * the invite's own count, read before anything looks at the address typed,
 * so it says nothing about an account.
 */
export const SIGNUP_LIMITS = ["signup:ip", "signup:site", "mail:ip", "redeem:ip", "mail:invite"] as const;
export type SignupLimit = (typeof SIGNUP_LIMITS)[number];

/**
 * The budgets a `429 rate_limited` names: the sign-up ones above, and an
 * email change's `mail:account`, the account's own mail allowance
 * (D-261129-27), so the Account page can tell it from too many tries of
 * the current password. Only the account's own session reaches that
 * budget, so its name says nothing about any other account. An email
 * change also names `mail:dest`, the mail its new address has had from
 * email changes, and `mail:changes`, the server's, which both outcomes of
 * a change spend alike, so neither says whether the address has an
 * account (D-261129-43).
 */
export type NamedLimit = SignupLimit | "mail:account" | "mail:dest" | "mail:changes";

/** One of an account's live sessions, as **Signed-in devices** lists it (`GET /api/sessions`). */
export type SessionInfo = {
  id: string;
  /** A label such as "Safari on iPhone", never the user agent itself. */
  device: string;
  createdAt: string;
  lastUsedAt: string;
  /** Whether this is the session of the device asking. */
  current: boolean;
};
