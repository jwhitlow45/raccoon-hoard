import { z } from "zod";
import { hasVisibleCharacter } from "./accounts.ts";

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
 * The budget a `429 rate_limited` from `POST /api/campaigns` names, the
 * account's own daily count, so the page can say so. Its answer and a
 * `409 campaign_limit` carry the server's number as `max`.
 */
export const CAMPAIGN_LIMITS = ["campaigns:new"] as const;
export type CampaignLimit = (typeof CAMPAIGN_LIMITS)[number];
