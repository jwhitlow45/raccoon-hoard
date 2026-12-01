import { safeNext } from "#shared/safeNext.ts";
import { sectionAt, type Section } from "./sections.ts";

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
  /** Join, where a campaign invite's link opens, or its code is typed. */
  | { name: "join" }
  | { name: "account" }
  /** `/`, which opens the campaign this device opened last, or Your campaigns. */
  | { name: "home" }
  | { name: "campaigns" }
  | { name: "newCampaign" }
  /** A campaign's Home at `/c/<id>`, or one of its sections at `/c/<id>/<section>`. */
  | { name: "campaign"; id: string; section: Section }
  /** Any other path, which goes on to `/`. */
  | { name: "unknown" };

const CAMPAIGN_PATH = /^\/c\/([^/]+)(?:\/([^/]+))?$/;

/** The routes a signed-out device sees as they are. Every other one shows Sign in first. */
const SIGNED_OUT = new Set<Route["name"]>(["signIn", "signUp", "welcome", "reset", "confirm", "forgot", "join"]);

export function parseRoute(pathname: string, search: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/") return { name: "home" };
  if (path === "/signin") return { name: "signIn", next: safeNext(new URLSearchParams(search).get("next")) };
  if (path === "/signup") return { name: "signUp" };
  if (path === "/welcome") return { name: "welcome" };
  if (path === "/forgot") return { name: "forgot" };
  if (path === "/reset") return { name: "reset" };
  if (path === "/confirm") return { name: "confirm" };
  if (path === "/join") return { name: "join" };
  if (path === "/account") return { name: "account" };
  if (path === "/campaigns") return { name: "campaigns" };
  if (path === "/campaigns/new") return { name: "newCampaign" };
  const campaign = CAMPAIGN_PATH.exec(path);
  if (campaign?.[1]) return { name: "campaign", id: decodeSegment(campaign[1]), section: sectionAt(campaign[2] ?? "") };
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

/** Whether a route shows only to a signed-in device. Signed out, it shows Sign in instead. */
export function needsSession(route: Route): boolean {
  return !SIGNED_OUT.has(route.name);
}

/** Sign in, returning to `next` after it. Home needs no return path. */
export function signInPath(next: string): string {
  const path = safeNext(next);
  return path === "/" ? "/signin" : `/signin?next=${encodeURIComponent(path)}`;
}
