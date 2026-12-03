import type { Campaign, Role } from "#shared/campaigns.ts";
import type { PageCounts } from "#shared/pages.ts";

/**
 * What the campaign shell knows of its campaign (docs/design/m2-campaigns.md,
 * section 5.5). It asks the server again on each move within the
 * campaign and when the tab is shown again, so a removed member's page
 * drops the campaign at their next tap and a new role redraws it. Answers
 * can arrive out of order, so each request has a number, and an answer
 * older than one already shown changes nothing: otherwise a slow answer
 * from before a removal could show the campaign again after it.
 *
 * A pure state and its steps, so the order of asks and answers can be
 * tested without a DOM.
 */

/**
 * The campaign and this account's role in it, with the index's counts of
 * the pages it can read, how many DMs the campaign has
 * (docs/design/m3-pages.md, sections 4 and 5.1), and how many only-me
 * pages the account owns here, the trash included, which Leave's words
 * name (section 5.11).
 */
export type Membership = { campaign: Campaign; role: Role; pageCounts: PageCounts; dmCount: number; onlyMePages: number };

export type CampaignView =
  | { status: "loading" }
  | { status: "ready"; membership: Membership }
  /** The server answered `404`: no such campaign, or not this account's. */
  | { status: "gone" }
  /** No answer could show the campaign, such as a lost connection before the first one. */
  | { status: "failed"; error: unknown };

export type LoadState = {
  /** The campaign the page is on. */
  id: string;
  /** The number of the newest request. */
  asked: number;
  /** The number of the newest request whose answer is shown, 0 for none. */
  shown: number;
  view: CampaignView;
};

export type Answer = { ok: Membership } | { gone: true } | { error: unknown };

/**
 * A new request for `id`, and its number. Another campaign starts from
 * loading and takes no answer to a request made before it, since one made
 * for this campaign on an earlier visit may be older than what that visit
 * showed. The same campaign keeps what it shows while the request is out.
 */
export function asked(state: LoadState | null, id: string): { state: LoadState; n: number } {
  const before = state?.asked ?? 0;
  const n = before + 1;
  if (!state || state.id !== id) return { state: { id, asked: n, shown: before, view: { status: "loading" } }, n };
  return { state: { ...state, asked: n }, n };
}

/**
 * The answer to request `n` for `id`. An answer for another campaign than
 * the page's, or older than the one shown, changes nothing. A failure
 * keeps a campaign already shown, since the page was right a moment ago
 * and the next move asks again, while `404` drops it at once.
 */
export function answered(state: LoadState, id: string, n: number, answer: Answer): LoadState {
  if (id !== state.id || n <= state.shown) return state;
  if ("ok" in answer) return { ...state, shown: n, view: { status: "ready", membership: answer.ok } };
  if ("gone" in answer) return { ...state, shown: n, view: { status: "gone" } };
  if (state.view.status === "ready") return { ...state, shown: n };
  return { ...state, shown: n, view: { status: "failed", error: answer.error } };
}
