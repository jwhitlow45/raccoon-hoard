import { isPageType, type PageType } from "#shared/pageTypes.ts";
import { safeNext } from "#shared/safeNext.ts";
import { HOME, sectionAt, sectionOfType, type Section } from "./sections.ts";

/**
 * The app's few paths, so a regular expression does what a router library
 * would, as in RaccoonVTT (docs/design/m1-accounts.md, section 7, and
 * docs/design/m2-campaigns.md, section 5.1). A campaign's paths carry its
 * ID and never its name (D-261201-21).
 */
export type Route =
  /** Sign in, and the same-origin path to return to after it. */
  | { name: "signIn"; next: string }
  | { name: "signUp" }
  /** The pages an email link opens: Finish signing up, Reset password and Confirm email. */
  | { name: "welcome" }
  | { name: "reset" }
  | { name: "confirm" }
  | { name: "forgot" }
  /** Where the sign-in provider sends the browser back, to finish or to answer a question (docs/design/sso.md). */
  | { name: "sso" }
  /** Join, where a campaign invite's link opens, or its code is typed. */
  | { name: "join" }
  | { name: "account" }
  /** `/`, which opens the campaign this device opened last, or Your campaigns. */
  | { name: "home" }
  | { name: "campaigns" }
  | { name: "newCampaign" }
  /**
   * A campaign's Home at `/c/<id>`, one of its sections at
   * `/c/<id>/<section>`, or a page in it: **New page** at
   * `/c/<id>/pages/new`, its type from `?type=`, and a page at
   * `/c/<id>/pages/<pageId>`, whose section is its type's once it loads
   * (docs/design/m3-pages.md, section 5.9).
   */
  | { name: "campaign"; id: string; section: Section; page: PageRoute | null }
  /** Any other path, which goes on to `/`. */
  | { name: "unknown" };

/** New page, with the type it starts at, or one page by its ID. */
export type PageRoute = { kind: "new"; type: PageType | null } | { kind: "page"; id: string };

const CAMPAIGN_PATH = /^\/c\/([^/]+)(?:\/([^/]+))?$/;
const PAGE_PATH = /^\/c\/([^/]+)\/pages\/([^/]+)$/;

/** The routes a signed-out device sees as they are. Every other one shows Sign in first. */
const SIGNED_OUT = new Set<Route["name"]>(["signIn", "signUp", "welcome", "reset", "confirm", "forgot", "sso", "join"]);

export function parseRoute(pathname: string, search: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { name: "home" };
  if (path === "/signin") return { name: "signIn", next: safeNext(new URLSearchParams(search).get("next")) };
  if (path === "/signup") return { name: "signUp" };
  if (path === "/welcome") return { name: "welcome" };
  if (path === "/forgot") return { name: "forgot" };
  if (path === "/reset") return { name: "reset" };
  if (path === "/confirm") return { name: "confirm" };
  if (path === "/sso") return { name: "sso" };
  if (path === "/join") return { name: "join" };
  if (path === "/account") return { name: "account" };
  if (path === "/campaigns") return { name: "campaigns" };
  if (path === "/campaigns/new") return { name: "newCampaign" };
  const page = PAGE_PATH.exec(path);
  if (page?.[1] && page[2]) {
    if (page[2] !== "new") return { name: "campaign", id: decodeSegment(page[1]), section: HOME, page: { kind: "page", id: decodeSegment(page[2]) } };
    const type = new URLSearchParams(search).get("type");
    const known = type !== null && isPageType(type) ? type : null;
    return { name: "campaign", id: decodeSegment(page[1]), section: known ? sectionOfType(known) : HOME, page: { kind: "new", type: known } };
  }
  const campaign = CAMPAIGN_PATH.exec(path);
  if (campaign?.[1]) return { name: "campaign", id: decodeSegment(campaign[1]), section: sectionAt(campaign[2] ?? ""), page: null };
  return { name: "unknown" };
}

/** A path segment as the server reads it. A malformed escape stays as it is, and the server answers it as a campaign it cannot find. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A page's path, `/c/<id>/pages/<pageId>`. */
export function pagePath(campaignId: string, pageId: string): string {
  return `/c/${campaignId}/pages/${pageId}`;
}

/** New page's path, starting at `type` when one is given, as a type's list opens it. */
export function newPagePath(campaignId: string, type?: PageType): string {
  return `/c/${campaignId}/pages/new${type ? `?type=${type}` : ""}`;
}

/** Whether a route shows only to a signed-in device. Signed out, it shows Sign in instead. */
export function needsSession(route: Route): boolean {
  return !SIGNED_OUT.has(route.name);
}

/** Sign in, returning to `next` after it. Home needs no return path. */
export function signInPath(next: string): string {
  const path = safeNext(next);
  return path === "/" ? "/signin" : `/signin?next=${encodeURIComponent(path)}`;
}
