import { deletedWords } from "./campaignWords.ts";
import { leftWords } from "./memberWords.ts";
import { sessionGeneration } from "./session.ts";

/**
 * What Your campaigns says once this tab deletes or leaves a campaign
 * (docs/design/m2-campaigns.md, Appendix F): "Lanterns of Vel is
 * deleted." or "You left Lanterns of Vel.". Settings leaves the words
 * here as it goes on to Your campaigns, which says them once. They live
 * only in the tab's memory, and a sign-in or sign-out since drops them,
 * since they are about the account that acted.
 */
let notice: { text: string; since: number } | null = null;

export function campaignDeleted(name: string): void {
  notice = { text: deletedWords(name), since: sessionGeneration() };
}

export function campaignLeft(name: string): void {
  notice = { text: leftWords(name), since: sessionGeneration() };
}

/** What Your campaigns says of the campaign this tab just deleted or left, while it has not said so yet. */
export function campaignNotice(): string | null {
  return notice !== null && notice.since === sessionGeneration() ? notice.text : null;
}

/** Your campaigns has said it, so it never says it again. */
export function campaignNoticeShown(): void {
  notice = null;
}
