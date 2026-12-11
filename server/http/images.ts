import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApiErrorCode } from "#shared/apiErrors.ts";
import { IMAGE_UPLOAD_MAX_BYTES, IMAGE_SIZES, type ImageAnswer, type ImageSize } from "#shared/images.ts";
import { PAGE_SESSION_HEADER } from "#shared/pages.ts";
import { HttpError, requireBoundSession, requireSession } from "../auth/http.ts";
import { requireMember } from "../campaigns/membership.ts";
import { isUuid } from "../campaigns/scope.ts";
import { ImageError, PIPELINE_CODES } from "../images/errors.ts";
import { ImageFileMissing, sendImage } from "../images/serve.ts";
import type { Images } from "../images/upload.ts";
import { projectImage } from "../pages/project.ts";
import type { AuthDeps } from "./deps.ts";
import { pageIdOf } from "./pagePaths.ts";
import { previewOf, withViewer } from "./preview.ts";

/*
 * Images (docs/design/m4b-images.md, sections 4, 5.2 and 5.3): an upload
 * for a page, and an image's file for a member who reads it.
 *
 * - `POST /api/campaigns/:id/pages/:pageId/images` takes the image's bytes
 *   as `image/*`, in a scope of its own with every body parser removed but
 *   a pass-through for `image/*`, so the handler reads the raw stream
 *   itself once it holds a slot and Fastify buffers nothing, as
 *   RaccoonVTT's does. SVG is refused before a byte is read, and every
 *   refusal before the body was read closes the connection, so Node never
 *   drains the rest.
 * - `GET /api/campaigns/:id/images/:imageId/:size` serves the full or the
 *   phone file to a member who reads the image under I, through
 *   `withViewer()`, so a DM's `preview` query reads as its viewer, and
 *   answers every other request the same `404 not_found`. An `<img>` sends
 *   the cookie but no header of its own, so the route takes no session
 *   binding, and its reads count against `images:read` apart from the
 *   everyday 600 (server/auth/ratelimit.ts).
 *
 * CSRF (Sec-Fetch-Site or Origin) is checked by the app-wide hook
 * (server/http/security.ts), not here. The log holds IDs only, never an
 * image's description, digest or file name (section 9).
 */

/** The image route as Fastify names it, which the preview hook alone lets read its `preview` query (section 4). */
export const IMAGE_ROUTE = "/api/campaigns/:id/images/:imageId/:size";

/** The upload route as Fastify names it. */
export const UPLOAD_ROUTE = "/api/campaigns/:id/pages/:pageId/images";

/** A request's media type, without its parameters, in lower case. */
function mediaType(req: FastifyRequest): string {
  return (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
}

function contentLength(req: FastifyRequest): number | undefined {
  const raw = req.headers["content-length"];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

/** The campaign a path names, in the form the policies compare, or the one `404` every miss answers. */
function campaignOf(req: FastifyRequest): string {
  const id = (req.params as { id: string }).id;
  if (!isUuid(id)) throw new HttpError(404, "not_found");
  return id.toLowerCase();
}

/**
 * The upload scope's refusals: Fastify's own for a type no parser takes
 * answers `415 unsupported_type`, as RaccoonVTT's does, and any refusal
 * before the whole body was read closes the connection. Everything else
 * goes up to the app's handler, which answers it.
 */
function uploadErrors(err: FastifyError, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  if (!req.raw.complete) reply.header("connection", "close");
  if (!(err instanceof HttpError) && err.statusCode === 415) return reply.code(415).send({ error: "unsupported_type" satisfies ApiErrorCode });
  throw err;
}

export async function registerImageRoutes(app: FastifyInstance, deps: AuthDeps, images: Images): Promise<void> {
  const { pool, sessions } = deps;

  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(/^image\/[a-z0-9.+-]+$/i, (_req, _payload, done) => done(null));
    scope.setErrorHandler(uploadErrors);

    // Section 5.2's steps 1 to 10. The path, the type and the declared length are refused here before anything is read.
    scope.post(UPLOAD_ROUTE, async (req, reply): Promise<ImageAnswer> => {
      const ids: { campaignId?: string; pageId?: string; accountId?: string } = {};
      // A client that goes away while its decode waits in the queue spends no decode.
      const gone = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableEnded) gone.abort();
      });
      try {
        const campaign = campaignOf(req);
        const pageId = pageIdOf(req);
        const type = mediaType(req);
        // SVG is image/* too, but it is a document that can run script, so it is refused before a byte is read.
        if (!type.startsWith("image/") || type.startsWith("image/svg")) throw new ImageError(415, "unsupported_type", { closeConnection: true });
        const declared = contentLength(req);
        if (declared !== undefined && declared > IMAGE_UPLOAD_MAX_BYTES) throw new ImageError(413, "too_large", { closeConnection: true });
        const session = await requireBoundSession(sessions, req, PAGE_SESSION_HEADER);
        const actor = { account: session.accountId, campaign };
        Object.assign(ids, { campaignId: campaign, pageId, accountId: session.accountId });
        const added = await images.upload({ actor, pageId, body: req.raw, log: req.log, signal: gone.signal });
        req.log.info({ ...ids, imageId: added.facts.id, bytes: added.bytes, fetched: false, reused: added.reused }, "image added");
        return { image: added.facts };
      } catch (err) {
        if (!req.raw.complete) reply.header("connection", "close");
        if (err instanceof ImageError && PIPELINE_CODES.has(err.code) && ids.accountId !== undefined) req.log.info({ ...ids, code: err.code }, "image refused");
        throw err;
      }
    });
  });

  await app.register(async (r) => {
    // Every miss answers one `404 not_found`, status, headers and body alike: no row, a size that is no size, an ID that
    // is no UUID, another campaign's image, a missing file and an image the viewer cannot read (section 5.3).
    const serve = async (req: FastifyRequest, reply: FastifyReply) => {
      const params = req.params as { imageId: string; size: string };
      const campaign = campaignOf(req);
      const session = await requireSession(sessions, req);
      if (!isUuid(params.imageId) || !(IMAGE_SIZES as readonly string[]).includes(params.size)) throw new HttpError(404, "not_found");
      const imageId = params.imageId.toLowerCase();
      const actor = { account: session.accountId, campaign };
      const image = await withViewer(pool, actor, req, async (tx) => {
        await requireMember(tx, actor);
        return projectImage(tx, campaign, imageId);
      });
      if (!image) throw new HttpError(404, "not_found");
      try {
        return await sendImage(reply, images.dir, image, params.size as ImageSize, { previewed: previewOf(req) !== null, head: req.method === "HEAD" });
      } catch (err) {
        if (!(err instanceof ImageFileMissing)) throw err;
        // A row without its file is left by an operator's hand alone (section 6, rule 4).
        req.log.warn({ campaignId: campaign, imageId }, "image file missing");
        throw new HttpError(404, "not_found");
      }
    };
    // HEAD is its own route, since the HEAD Fastify adds beside a GET sets a Content-Length of 0 when no body is sent.
    r.route({ method: "GET", url: IMAGE_ROUTE, exposeHeadRoute: false, config: { imageRead: true }, handler: serve });
    r.route({ method: "HEAD", url: IMAGE_ROUTE, config: { imageRead: true }, handler: serve });
  });
}
