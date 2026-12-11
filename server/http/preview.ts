import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Role } from "#shared/campaigns.ts";
import { IMAGE_PREVIEW_QUERY } from "#shared/images.ts";
import { PREVIEW_HEADER, PREVIEW_PARTY } from "#shared/preview.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { isUuid, setPreview, withReadOnlyScope, withScope } from "../campaigns/scope.ts";
import type { Actor } from "./pagePaths.ts";

/*
 * **Preview as** on the server (docs/design/m4-audiences.md, sections 4
 * and 5.4, D-261206-13, D-261206-36, D-261206-37, OPUS-13). A DM's tab
 * puts `x-hoard-preview` on its reads of page content, naming a Player by
 * account ID or `party`. One global hook holds the routes that read page
 * content for a viewer and answers the header anywhere else with `400
 * previewing`, before the route runs, so a route added later refuses it
 * with no code of its own and a write never runs under a preview. Those
 * routes read through `withViewer()`, which runs the same handler and the
 * same server/pages/project.ts as the Player's own device would, in one
 * transaction begun read only at read committed, as the Player's own reads
 * run, with the viewer functions of the policies reading for the Player or
 * the party.
 */

/**
 * The routes that read page content for a viewer, as `METHOD /path` in
 * Fastify's form, each GET with the HEAD Fastify adds beside it: the
 * campaign with the index's counts, a type's list, a page, its hover
 * preview and its Linked from, and the page menu's matches (section 4).
 * Trash, history and **Who knows what** are not among them, as the screens
 * a preview hides (section 5.4).
 */
export const PREVIEW_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/campaigns/:id",
  "HEAD /api/campaigns/:id",
  "GET /api/campaigns/:id/pages",
  "HEAD /api/campaigns/:id/pages",
  "POST /api/campaigns/:id/pages/match",
  "GET /api/campaigns/:id/pages/:pageId",
  "HEAD /api/campaigns/:id/pages/:pageId",
  "GET /api/campaigns/:id/pages/:pageId/preview",
  "HEAD /api/campaigns/:id/pages/:pageId/preview",
  "GET /api/campaigns/:id/pages/:pageId/linked-from",
  "HEAD /api/campaigns/:id/pages/:pageId/linked-from",
]);

/**
 * The image route, the one route that takes its preview from its
 * `preview` query, since an `<img>` sends no header of its own
 * (docs/design/m4b-images.md, section 4, D-261208-117), each GET with its
 * HEAD. The header there, and the query on any other route, answer `400
 * previewing`.
 */
export const QUERY_PREVIEW_ROUTES: ReadonlySet<string> = new Set(["GET /api/campaigns/:id/images/:imageId/:size", "HEAD /api/campaigns/:id/images/:imageId/:size"]);

/** Each request's preview, as the hook read it, by request, so it lives exactly as long as the request. */
const previews = new WeakMap<FastifyRequest, string>();

/**
 * The global hook. Registered before any route, as the request limiter
 * is, so it covers every route and the not-found answer too, and after the
 * limiter, so a refused preview spends a request like any other. The
 * value is read in lower case, so an upper-case ID reads as the same
 * account, and checked only once the route's transaction knows who asks.
 * On the image route the preview comes from the `preview` query alone,
 * which must be one string that is not empty, so a malformed one is never
 * served as an ordinary request. The query on any other API route answers
 * `400 previewing` too, while the built pages and static files, which
 * answer no data and never read it, take it as any other query
 * (D-261211-16).
 */
export function registerPreview(app: FastifyInstance): void {
  app.addHook("onRequest", async (req) => {
    const raw = req.headers[PREVIEW_HEADER];
    const query = req.query as Record<string, unknown> | undefined;
    const asked = query !== undefined && Object.hasOwn(query, IMAGE_PREVIEW_QUERY);
    const route = `${req.method} ${req.routeOptions.url ?? ""}`;
    if (QUERY_PREVIEW_ROUTES.has(route)) {
      if (raw !== undefined) throw new HttpError(400, "previewing");
      if (!asked) return;
      const value = query[IMAGE_PREVIEW_QUERY];
      if (typeof value !== "string" || value === "") throw new HttpError(400, "previewing");
      previews.set(req, value.toLowerCase());
      return;
    }
    if (asked && (req.routeOptions.url ?? req.url).startsWith("/api/")) throw new HttpError(400, "previewing");
    if (raw === undefined) return;
    if (!PREVIEW_ROUTES.has(route)) throw new HttpError(400, "previewing");
    // Node joins a header sent twice, which then names no account.
    previews.set(req, (Array.isArray(raw) ? raw.join(", ") : raw).toLowerCase());
  });
}

/** The preview a request asks for, in lower case, or null for none. Only a route the hook lets it through reaches it. */
export function previewOf(req: FastifyRequest): string | null {
  return previews.get(req) ?? null;
}

const DM_ONLY: readonly Role[] = ["dm"];

/**
 * A read for its viewer. With no preview, `withScope()`, as every read
 * runs. With one, a transaction begun read only at read committed, as the
 * Player's own reads run (D-261206-37): `requireMember()` as the DM, a
 * member who is not one answering `403 dm_only`, then for an account a
 * check that it is a Player of the campaign now, `409 not_a_player`
 * otherwise, then `hoard.preview` set for the rest of it, so every
 * statement `fn` runs reads under the policies for the Player or the
 * party. Each policy check runs once a statement, so a DM demoted while it
 * runs reads nothing from the next statement on, and nothing in it can
 * write.
 */
export async function withViewer<T>(pool: pg.Pool, actor: Actor, req: FastifyRequest, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const preview = previewOf(req);
  if (preview === null) return withScope(pool, actor, fn);
  return withReadOnlyScope(pool, actor, async (tx) => {
    await requireMember(tx, actor, DM_ONLY);
    if (preview !== PREVIEW_PARTY) {
      if (!isUuid(preview)) throw new HttpError(409, "not_a_player");
      const { rowCount } = await tx.query("select 1 from campaign_members m where m.campaign_id = $1 and m.account_id = $2 and m.role = 'player'", [actor.campaign, preview]);
      if (rowCount !== 1) throw new HttpError(409, "not_a_player");
    }
    await setPreview(tx, preview);
    return fn(tx);
  });
}

/**
 * The role the content policies read for: the actor's with no preview,
 * else `player` or `viewer` (`hoard_viewer_role()`), so the campaign's
 * answer gives a preview the viewer's role (D-261206-36). A preview that
 * reads as no one, as once its DM was demoted after the checks, answers as
 * the checks would now.
 */
export async function viewerRole(tx: Queryable, actor: Actor): Promise<Role> {
  const { rows } = await tx.query<{ role: Role | null }>("select hoard_viewer_role() as role");
  const role = rows[0]?.role ?? null;
  if (role !== null) return role;
  await requireMember(tx, actor, DM_ONLY);
  throw new HttpError(409, "not_a_player");
}
