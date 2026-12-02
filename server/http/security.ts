import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import { TURNSTILE_POLICY, TURNSTILE_WIDGET_PAGE } from "#shared/turnstile.ts";
import { turnstileEnabled } from "../auth/turnstile.ts";
import type { Config } from "../config.ts";

/**
 * HTTP hardening (docs/assurance-case.md, "Browser protections"): CSRF,
 * JSON-only bodies, and the security headers. Register it before any route.
 *
 * Copied from raccoon-vtt's server/http/security.ts at commit d2768be0,
 * without what serves RaccoonVTT alone: its image search hosts, its media
 * and the desktop app's local mode.
 */

const TURNSTILE_ORIGIN = "https://challenges.cloudflare.com";

/** The Trusted Types policy prosemirror-view makes to parse pasted HTML (its `maybeWrapTrusted()`). */
export const PROSEMIRROR_POLICY = "ProseMirrorClipboard";

/**
 * The Content-Security-Policy, exactly as the assurance case gives it. React
 * sets styles through the DOM style API, which `style-src` does not
 * restrict, so no 'unsafe-inline' is needed.
 *
 * `require-trusted-types-for 'script'` makes the browser refuse a string
 * handed to an HTML or script sink (innerHTML, a script's src), so text can
 * never become markup by accident. The app and its editor run under it.
 * `trusted-types` names the only policies a script may make, each once:
 * ProseMirror's `ProseMirrorClipboard`, which passes pasted HTML into a
 * detached document that runs no script and loads nothing, so the editor's
 * schema can read it (docs/design/m3-pages.md, section 5.4, D-261202-13),
 * and with Turnstile, `hoard-turnstile`. No other name, a permissive
 * `default` one included, can be made, and neither can a second policy of
 * the same name, so the bundle holds one copy of prosemirror-view.
 *
 * With Turnstile configured, Cloudflare's script and its iframe come in, as
 * RaccoonVTT lets them in, and nothing else: the widget's own requests run
 * inside that iframe, under Cloudflare's policy. The loader sets the
 * script's URL through the Trusted Types policy `hoard-turnstile`, which
 * allows that URL alone (client/components/Turnstile.tsx). `'self'`
 * in `frame-src` is for the widget page, where the widget moves if
 * Cloudflare's script ever fails under Trusted Types (D-261129-26). Frames
 * otherwise fall back to `default-src 'self'`, so the two are listed
 * together.
 */
export function contentSecurityPolicy(turnstile = false): string {
  return [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    turnstile ? `script-src 'self' ${TURNSTILE_ORIGIN}` : "script-src 'self'",
    "style-src 'self'",
    ...(turnstile ? [`frame-src 'self' ${TURNSTILE_ORIGIN}`] : []),
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    turnstile ? `trusted-types ${TURNSTILE_POLICY} ${PROSEMIRROR_POLICY}` : `trusted-types ${PROSEMIRROR_POLICY}`,
  ].join("; ");
}

/**
 * The widget page's own policy (D-261129-26): Cloudflare's script and
 * frame, without Trusted Types, which is the reason the page exists, and
 * framed only by this origin's own pages. It holds no account data and
 * runs only its own script, which reads the site key and posts the
 * widget's token to this origin alone (client/turnstileFrame.ts).
 */
export function widgetPagePolicy(): string {
  return [
    "default-src 'self'",
    "img-src 'self'",
    "connect-src 'self'",
    `script-src 'self' ${TURNSTILE_ORIGIN}`,
    "style-src 'self'",
    `frame-src ${TURNSTILE_ORIGIN}`,
    "frame-ancestors 'self'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function securityHeaders(config: Pick<Config, "production" | "TURNSTILE_SECRET">): Record<string, string> {
  return {
    "content-security-policy": contentSecurityPolicy(turnstileEnabled(config)),
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    // Only over https. Sent from http://localhost it would pin a developer's
    // browser to https for a year on a host that has none.
    ...(config.production ? { "strict-transport-security": "max-age=31536000" } : {}),
  };
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Whether a state-changing request provably comes from our own pages. Every
 * browser the app supports sends Sec-Fetch-Site over https, and only a
 * same-origin fetch says `same-origin`. A client that omits it, as every
 * browser does over plain HTTP, must instead present the exact public
 * origin, never `null`. SameSite=Strict will keep the session cookie off
 * cross-site requests too, so this is the second lock on the same door.
 */
export function csrfAllowed(req: Pick<FastifyRequest, "method" | "headers">, origin: string): boolean {
  if (SAFE_METHODS.has(req.method)) return true;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined) return site === "same-origin";
  return req.headers.origin === origin;
}

export function registerSecurity(app: FastifyInstance, config: Pick<Config, "production" | "publicOrigin" | "TURNSTILE_SECRET">): void {
  const headers = securityHeaders(config);
  // Without Turnstile the widget page gets the app's own policy, under
  // which it can load nothing from Cloudflare.
  const widgetHeaders = turnstileEnabled(config) ? { ...headers, "content-security-policy": widgetPagePolicy() } : headers;

  // Set first, so any route can still override one for its own response.
  // The widget page is told apart by its route, a file of the build, so
  // no query or encoding of its path reaches its policy.
  app.addHook("onRequest", async (req, reply) => {
    reply.headers(req.routeOptions.url === TURNSTILE_WIDGET_PAGE ? widgetHeaders : headers);
    if (!csrfAllowed(req, config.publicOrigin)) {
      return reply.code(403).send({ error: "cross_origin" satisfies ApiErrorCode });
    }
  });

  // JSON bodies must be application/json. Fastify also parses text/plain by
  // default, which is the one body type a cross-site HTML form can send
  // without a preflight, so that parser goes.
  app.removeContentTypeParser("text/plain");
}
