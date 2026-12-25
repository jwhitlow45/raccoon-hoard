import type { CampaignNameProblem, OnlyDmCampaign, Role } from "#shared/campaigns.ts";
import { ApiError } from "./api.ts";

/**
 * The words of the campaign screens, from docs/design/m2-campaigns.md,
 * Appendix F, in one place so each screen says a state the same way.
 */

export const CAMPAIGN_WORDS = {
  empty: "You're not in a campaign yet. Start one, or open the invite link your DM sent you.",
  archived: "Archived",
  nameHint: "You can change it later.",
  gone: "This campaign isn't available to you. A DM may have removed you, or deleted it.",
  nothingShared: "Nothing is shared yet.",
  /** The same in an archived campaign, where nothing will be. */
  nothingSharedArchived: "Nothing is shared.",
  unconfirmed: "Confirm your email address before you start a campaign.",
  archivedBanner: "This campaign is archived, so it's read only for everyone.",
  archivedOthers: "A DM can reopen it.",
  inviteArchived: "Reopen the campaign to invite people.",
  nameSaved: "Name saved.",
  archiveHint: "Everyone can still read it, and nobody can change it until a DM reopens it.",
  reopened: "Campaign reopened.",
  confirmName: "Type the campaign's name to confirm",
  wrongName: "That isn't the campaign's name.",
  // Words Appendix F leaves out.
  loadingCampaigns: "Loading your campaigns…",
  loadingCampaign: "Loading the campaign…",
  archiveDone: "Campaign archived.",
  renameArchived: "Reopen the campaign to rename it.",
  // A DM's Home once its two steps are done (D-261225-23).
  lastChanged: "Last changed",
  noPages: "This campaign has no pages.",
  settingsNotDm: "Only a DM can rename, archive or delete this campaign.",
} as const;

/** **Delete campaign**'s step: "Delete Lanterns of Vel for everyone?" */
export function deleteCampaignQuestion(name: string): string {
  return `Delete ${name} for everyone?`;
}

/** "This deletes Lanterns of Vel for everyone, with everything in it. This can't be undone." */
export function deleteWarning(name: string): string {
  return `This deletes ${name} for everyone, with everything in it. This can't be undone.`;
}

/** On Your campaigns once a campaign is deleted: "Lanterns of Vel is deleted." */
export function deletedWords(name: string): string {
  return `${name} is deleted.`;
}

/** "DM", "Player" or "Viewer", as a row of Your campaigns shows a role. */
export function roleWord(role: Role): string {
  return role === "dm" ? "DM" : role === "player" ? "Player" : "Viewer";
}

/** What a Player's or Viewer's Home says their role reads and where that is, until milestone 6 builds the homes: in the index beside the page, or on a phone (`narrow`) in the one Menu opens. `adds` says whether the reader can add pages here, which nobody can in an archived campaign or a preview. */
export function memberHomeWords(role: Exclude<Role, "dm">, { narrow, adds, dmCount }: { narrow: boolean; adds: boolean; dmCount: number }): string {
  const where = `in the sections ${narrow ? "under Menu" : "on the left"}`;
  if (role === "viewer") return `You're a Viewer, so you read what the party reads. It's ${where}.`;
  return `You're a Player. What your ${dmsShare(dmCount)} with you is ${where}.${adds ? " You can write pages of your own there too, and only you see them." : ""}`;
}

/** Under the index, for whoever can add pages: what fills the sections that are empty. */
export function emptySectionsWords(role: Role, dmCount: number): string {
  if (role === "dm") return "Empty sections fill in as you add pages. Nothing to set up first.";
  return `Empty sections fill in as your ${dmsShare(dmCount)} pages or you add your own.`;
}

const dmsShare = (dmCount: number): string => (dmCount > 1 ? "DMs share" : "DM shares");

/** What New campaign says of a name it refuses before sending it. */
export function nameProblemWords(problem: CampaignNameProblem): string {
  switch (problem) {
    case "empty":
      return "Give your campaign a name.";
    case "long":
      return "Use at most 80 characters.";
    case "blank":
      return "Use at least one letter, number or symbol.";
    // Appendix F leaves out a name with a control or zero-width character beside visible ones.
    case "characters":
      return "Use letters, numbers, spaces, punctuation and symbols only.";
  }
}

/** The server's number from a refusal's `max`, or `fallback`, the setting's default, when an answer carries none. */
function maxOf(err: ApiError, fallback: number): number {
  const max = err.detail.max;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : fallback;
}

/** "You're a DM of 20 campaigns, the most this server allows. Delete one you no longer need first." */
export function campaignLimitWords(err: ApiError): string {
  return `You're a DM of ${maxOf(err, 20)} campaigns, the most this server allows. Delete one you no longer need first.`;
}

/** "You've started 5 campaigns today, the most this server allows. Try again tomorrow." */
export function newCampaignsSpentWords(err: ApiError): string {
  return `You've started ${maxOf(err, 5)} campaigns today, the most this server allows. Try again tomorrow.`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * The campaigns a `409 only_dm` names, which **Delete account**'s words
 * link to, or null for any other refusal. Only well formed entries are
 * kept, since they become links, and a refusal that names none is no list
 * at all, so the page shows the shared words rather than a sentence with
 * no campaign in it.
 */
export function onlyDmCampaignsOf(err: unknown): OnlyDmCampaign[] | null {
  if (!(err instanceof ApiError) || err.code !== "only_dm" || !Array.isArray(err.detail.campaigns)) return null;
  const campaigns = err.detail.campaigns.filter((c: unknown): c is OnlyDmCampaign => {
    const entry = c as Partial<Record<keyof OnlyDmCampaign, unknown>> | null;
    return typeof entry?.id === "string" && UUID.test(entry.id) && typeof entry.name === "string";
  });
  return campaigns.length > 0 ? campaigns : null;
}

/**
 * When a campaign was made, after "D&D 2024 rules ·": "created today",
 * or the day, with the year when it is not this year's, in the browser's
 * own language.
 */
export function createdWords(createdAt: string, now: Date = new Date(), locale?: string): string {
  const made = new Date(createdAt);
  if (Number.isNaN(made.getTime())) return "created";
  if (made.toDateString() === now.toDateString()) return "created today";
  const sameYear = made.getFullYear() === now.getFullYear();
  return `created ${made.toLocaleDateString(locale, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })}`;
}

/** "3 people have joined", on Home once somebody has. `n` leaves out the DM who reads it. */
export function joinedWords(n: number): string {
  return n === 1 ? "1 person has joined" : `${n.toLocaleString("en-US")} people have joined`;
}

/** "Just you so far" or "4 members", under the campaign's name in the index. */
export function memberCountWords(n: number): string {
  return n <= 1 ? "Just you so far" : `${n.toLocaleString("en-US")} members`;
}

/**
 * A campaign's crest: up to two initials from its name's words, leaving
 * out "the", "a", "an" and "of". A word may start with any letter or
 * digit, so a name in another script has initials too, and a name with no
 * such word takes its first character.
 */
export function initials(name: string): string {
  const words = name.split(/\s+/).filter((w) => /^[\p{L}\p{N}]/u.test(w) && !/^(the|a|an|of)$/i.test(w));
  const first = (w: string) => [...w][0]?.toUpperCase() ?? "";
  return words.length > 0 ? words.slice(0, 2).map(first).join("") : first(name.trim());
}
