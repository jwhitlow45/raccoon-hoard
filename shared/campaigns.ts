import { z } from "zod";
import { Address, hasVisibleCharacter } from "./accounts.ts";

/**
 * What the server and the client agree on about campaigns
 * (docs/design/m2-campaigns.md, sections 1 and 4): the name rule, the
 * request bodies and the answers' shapes. Importing shared/accounts.ts
 * first also sets zod's `jitless` mode before the schemas here are made.
 */

/** A member's role in a campaign. The role decides what they read and change. */
export const ROLES = ["dm", "player", "viewer"] as const;
export type Role = (typeof ROLES)[number];

/** The longest campaign name, in code points once trimmed and composed (section 1). */
export const CAMPAIGN_NAME_MAX = 80;

/** Why a campaign name is refused, so the New campaign page can say which (Appendix F). */
export type CampaignNameProblem = "empty" | "long" | "blank" | "characters";

/** Trimmed and composed, the form a name is checked and stored in. */
function composed(text: string): string {
  return text.normalize("NFC").trim();
}

/**
 * What is wrong with a campaign name once trimmed and composed, or null: 1
 * to 80 code points, well formed, with no control or format character and
 * at least one visible character (section 1, D-261201-23, D-261201-99). A
 * lone surrogate is refused, since node-postgres would store it in `text`
 * as U+FFFD without a word, and U+0000 fails the control rule.
 */
export function campaignNameProblem(text: string): CampaignNameProblem | null {
  const name = composed(text);
  const n = [...name].length;
  if (n === 0) return "empty";
  if (n > CAMPAIGN_NAME_MAX) return "long";
  // Before the character rule, so a name of zero-width characters alone reads as blank, which it looks.
  if (!hasVisibleCharacter(name)) return "blank";
  if (!name.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(name)) return "characters";
  return null;
}

/** A campaign name in the form it is stored in, or null when the rule refuses it. */
export function campaignName(text: string): string | null {
  return campaignNameProblem(text) === null ? composed(text) : null;
}

/** Digits a name sent in an email may hold, fewer than enough for a phone number a mail client would turn into a link. */
const MAIL_DIGITS_MAX = 4;

/**
 * Whether a display name or campaign name can go in a plain-text email as
 * it is (section 6, D-261201-14): letters, marks, digits, spaces and
 * `' ’ - & , ! ? ( )` only, and fewer than 5 digits in all, wherever they
 * sit. A plain-text mail client turns anything shaped like a URL into a
 * link, and some turn a phone number into one to call, so `(555) 555-0100`
 * fails while "Campaign 2026" passes. A name that fails is left out of the
 * email for "Someone" or "a campaign".
 */
export function mailSafeName(name: string): boolean {
  if (!/^[\p{L}\p{M}\p{Nd} '\u2019\-&,!?()]+$/u.test(name)) return false;
  return (name.match(/\p{Nd}/gu)?.length ?? 0) <= MAIL_DIGITS_MAX;
}

/**
 * A campaign name as a request sends it, composed and trimmed, or the
 * field fails, by the rule above. The cap on the text as sent keeps the
 * work before the rule small.
 */
const CampaignName = z
  .string()
  .max(1_024)
  .transform((text) => composed(text))
  .refine((name) => campaignNameProblem(name) === null, "1 to 80 characters, at least one of them visible");

/** `POST /api/campaigns`. */
export const NewCampaignBody = z.object({ name: CampaignName });

/** `POST /api/campaigns/:id/name`, by the same rule as a new campaign's name. */
export const RenameCampaignBody = z.object({ name: CampaignName });

/**
 * `DELETE /api/campaigns/:id`: the name as typed, which only has to match
 * the campaign's (`typedNameMatches()`), so no name rule refuses it first.
 * The cap keeps the work before the match small.
 */
export const DeleteCampaignBody = z.object({ name: z.string().max(1_024) });

/**
 * Whether a name typed to confirm a deletion is the campaign's: trimmed and
 * composed, then the same as the name as it is stored, exactly, so case
 * and every other character count (section 5.1, D-261201-18).
 */
export function typedNameMatches(typed: string, stored: string): boolean {
  return composed(typed) === stored;
}

/** A campaign in the account's list, `GET /api/campaigns`, by name with archived ones last. */
export type CampaignListing = { id: string; name: string; role: Role; archived: boolean };

/** One campaign as its members see it, `GET /api/campaigns/:id` and the answer that made it. */
export type Campaign = {
  id: string;
  name: string;
  /** ISO 8601. */
  createdAt: string;
  archived: boolean;
  memberCount: number;
};

/** A campaign the account is the only DM of, which **Delete account**'s `409 only_dm` names. */
export type OnlyDmCampaign = { id: string; name: string };

/**
 * The budgets a `429 rate_limited` from a campaign route names, so the
 * page can say which (section 7): the account's own daily counts of new
 * campaigns, of invites and codes and of invite emails, the client
 * address's refused invites and joins, the campaign's joins, the server's
 * refused codes and invite emails, and the invite emails to one address.
 * None counts anything of another account but `mail:invitee`, the
 * recipient's, which section 5.7 accepts. The `campaigns:new` answer and
 * a `409 campaign_limit` carry the server's number as `max`.
 */
export const CAMPAIGN_LIMITS = [
  "campaigns:new",
  "invites:new",
  "invite:ip",
  "invite:site",
  "join:ip",
  "join:campaign",
  "mail:inviter",
  "mail:invitee",
  "mail:campaign-invites",
] as const;
export type CampaignLimit = (typeof CAMPAIGN_LIMITS)[number];

/*
 * Invites and joining (docs/design/m2-campaigns.md, sections 4, 5.2 and
 * 5.3): the bounds a DM picks within, the bodies that carry an invite's
 * link token or code, and the answers' shapes.
 */

/** How many people one invite lets in. A DM invite works for one (D-261201-8), and the page starts at 6 (D-261201-9). */
export const INVITE_USES = { min: 1, max: 50, default: 6 } as const;
/** How many days an invite works. The page starts at 7. */
export const INVITE_DAYS = { min: 1, max: 30, default: 7 } as const;
/** How many hours a code works, or until its invite ends, whichever is first (D-261201-7). */
export const INVITE_CODE_HOURS = 24;
/** The invites that still work that one campaign may hold at once (D-261201-16). */
export const LIVE_INVITES_MAX = 50;
/** How many days an invite sent by email works. It is for one person, with no code (section 5.4, D-261201-13). */
export const EMAIL_INVITE_DAYS = 7;

/**
 * `POST /api/campaigns/:id/invites`: the role, how many people and for how
 * many days. A DM invite for more than one person fails as `uses`.
 */
export const NewInviteBody = z
  .object({
    role: z.enum(ROLES),
    uses: z.number().int().min(INVITE_USES.min).max(INVITE_USES.max),
    days: z.number().int().min(INVITE_DAYS.min).max(INVITE_DAYS.max),
  })
  .refine((body) => body.role !== "dm" || body.uses === 1, { path: ["uses"], message: "a DM invite works for one person" });
export type NewInviteInput = z.input<typeof NewInviteBody>;

/**
 * `POST /api/campaigns/:id/invites/email`: the address, in its one form,
 * and the role the invite form shows. The invite is for one person, for
 * 7 days, so neither is asked, and the server keeps no address
 * (D-261201-13).
 */
export const InviteByEmailBody = z.object({ email: Address, role: z.enum(ROLES) });
export type InviteByEmailInput = z.input<typeof InviteByEmailBody>;

/**
 * An invite as a request carries it: exactly one of `invite`, a link's
 * token, or `code`, as typed. Their shapes are checked by the route, which
 * answers a malformed one as it does an unknown one, `410 invite_gone`
 * (section 5.7), so here they are only bounded. Any other field, such as a
 * role, is never read.
 */
const InviteSecretFields = {
  invite: z.string().max(256).optional(),
  code: z.string().max(256).optional(),
  turnstileToken: z.string().max(2_048).optional(),
};

function exactlyOneSecret(body: { invite?: string; code?: string }): boolean {
  return (body.invite === undefined) !== (body.code === undefined);
}

/** `POST /api/campaign-invites/check`. */
export const InvitePreviewBody = z.object(InviteSecretFields).refine(exactlyOneSecret, { path: ["invite"], message: "an invite or a code" });
export type InvitePreviewInput = z.input<typeof InvitePreviewBody>;

/** `POST /api/campaign-invites/join`, with the campaign its preview showed, so an invite for another campaign joins nothing. */
export const JoinCampaignBody = z.object({ ...InviteSecretFields, campaignId: z.string().max(64) }).refine(exactlyOneSecret, { path: ["invite"], message: "an invite or a code" });
export type JoinCampaignInput = z.input<typeof JoinCampaignBody>;

/**
 * An invite that still works, as a DM's list shows it, never with its
 * link or code. `codeExpiresAt` is null once its code no longer works, and
 * for an invite that never had one. `madeBy` is its maker's display name.
 */
export type CampaignInvite = {
  id: string;
  role: Role;
  uses: number;
  maxUses: number;
  /** ISO 8601. */
  expiresAt: string;
  /** ISO 8601, or null. */
  codeExpiresAt: string | null;
  byEmail: boolean;
  madeBy: string;
};

/** A new invite, with its link and code, which this answer alone carries (D-261201-10). `code` is null for a DM invite. */
export type MadeInvite = { invite: CampaignInvite; link: string; code: string | null };

/**
 * What an invite shows before anyone joins with it: the campaign, the role
 * it grants, who made it and until when. `member` is the signed-in
 * account's role in that campaign, or null.
 */
export type InvitePreview = {
  campaign: { id: string; name: string };
  role: Role;
  invitedBy: string;
  /** ISO 8601. */
  expiresAt: string;
  member: Role | null;
};

/** One member as the campaign's member list shows them, DMs first, then by name. `you` marks the account asking. */
export type CampaignMember = { accountId: string; displayName: string; role: Role; you: boolean };

/**
 * A seat a member who left or was removed still holds, as Members shows a
 * DM (docs/design/m3-pages.md, section 5.11, D-261202-30): the departure's
 * own ID, new at each departure, the account's display name and when the
 * seat frees by itself (ISO 8601). Never a page or a count of pages.
 */
export type HeldSeat = { id: string; displayName: string; until: string };

/** `GET /api/campaigns/:id/members`: every member, and for a DM the held seats, oldest departure first, empty for anyone else. */
export type MembersAnswer = { members: CampaignMember[]; heldSeats: HeldSeat[] };

/*
 * Roles, removal and leaving (docs/design/m2-campaigns.md, sections 4 and
 * 5.5): a DM changes any member's role or removes any other member, and
 * any member leaves, the last DM handing the campaign to another member
 * as they go.
 */

/** `POST /api/campaigns/:id/members/:accountId/role`. */
export const ChangeRoleBody = z.object({ role: z.enum(ROLES) });
export type ChangeRoleInput = z.input<typeof ChangeRoleBody>;

/**
 * `DELETE /api/campaigns/:id/members/:accountId`. `endSharedInvites`, the
 * confirm step's box, starts ticked, so a body without it ends every
 * shared invite that still works (D-261201-101).
 */
export const RemoveMemberBody = z.object({ endSharedInvites: z.boolean().default(true) });
export type RemoveMemberInput = z.input<typeof RemoveMemberBody>;

/**
 * `POST /api/campaigns/:id/leave`. `handTo` is the member the last DM
 * makes a DM as they leave (D-261201-19). One that is no other member of
 * the campaign answers `400 invalid_hand_to`, so the field is only
 * bounded here. `deletePrivatePages`, Leave's box "Delete my private pages
 * here now", frees the leaver's seat once they are out, so the next purge
 * deletes their only-me pages here (docs/design/m3-pages.md, section 5.11,
 * D-261202-30).
 */
export const LeaveCampaignBody = z.object({ handTo: z.string().max(64).optional(), deletePrivatePages: z.boolean().optional() });
export type LeaveCampaignInput = z.input<typeof LeaveCampaignBody>;

/**
 * Whether an invite is shared, for more than one person, the kind
 * **Remove** ends unless its box is unticked (D-261201-101). A DM invite
 * and an email invite are always for one person, so they stay.
 */
export function sharedInvite(invite: Pick<CampaignInvite, "maxUses">): boolean {
  return invite.maxUses > 1;
}
