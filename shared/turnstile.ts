/**
 * What the server's Content Security Policy and the client's Turnstile
 * loader must agree on (docs/design/m1-accounts.md, section 6), so a
 * rename on one side fails the other's typecheck rather than every page.
 */

/** The one Trusted Types policy the app's pages may make, which sets Cloudflare's script URL and nothing else. */
export const TURNSTILE_POLICY = "hoard-turnstile";

/** The same-origin page the widget moves to when Cloudflare's script fails under Trusted Types (D-261129-26). */
export const TURNSTILE_WIDGET_PAGE = "/turnstile.html";
