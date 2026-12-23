import { open } from "node:fs/promises";
import type { FastifyReply } from "fastify";
import type { ImageSize } from "#shared/images.ts";
import { imagePath, type ReadableImage } from "./paths.ts";

/*
 * Serving an image's file (docs/design/m4b-images.md, section 5.3). The
 * one file of the server that opens a file under `campaigns/` for reading,
 * from a path built from a `ReadableImage` alone, which `projectImage()` in
 * server/pages/project.ts answers after one read under I. Its
 * transaction has ended by then, so a reader that stops reading a large
 * image holds no pool connection.
 *
 * `ASSET_HEADERS` and `sendVariant()` are copied from raccoon-vtt's
 * server/assets/serve.ts at commit 282963d130ec, with `Vary: Cookie`, a
 * previewed answer that is not kept, HEAD answered without opening a
 * stream, and the path from a `ReadableImage`.
 */

/**
 * Headers on every image (section 5.3).
 *
 * - `private` keeps a shared cache from keeping an image that is checked
 *   per viewer, and `immutable` is safe because an ID's bytes never change.
 *   `Vary: Cookie` makes another account signed in on the same browser ask
 *   again (D-261208-116).
 * - The fixed type, nosniff and the sandboxing CSP mean that even a file
 *   that somehow held markup could never run as a page on this origin.
 * - CORP same-origin keeps other sites from embedding them.
 */
export const IMAGE_HEADERS = {
  "cache-control": "private, max-age=31536000, immutable",
  "content-type": "image/webp",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; sandbox",
  vary: "Cookie",
} as const;

/** A previewed image is not kept, so the next preview asks again as its viewer (section 5.3). */
export const PREVIEWED_CACHE = "no-store";

/** Why an image's file could not be served: a row whose file an operator's hand removed, which answers as any other miss. */
export class ImageFileMissing extends Error {
  constructor() {
    super("an image's file is missing");
    this.name = "ImageFileMissing";
  }
}

/**
 * Streams one of an image's files, or for HEAD answers its headers alone.
 * The caller has read the image under I. A file that is gone throws
 * `ImageFileMissing`, which the route answers as its `404`.
 */
export async function sendImage(reply: FastifyReply, dir: string, image: ReadableImage, size: ImageSize, opts: { previewed: boolean; head: boolean }): Promise<FastifyReply> {
  let handle;
  try {
    handle = await open(imagePath(dir, image, size), "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new ImageFileMissing();
    throw err;
  }
  try {
    const { size: bytes } = await handle.stat();
    reply.headers({ ...IMAGE_HEADERS, ...(opts.previewed ? { "cache-control": PREVIEWED_CACHE } : {}), "content-length": String(bytes) });
    if (opts.head || bytes === 0) {
      await handle.close();
      return reply.send(opts.head ? undefined : Buffer.alloc(0));
    }
    // The stream ends at the file's last byte, with no read past it to learn the file is over, so the answer closes as soon as the client has it whole and its next request finds the connection free (D-261223-120).
    return reply.send(handle.createReadStream({ autoClose: true, end: bytes - 1 }));
  } catch (err) {
    await handle.close().catch(() => undefined);
    throw err;
  }
}
