import fastifyStatic from "@fastify/static";
import type { FastifyInstance } from "fastify";
import type { ApiErrorCode } from "#shared/apiErrors.ts";

/**
 * The built SPA from `dist`, as raccoon-vtt's server/http/static.ts at
 * commit d2768be0 serves it.
 *
 * Client-side routes all load the same page. Paths under /api/ answer a JSON
 * 404 instead, and so do missing files under /assets/ and /fonts/, so a
 * stale script reference fails as a missing file rather than as a page read
 * as JavaScript.
 *
 * The build's files are served one route per file, found at boot. Files
 * whose names hold their content's hash are cached for good, since a new
 * build is a new name: the interface font (client/lib/interFont.ts) and
 * Vite's hashed scripts and styles. index.html keeps revalidating, since it
 * names the hashed files.
 */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/** A font file named for its hash, such as fonts/InterVariable-8a540aa8.woff2, by its path on disk. */
const FONT_FILE = /[/\\]fonts[/\\][^/\\]+-[0-9a-f]{8}\.woff2$/;

/** A build file Vite names for its hash, such as assets/index-Bt3UaMHt.js: 8 characters of base64url before the extension. */
const BUILD_FILE = /[/\\]assets[/\\][^/\\]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9.]+$/;

/** Paths that are never a page of the app. */
const NOT_PAGES = ["/api/", "/assets/", "/fonts/"];

export async function registerStatic(app: FastifyInstance, dist: string): Promise<void> {
  // @fastify/static adds its routes at the app's own level, so the hook
  // cannot be scoped to them. It marks only the routes added while the
  // plugin registers, one per file of the build, which the request limiter
  // exempts (server/auth/ratelimit.ts).
  let registering = true;
  app.addHook("onRoute", (route) => {
    if (registering) route.config = { ...route.config, staticFile: true };
  });
  await app.register(fastifyStatic, {
    root: dist,
    wildcard: false,
    setHeaders(reply, path) {
      if (FONT_FILE.test(path) || BUILD_FILE.test(path)) reply.header("cache-control", IMMUTABLE);
    },
  });
  registering = false;
  app.setNotFoundHandler((req, reply) => {
    if ((req.method === "GET" || req.method === "HEAD") && !NOT_PAGES.some((prefix) => req.url.startsWith(prefix))) {
      return reply.sendFile("index.html");
    }
    return reply.code(404).send({ error: "not_found" satisfies ApiErrorCode });
  });
}
