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
  /**
   * Set when the request body was not wholly read. The route's answer then
   * closes the connection, so Node does not read and discard the rest of
   * the body just to keep the socket alive.
   */
  readonly closeConnection: boolean;

  constructor(status: number, code: ApiErrorCode, opts: { retryAfter?: number; closeConnection?: boolean; cause?: unknown; extra?: Record<string, unknown> } = {}) {
    super(status, code, { retryAfter: opts.retryAfter, extra: opts.extra });
    this.name = "ImageError";
    this.closeConnection = opts.closeConnection ?? false;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

export function isImageError(err: unknown): err is ImageError {
  return err instanceof ImageError;
}

/** The codes the pipeline answers, which the `image refused` line names (Appendix E). */
export const PIPELINE_CODES: ReadonlySet<ApiErrorCode> = new Set(["unsupported_type", "unsupported_avif", "image_too_big", "bad_image"]);
