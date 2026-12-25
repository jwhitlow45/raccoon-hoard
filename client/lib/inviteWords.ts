import type { CampaignInvite, Role } from "#shared/campaigns.ts";
import { formatInviteCode } from "#shared/inviteCode.ts";
import { commonWords, inMinutes, slowedWords } from "./accountWords.ts";
import { ApiError } from "./api.ts";
import { roleWord } from "./campaignWords.ts";
import { DOT } from "./dot.ts";
import { reloadAccount, signedOut } from "./session.ts";

/**
 * The words of Day one's invite step, Members, the invite panel, the QR
 * sheet and the Join page, from docs/design/m2-campaigns.md, Appendix F,
 * in one place so each screen says a state the same way. Words Appendix F
 * leaves out are marked.
 */

export const INVITE_WORDS = {
  copied: "Copied.",
  unconfirmed: "Confirm your email address before you invite anyone.",
  roleLabel: "Join as",
  usesLabel: "How many people",
  daysLabel: "Works for",
  tooMany: "This campaign has 50 invites that still work. Revoke some first.",
  madeTooMany: "You've made a lot of invites today. Try again tomorrow.",
  revoked: "Revoked",
  gone: "No longer works",
  noInvites: "No invites are waiting.",
  noCode: "No code",
  byEmail: "Sent by email",
  codeLabel: "Invite code",
  codeHint: "The 10-character code your DM shows you.",
  checking: "Checking your invite…",
  codeGone: "That code doesn't work. Check it, or ask your DM for a new one.",
  checkCode: "Confirm you're a person to use a code.",
  closed: "This server isn't taking new accounts, so sign in with the account you have.",
  linkGone: "This invite no longer works. Ask your DM for a new one.",
  joinsSlowed: "Too many joins from your network. Try again in an hour.",
  campaignBusy: "A lot of people joined this campaign in the last hour. Try again later.",
  joinUnconfirmed: "Confirm your email address before you join.",
  lost: "Open the invite link again, or enter the code.",
  qrLabel: "QR code of the invite link",
  // Words Appendix F leaves out.
  joinTitle: "Join a campaign",
  panelTitle: "Invite people",
  liveTitle: "Invites that still work",
  membersTitle: "Members",
  moreChoices: "More invite choices",
  loadingMembers: "Loading the members…",
  loadingInvites: "Loading the invites…",
  anotherCode: "Enter another code",
  copyFailed: "Couldn't copy. Select the link and copy it yourself.",
  // Send by email (Appendix F), on a server with email.
  emailInviterLimit: "You've sent 20 invites by email today, the most this server allows. Try again tomorrow.",
  emailInviteeLimit: "That address has had 3 invites from this server today. Try again tomorrow.",
  // Words Appendix F leaves out.
  emailTitle: "Send by email",
  emailLabel: "Email",
} as const;

/** Send by email's hint, with the role the invite panel shows: "Sends an invite for one person, as a Player, good for 7 days." (Appendix F). */
export function emailHint(role: Role, days: number): string {
  return `Sends an invite for one person, as ${article(role)}, good for ${days} days.`;
}

/** "Invite sent to dana@example.com." */
export function emailSent(email: string): string {
  return `Invite sent to ${email}.`;
}

/**
 * The words for a refused invite email's `429`, by the budget it names,
 * with whether they belong under the address's field: the DM's own daily
 * count, the address's, or the server's for the hour (Appendix F). Null
 * for any other refusal.
 */
export function emailSlowedWords(err: ApiError): { text: string; field: boolean } | null {
  if (err.code !== "rate_limited") return null;
  switch (err.detail.limit) {
    case "mail:inviter":
      return { text: INVITE_WORDS.emailInviterLimit, field: false };
    case "mail:invitee":
      return { text: INVITE_WORDS.emailInviteeLimit, field: true };
    case "mail:campaign-invites":
      return { text: `This server has sent all the invite emails it can for now. Try again ${inMinutes(err.retryAfter)}.`, field: false };
    default:
      return null;
  }
}

/** What each role's invite lets its holder do, under "Join as" (Appendix F). */
export function roleHint(role: Role): string {
  switch (role) {
    case "player":
      return "Players read what you share with the party and write their own notes.";
    case "viewer":
      return "Viewers read what the party reads and write nothing.";
    case "dm":
      return "A DM reads and changes everything, your secrets included. A DM invite works for one person, as a link only.";
  }
}

/** "Dec 8", with the year when it is not this year's, in the browser's own language. */
export function dayWords(iso: string, now: Date = new Date(), locale?: string): string {
  const at = new Date(iso);
  const sameYear = at.getFullYear() === now.getFullYear();
  return at.toLocaleDateString(locale, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** "10:30 PM", or the day and the time when it is not today. */
export function timeWords(iso: string, now: Date = new Date(), locale?: string): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
  return at.toDateString() === now.toDateString() ? time : `${dayWords(iso, now, locale)}, ${time}`;
}

function people(n: number): string {
  return n === 1 ? "1 person" : `${n} people`;
}

const MINUTES_A_DAY = 24 * 60;

/**
 * Day one's label over a link, "Invite link, good for 7 days" (Appendix
 * F), by what is left of the invite, to the nearest minute. The hour before
 * a whole day reads as that day, so a new 7-day link says 7 days for its
 * first hour, even on a client clock a few minutes fast (D-261201-114).
 * Otherwise it says whole days, hours or minutes, rounded down, so one
 * near its end never reads much longer than it has.
 */
export function inviteLinkLabel(expiresAt: string, now: number = Date.now()): string {
  const minutes = Math.max(1, Math.round((Date.parse(expiresAt) - now) / 60_000));
  const days = Math.floor((minutes + 59) / MINUTES_A_DAY);
  const [n, unit] = days >= 1 ? [days, "day"] : minutes >= 60 ? [Math.floor(minutes / 60), "hour"] : [minutes, "minute"];
  return `Invite link, good for ${n} ${unit}${n === 1 ? "" : "s"}`;
}

/**
 * What the invite panel says under a new invite (Appendix F): "Anyone
 * with this link can join as a Player until Dec 8, up to 6 people, and
 * with the code for the next 24 hours. Copy them now: this is the only
 * time they show." A DM invite has no code, so its words name the link
 * alone, which Appendix F leaves out.
 */
export function madeWords(invite: Pick<CampaignInvite, "role" | "maxUses" | "expiresAt">, hasCode: boolean): string {
  const until = `until ${dayWords(invite.expiresAt)}, up to ${people(invite.maxUses)}`;
  if (!hasCode) return `Anyone with this link can join as ${article(invite.role)} ${until}. Copy it now: this is the only time it shows.`;
  return `Anyone with this link can join as ${article(invite.role)} ${until}, and with the code for the next 24 hours. Copy them now: this is the only time they show.`;
}

function article(role: Role): string {
  return role === "dm" ? "a DM" : `a ${roleWord(role)}`;
}

/** Day one's line under the link: "Or type this code at hoard.example.com/join within 24 hours: K7QH 2MXA 4F". */
export function codeLine(code: string, host: string = location.host): string {
  return `Or type this code at ${host}/join within 24 hours: ${formatInviteCode(code)}`;
}

/** A row of the invites that still work: "Player · 2 of 6 joined". */
export function inviteSummary(invite: Pick<CampaignInvite, "role" | "uses" | "maxUses">): string {
  return `${roleWord(invite.role)}${DOT}${invite.uses} of ${invite.maxUses} joined`;
}

/** "Until Dec 8 · made by Bree". */
export function inviteMadeBy(invite: Pick<CampaignInvite, "expiresAt" | "madeBy">): string {
  return `Until ${dayWords(invite.expiresAt)}${DOT}made by ${invite.madeBy}`;
}

/** "Code works until 10:30 PM", "No code", or "Sent by email". */
export function inviteCodeWords(invite: Pick<CampaignInvite, "codeExpiresAt" | "byEmail">): string {
  if (invite.byEmail) return INVITE_WORDS.byEmail;
  return invite.codeExpiresAt === null ? INVITE_WORDS.noCode : `Code works until ${timeWords(invite.codeExpiresAt)}`;
}

/** What follows a new code, "K7QH 2MXA 4F", in the line where the old one's words stood, which Appendix F leaves out: "shown only once", then what came of **Copy code**. */
export function newCodeSays(copied: "copied" | "failed" | null): string {
  return copied === null ? "shown only once" : copied === "copied" ? "copied" : "not copied, so write it down";
}

/** The name of an invite's bin, for whoever can't see whose line it ends: "Revoke Player invite, works until Dec 8". */
export function revokeLabel(invite: Pick<CampaignInvite, "role" | "expiresAt">): string {
  return `Revoke ${roleWord(invite.role)} invite, works until ${dayWords(invite.expiresAt)}`;
}

/** The preview: "Bree invited you to join as a Player." */
export function invitedWords(invitedBy: string, role: Role): string {
  return `${invitedBy} invited you to join as ${article(role)}.`;
}

/** "This invite works until Dec 8." */
export function untilWords(expiresAt: string): string {
  return `This invite works until ${dayWords(expiresAt)}.`;
}

/** "You're signed in as Bree (bree@example.com)." */
export function signedInAs(account: { displayName: string; email: string }): string {
  return `You're signed in as ${account.displayName} (${account.email}).`;
}

/** "You're already in Lanterns of Vel as a Player." */
export function alreadyIn(name: string, role: Role): string {
  return `You're already in ${name} as ${article(role)}.`;
}

/** "Scan to join Lanterns of Vel", above the QR code. */
export function scanWords(name: string): string {
  return `Scan to join ${name}`;
}

/** The server's number from a refusal's `max`, or `fallback`, the setting's default. */
function maxOf(err: ApiError, fallback: number): number {
  const max = err.detail.max;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : fallback;
}

/** "Lanterns of Vel has 50 members, the most this server allows." */
export function fullWords(name: string, err: ApiError): string {
  return `${name} has ${maxOf(err, 50)} members, the most this server allows.`;
}

/**
 * The words for a `429` at the Join page, by the budget it names: the
 * address's refused invites, the server's refused codes, the address's
 * joins or the campaign's.
 */
export function joinSlowedWords(err: ApiError): string {
  switch (err.detail.limit) {
    case "invite:site":
      return `This server has had too many wrong codes. Try again ${inMinutes(err.retryAfter)}, or ask your DM for the link.`;
    case "join:ip":
      return INVITE_WORDS.joinsSlowed;
    case "join:campaign":
      return INVITE_WORDS.campaignBusy;
    default:
      return slowedWords(err.retryAfter);
  }
}

/**
 * The words for a refused invite, or null when the shell shows what
 * changed instead: signed out, the campaign gone, archived, or this
 * account no longer its DM, each of which asks the shell again. An
 * unconfirmed address also asks again who the device is, since the tab's
 * copy of the account can be older than the server's, and the banner that
 * says to confirm then catches up.
 */
export function inviteRefusal(err: unknown, since: number, retry: () => void): string | null {
  if (!(err instanceof ApiError)) return commonWords(err);
  switch (err.code) {
    case "no_session":
      signedOut(since);
      return null;
    case "not_found":
    case "dm_only":
    case "campaign_archived":
      retry();
      return null;
    case "email_unconfirmed":
      void reloadAccount(since);
      return INVITE_WORDS.unconfirmed;
    case "too_many_invites":
      return INVITE_WORDS.tooMany;
    case "rate_limited":
      return err.detail.limit === "invites:new" ? INVITE_WORDS.madeTooMany : commonWords(err);
    default:
      return commonWords(err);
  }
}
