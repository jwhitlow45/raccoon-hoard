import type { Role } from "#shared/campaigns.ts";
import { roleWord } from "./campaignWords.ts";
import { DOT } from "./dot.ts";
import { roleHint } from "./inviteWords.ts";

/**
 * The words of role changes, **Remove** and **Leave campaign**, from
 * docs/design/m2-campaigns.md, Appendix F, in one place so Members and
 * Settings say each state the same way. Words Appendix F leaves out are
 * marked. A display name is the member's own, so it can be anything a
 * name may be, and every sentence here reads with any of them.
 */

export const MEMBER_WORDS = {
  makeDm: "Make DM",
  changeRole: "Change role",
  remove: "Remove",
  // The last line of a member's list of roles, and what stands in their row's place for the role once they are out.
  removeFrom: "Remove from campaign",
  removed: "Removed",
  lastDm: "A campaign needs a DM. Make someone else a DM first.",
  leaveHint: "You lose access at once. To come back you need an invite that still works.",
  lastDmLeave: "You're the only DM. Pick who runs it next.",
  onlyMember: "You're the only member, so there's no one to hand it to. Delete the campaign instead.",
  leave: "Leave",
  handOver: "Make DM and leave",
  // Words Appendix F leaves out.
  leaveTitle: "Leave campaign",
  heirLabel: "Who runs it next",
  heirPlaceholder: "Pick a member",
  pickHeir: "Pick who runs it next.",
  membersChanged: "The campaign's members changed, so check them and try again.",
  selfFromDm: "You stop being a DM at once, and the invites you made stop working.",
  noLongerDm: "You're no longer a DM.",
  // docs/design/m3-pages.md, Appendix G.
  deletePrivatePages: "Delete my private pages here now",
  deleteNow: "Delete now",
  deleteForGood: "Delete for good",
} as const;

/** **Leave campaign**'s step: "Leave Lanterns of Vel? You lose access at once.", or for the last DM who runs it next. */
export function leaveWords(name: string, lastDm: boolean): string {
  return `Leave ${name}? ${lastDm ? MEMBER_WORDS.lastDmLeave : "You lose access at once."}`;
}

/** The name of a member's list of roles: "Role of Corin". Appendix F leaves it out. */
export function roleLabel(name: string): string {
  return `Role of ${name}`;
}

/** What a role may do, in one short line under its word in that list. */
export function roleSays(role: Role): string {
  return { player: "Reads what you share, writes their own notes.", viewer: "Reads what the party reads.", dm: "Reads and changes everything, secrets too." }[role];
}

/**
 * What the confirm step says before a role change (Appendix F): "Make
 * Corin a DM? A DM reads and changes everything in this campaign, your
 * secrets included, and can remove anyone." for a new DM, and "Corin stops
 * being a DM at once, and the invites Corin made stop working." for one
 * who stops. Appendix F leaves out a DM stepping down and a change between
 * Player and Viewer, which say what the new role reads, as the invite
 * panel's hints do.
 */
export function roleChangeWords(name: string, from: Role, to: Role, you: boolean): string {
  if (to === "dm") return `Make ${name} a DM? A DM reads and changes everything in this campaign, your secrets included, and can remove anyone.`;
  if (from === "dm") return you ? MEMBER_WORDS.selfFromDm : `${name} stops being a DM at once, and the invites ${name} made stop working.`;
  return `Make ${name} a ${roleWord(to)}? ${roleHint(to)}`;
}

/** The confirm step's action: **Make DM** for a new DM, else **Change role**. */
export function roleChangeAction(to: Role): string {
  return to === "dm" ? MEMBER_WORDS.makeDm : MEMBER_WORDS.changeRole;
}

/** "Corin is now a Player.", or "You're now a Player." for the account's own row, which Appendix F leaves out. */
export function roleDoneWords(name: string, role: Role, you: boolean): string {
  return you ? `You're now a ${roleWord(role)}.` : `${name} is now a ${roleWord(role)}.`;
}

/** "Remove Corin? Corin loses access to this campaign at once." */
export function removeWords(name: string): string {
  return `Remove ${name}? ${name} loses access to this campaign at once.`;
}

/**
 * What Remove's step adds about a removed member's only-me pages
 * (docs/design/m3-pages.md, section 5.11, Appendix G), never saying
 * whether they own any: "Any pages only Corin can read here are deleted 30
 * days after the removal, unless Corin rejoins. Until then Corin counts
 * toward the member limit."
 */
export function removePagesWords(name: string): string {
  return `Any pages only ${name} can read here are deleted 30 days after the removal, unless ${name} rejoins. Until then ${name} counts toward the member limit.`;
}

/**
 * What Leave's step says to anyone who owns only-me pages here (Appendix
 * G): "Your 12 private pages here are kept for 30 days, so they're there if
 * you come back. A DM can delete them sooner."
 */
export function leavePagesWords(count: number): string {
  if (count === 1) return "Your private page here is kept for 30 days, so it's there if you come back. A DM can delete it sooner.";
  return `Your ${count.toLocaleString("en-US")} private pages here are kept for 30 days, so they're there if you come back. A DM can delete them sooner.`;
}

/**
 * Members' words over the held seats, for a DM (Appendix G). Everyone who
 * leaves or is removed holds one, whether or not they kept a page private,
 * and a DM is never told who did (D-261202-30), so these words and the
 * step's say "anything". They name neither a seat nor a page, since what
 * a DM decides on is what the person kept and the room under the member
 * limit (D-261225-22), and they say that nobody listed can open the
 * campaign, which "counts" alone leaves open (WORDS-FABLE-13). One person,
 * which Appendix G leaves out, reads in the singular.
 */
export function heldSeatsWords(count: number): string {
  if (count === 1) return "This person left or was removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.";
  return "These people left or were removed in the last 30 days and can't open the campaign any more. Anything they kept private is deleted on the day shown. Until then they count toward the member limit.";
}

/** A held seat's row: "Corin · until Jan 1". */
export function heldSeatWords(name: string, until: string): string {
  return `${name}${DOT}until ${until}`;
}

/** **Delete now**'s step (D-261202-30): "Delete anything Corin kept private here? This can't be undone. Corin then no longer counts toward the member limit." */
export function freeSeatWords(name: string): string {
  return `Delete anything ${name} kept private here? This can't be undone. ${name} then no longer counts toward the member limit.`;
}

/** "Anything Corin kept private here is deleted." */
export function seatFreedWords(name: string): string {
  return `Anything ${name} kept private here is deleted.`;
}

/**
 * The box that ends the shared invites, by how many the invite list
 * shows: "Also end the 2 shared invites, so the group link stops working.
 * People who haven't joined yet will need a new one." One, and a count
 * not known yet because the list has not loaded, are left out of
 * Appendix F.
 */
export function endSharedWords(count: number | null): string {
  const which = count === null ? "the shared invites" : count === 1 ? "the shared invite" : `the ${count.toLocaleString("en-US")} shared invites`;
  return `Also end ${which}, so the group link stops working. People who haven't joined yet will need a new one.`;
}

/** Unticked: "Corin can come back through a shared invite that still works." */
export function keepSharedWords(name: string): string {
  return `${name} can come back through a shared invite that still works.`;
}

/** While the campaign has a live invite for one person: "If Corin holds an invite for one person that still works, such as an unused email invite, it still lets Corin in." */
export function onePersonWords(name: string): string {
  return `If ${name} holds an invite for one person that still works, such as an unused email invite, it still lets ${name} in.`;
}

/** "Corin is removed." */
export function removedWords(name: string): string {
  return `${name} is removed.`;
}

/** A member who left or was removed before the change reached them, which Appendix F leaves out: "Corin is no longer in this campaign." */
export function goneMemberWords(name: string): string {
  return `${name} is no longer in this campaign.`;
}

/** On Your campaigns once this tab leaves a campaign, which Appendix F leaves out: "You left Lanterns of Vel." */
export function leftWords(name: string): string {
  return `You left ${name}.`;
}
