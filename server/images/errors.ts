import type { ApiErrorCode } from "#shared/apiErrors.ts";
import { HttpError } from "../auth/http.ts";

/**
 * A refusal of the image pipeline that carries its HTTP answer, so the
 * pipeline's modules stay free of Fastify and the routes answer any of
 * them the same way (docs/design/m4b-images.md, Appendix D).
 *
 * Copied from raccoon-vtt's server/assets/errors.ts at commit
 * 282963d130ec, as `ImageError` with Hoard's codes. It is an `HttpError`,
 * so the app's one error handler (server/app.ts) answers it with its
 * status, its `Retry-After` and its extra fields. `code` never carries
 * internal detail: a refusal must not say why a decoder or a disk failed.
 */
export class ImageError extends HttpError {
  constructor(status: number, code: ApiErrorCode, opts: { retryAfter?: number; cause?: unknown; extra?: Record<string, unknown> } = {}) {
    super(status, code, { retryAfter: opts.retryAfter, extra: opts.extra });
    this.name = "ImageError";
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/** The codes the pipeline answers, which the `image refused` line names (Appendix E). */
export const PIPELINE_CODES: ReadonlySet<ApiErrorCode> = new Set(["unsupported_type", "unsupported_avif", "unsupported_webp", "image_too_big", "bad_image"]);
