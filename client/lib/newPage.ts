import type { Role } from "#shared/campaigns.ts";
import { cleanTitle, pageTitleProblem, type Page } from "#shared/pages.ts";
import type { PageType } from "#shared/pageTypes.ts";
import { wellFormed } from "#shared/wellFormed.ts";
import type { FormError } from "../components/Form.tsx";
import { ApiError, createPage } from "./api.ts";
import type { ScreenSession } from "./pageSession.ts";
import { PAGE_WORDS, pageRefusal, titleProblemWords } from "./pageWords.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/*
 * Making a page from the client (docs/design/m3-pages.md, section 5.2),
 * the step New page and Day one share.
 */

/** Who may make a page: a DM or Player of an open campaign (docs/design/m3-pages.md, section 5.2). */
export function makesPages(role: Role, archived: boolean): role is "dm" | "player" {
  return role !== "viewer" && !archived;
}

/** The words for a page's name as typed, or null when it may be sent: pasted breaks made spaces, direction marks gone, then the title's rule. */
export function typedTitleProblem(typed: string): string | null {
  const problem = pageTitleProblem(cleanTitle(wellFormed(typed)));
  return problem === null ? null : titleProblemWords(problem);
}

/**
 * Makes a page of the writer's audience from a name and a type, the shared
 * step of New page and Day one (section 5.2): the name is checked before
 * it goes, offline says so without trying, and the server's refusals have
 * Appendix G's words. The new page, null with the words set, or "stopped"
 * when another sign-in took over, which stops the screen for good
 * (D-261202-34). `session` is the screen's, taken as it started
 * (M3B-ASTRA-19).
 */
export async function makePage(session: ScreenSession, campaignId: string, typed: string, type: PageType, fail: (error: FormError) => void, retry: () => void): Promise<Page | "stopped" | null> {
  const problem = typedTitleProblem(typed);
  if (problem !== null) {
    fail({ field: "title", text: problem });
    return null;
  }
  if (!navigator.onLine) {
    fail({ field: null, text: PAGE_WORDS.offline });
    return null;
  }
  const since = sessionGeneration();
  try {
    return await session.run((id) => createPage(id, campaignId, { type, title: cleanTitle(wellFormed(typed)) }));
  } catch (err) {
    if (err instanceof ApiError && err.code === "session_changed") return "stopped";
    if (err instanceof ApiError && err.code === "no_session") {
      signedOut(since);
      return null;
    }
    // A campaign gone, archived or a role narrowed since the page last asked: ask again, so the page redraws for it.
    if (err instanceof ApiError && (err.code === "not_found" || err.code === "read_only" || err.code === "campaign_archived")) retry();
    fail({ field: null, text: pageRefusal(err, { change: false }) });
    return null;
  }
}
