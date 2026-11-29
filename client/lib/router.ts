import { safeNext } from "#shared/safeNext.ts";
import { sectionAt, type Section } from "./sections.ts";

/**
 * The app's few paths, so a regular expression does what a router library
 * would, as in RaccoonVTT (docs/design/m1-accounts.md, section 7). Every
 * path that is not a page of its own is the campaign's, which names its
 * section.
 */
export type Route =
  /** Sign in, and the same-origin path to return to after it. */
  | { name: "signIn"; next: string }
  | { name: "signUp" }
  | { name: "account" }
  | { name: "campaign"; section: Section };

export function parseRoute(pathname: string, search: string): Route {
  const path = pathname.replace(/\/+$/, "") || "/";
  if (path === "/signin") return { name: "signIn", next: safeNext(new URLSearchParams(search).get("next")) };
  if (path === "/signup") return { name: "signUp" };
  if (path === "/account") return { name: "account" };
  return { name: "campaign", section: sectionAt(pathname) };
}

/** Whether a route shows only to a signed-in device. Signed out, it shows Sign in instead. */
export function needsSession(route: Route): boolean {
  return route.name === "account" || route.name === "campaign";
}

/** Sign in, returning to `next` after it. Home needs no return path. */
export function signInPath(next: string): string {
  const path = safeNext(next);
  return path === "/" ? "/signin" : `/signin?next=${encodeURIComponent(path)}`;
}
