import { afterCommit, type Queryable } from "../auth/tx.ts";
import { campaignState, deleteCampaign } from "./campaigns.ts";
import { memberIds, membershipChanged } from "./membership.ts";

/** How a deletion by name ended: the campaign deleted, no campaign to delete, or a name that is not the campaign's. */
export type NamedDeletion = "deleted" | "gone" | "name_mismatch";

/**
 * Deletes the campaign once `matches` takes its stored name as the one
 * typed (docs/design/m2-campaigns.md, section 5.1, D-261201-18): for a
 * DM's **Delete campaign**, `typedNameMatches()`, trimmed and NFC, exactly,
 * and for the admin command's `delete-campaign`, that or the escaped form
 * it printed. Both delete through here, so the two cannot drift apart. The
 * caller holds the campaign's lock, so the name compared and the members
 * read are what its last holder committed, and a campaign deleted or
 * renamed while the caller waited answers `gone` or `name_mismatch`. Once
 * the deletion commits, `logDeleted` writes its line and
 * `membershipChanged()` names every member, since each loses the campaign
 * at once. In the admin command's process nothing listens, so the server
 * learns of an owner's deletion at each member's next request, and in
 * milestone 5 at the 60-second recheck (Appendix G).
 */
export async function deleteNamedCampaign(tx: Queryable, campaignId: string, matches: (stored: string) => boolean, logDeleted: (campaignId: string) => void): Promise<NamedDeletion> {
  const state = await campaignState(tx, campaignId);
  if (!state) return "gone";
  if (!matches(state.name)) return "name_mismatch";
  const members = await memberIds(tx, state.id);
  await deleteCampaign(tx, state.id);
  afterCommit(tx, () => {
    logDeleted(state.id);
    membershipChanged(state.id, members);
  });
  return "deleted";
}
