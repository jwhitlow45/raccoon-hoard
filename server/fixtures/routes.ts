import diagnostics from "node:diagnostics_channel";
import type { FastifyInstance, RouteOptions } from "fastify";

/**
 * An app with every route it registers, heard from an `onRoute` hook that
 * Fastify's `fastify.initialization` diagnostics channel lets a test add
 * before `buildApp()` registers anything, so the list is what the app holds
 * and not what a test expects it to. `extra` runs on the new app before
 * anything else, as a route added by any module would.
 *
 * It hears every app that starts meanwhile, so build one at a time.
 */
export async function withRoutes(build: () => Promise<FastifyInstance>, extra?: (app: FastifyInstance) => void): Promise<{ app: FastifyInstance; routes: RouteOptions[] }> {
  const routes: RouteOptions[] = [];
  const listen = (message: unknown) => {
    const { fastify } = message as { fastify: FastifyInstance };
    fastify.addHook("onRoute", (route) => void routes.push(route));
    extra?.(fastify);
  };
  diagnostics.subscribe("fastify.initialization", listen);
  try {
    return { app: await build(), routes };
  } finally {
    diagnostics.unsubscribe("fastify.initialization", listen);
  }
}

/** The keys of some routes, as `METHOD /path`. */
export const keysOf = (routes: readonly RouteOptions[]): string[] => [...new Set(routes.flatMap((r) => (Array.isArray(r.method) ? r.method : [r.method]).map((m) => `${m} ${r.url}`)))];
