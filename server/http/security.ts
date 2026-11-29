import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import type { Config } from "../config.ts";

/**
 * HTTP hardening (docs/assurance-case.md, "Browser protections"): CSRF,
 * JSON-only bodies, and the security headers. Register it before any route.
 *
 * Copied from raccoon-vtt's server/http/security.ts at commit d2768be0,
 * without what serves RaccoonVTT alone: its image search hosts, its media,
 * Turnstile (which a later milestone adds) and the desktop app's local mode.
 */

/**
 * The Content-Security-Policy, exactly as the assurance case gives it. React
 * sets styles through the DOM style API, which `style-src` does not
 * restrict, so no 'unsafe-inline' is needed.
 *
 * `require-trusted-types-for 'script'` makes the browser refuse a string
 * handed to an HTML or script sink (innerHTML, a script's src), so text can
 * never become markup by accident. The scaffold's shell runs under it, and
 * the editor's milestone keeps it if the editor does too.
 */
export function contentSecurityPolicy(): string {
  return [
    "default-src 'self'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
  ].join("; ");
}

export function securityHeaders(config: Pick<Config, "production">): Record<string, string> {
  return {
    "content-security-policy": contentSecurityPolicy(),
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

export function registerSecurity(app: FastifyInstance, config: Pick<Config, "production" | "publicOrigin">): void {
  const headers = securityHeaders(config);

  // Set first, so any route can still override one for its own response.
  app.addHook("onRequest", async (req, reply) => {
    reply.headers(headers);
    if (!csrfAllowed(req, config.publicOrigin)) {
      return reply.code(403).send({ error: "cross_origin" satisfies ApiErrorCode });
    }
  });

  // JSON bodies must be application/json. Fastify also parses text/plain by
  // default, which is the one body type a cross-site HTML form can send
  // without a preflight, so that parser goes.
  app.removeContentTypeParser("text/plain");
}
