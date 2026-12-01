import { sessionGeneration } from "./session.ts";

/**
 * What Your campaigns says once this tab deletes a campaign
 * (docs/design/m2-campaigns.md, Appendix F): "Lanterns of Vel is
 * deleted.". Settings leaves the campaign's name here as it goes on to
 * Your campaigns, which says it once. It lives only in the tab's memory,
 * and a sign-in or sign-out since drops it, since it is about the account
 * that deleted it.
 */
let deleted: { name: string; since: number } | null = null;

export function campaignDeleted(name: string): void {
  deleted = { name, since: sessionGeneration() };
}

/** The name of the campaign this tab just deleted, while Your campaigns has not said so yet. */
export function deletedCampaign(): string | null {
  return deleted !== null && deleted.since === sessionGeneration() ? deleted.name : null;
}

/** Your campaigns has said it, so it never says it again. */
export function deletedCampaignShown(): void {
  deleted = null;
}
