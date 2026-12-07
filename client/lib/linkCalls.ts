import type { LinkedFromAnswer, MatchAnswer, Page, PagePreview } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { createPage, getLinkedFrom, getPreview, matchPages } from "./api.ts";
import type { ScreenSession } from "./pageSession.ts";
import { readGeneration, viewerRead } from "./preview.ts";
import { sessionGeneration } from "./session.ts";

/*
 * The page screen's calls for links (docs/design/m3-pages.md, sections 5.7
 * and 5.8): the match route, a page made from the create row, previews and
 * Linked from. Each names the session the screen began under, as every
 * page request does (D-261202-34), so none goes out under another sign-in.
 * The reads go through the preview's read helper, so while the tab
 * previews they read as its viewer and an answer from before a switch is
 * dropped (docs/design/m4-audiences.md, section 5.4).
 */

export type LinkCalls = {
  campaignId: string;
  match: (q: string, types: readonly PageType[] | undefined, signal: AbortSignal) => Promise<MatchAnswer>;
  create: (type: PageType, title: string) => Promise<Page>;
  preview: (pageId: string) => Promise<PagePreview>;
  linkedFrom: (pageId: string) => Promise<LinkedFromAnswer>;
};

/** How long the client keeps a preview it read (section 5.8). */
export const PREVIEW_KEEP_MS = 60_000;

/** Previews read lately, by sign-in, read generation, campaign and page, each with when it was asked. A failed one is not kept. */
const previews = new Map<string, { at: number; answer: Promise<PagePreview> }>();

/**
 * A preview from the cache while it is under 60 seconds old, else asked
 * again. The key holds the sign-in, so another account never reads a
 * preview this one was sent, and the read generation, so a DM's card
 * never shows in a preview of the campaign, nor a preview's after it.
 */
export function keptPreview(key: string, ask: () => Promise<PagePreview>, now: number = Date.now()): Promise<PagePreview> {
  const kept = previews.get(key);
  if (kept !== undefined && now - kept.at < PREVIEW_KEEP_MS) return kept.answer;
  for (const [k, v] of previews) if (now - v.at >= PREVIEW_KEEP_MS) previews.delete(k);
  const answer = ask();
  previews.set(key, { at: now, answer });
  answer.catch(() => {
    if (previews.get(key)?.answer === answer) previews.delete(key);
  });
  return answer;
}

/**
 * The link calls of a page screen, under the screen's session. Each read
 * takes the preview's header and read generation as it is asked, before
 * the session binds, so they are the screen's (OPUS-2).
 */
export function linkCalls(session: ScreenSession, campaignId: string): LinkCalls {
  return {
    campaignId,
    match: (q, types, signal) => viewerRead(campaignId, (as) => session.run((id) => matchPages(id, campaignId, { q, ...(types === undefined ? {} : { types: [...types] }) }, signal, as))),
    create: (type, title) => session.run((id) => createPage(id, campaignId, { type, title })),
    preview: (pageId) => keptPreview(`${sessionGeneration()}:${readGeneration()}:${campaignId}:${pageId}`, () => viewerRead(campaignId, (as) => session.run((id) => getPreview(id, campaignId, pageId, as)))),
    linkedFrom: (pageId) => viewerRead(campaignId, (as) => session.run((id) => getLinkedFrom(id, campaignId, pageId, as))),
  };
}
