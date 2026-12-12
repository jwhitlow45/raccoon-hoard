/*
 * Images (docs/design/m4b-images.md): the facts the server answers about an
 * image and the bounds both sides read. The server checks and re-encodes
 * every image whatever the client did first, so nothing here is a trust
 * boundary.
 */

/** The most bytes an upload's body may hold, by its `Content-Length` and as it streams (section 7). */
export const IMAGE_UPLOAD_MAX_BYTES = 10 * 1_048_576;

/**
 * The three files an image may have: the full one at most 2,048 px on its
 * longer side, the phone one at 1,024 px (D-261208-114), and the small one
 * for lists, which every image has (docs/design/m4b-covers.md, section 1,
 * D-261211-104).
 */
export const IMAGE_SIZES = ["full", "phone", "small"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

/** The longest side of each file, in pixels. */
export const IMAGE_FULL_PX = 2_048;
export const IMAGE_PHONE_PX = 1_024;

/** The small file's shorter side, which covers a 48 px avatar on a 3× screen, and its longest side, which keeps a 4:1 panorama's square crop at 160 px. */
export const IMAGE_SMALL_SHORT_PX = 160;
export const IMAGE_SMALL_LONG_PX = 640;

/**
 * The small file's size from the full file's (docs/design/m4b-covers.md,
 * section 1): the shorter side fit to 160 px, then the whole fit inside
 * 640 px on the longer side, never enlarged, in whole pixels, so a 4:3
 * picture's is 213 × 160 and an 8:1 picture's 640 × 80. Each side keeps at
 * least 1 px, so a picture of 2,048 × 1 gives 640 × 1, not 640 × 0. The
 * decoder writes the small file at exactly this size, and the header's
 * `srcset` names it, so the two never disagree.
 */
export function smallSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, IMAGE_SMALL_SHORT_PX / Math.min(width, height), IMAGE_SMALL_LONG_PX / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * An image as an upload answers it: its ID, the full file's size after
 * orientation, whether a phone file sits beside it, and whether the source
 * had more than one frame, of which the first was kept (section 4).
 */
export type ImageFacts = { id: string; width: number; height: number; phone: boolean; still: boolean };

/** `POST .../pages/:pageId/images`: the image the bytes made, or the one its budget already held. */
export type ImageAnswer = { image: ImageFacts };

/**
 * An image a page's body uses, as the page answer lists it, so the client
 * sets `width`, `height` and `srcset` before the bytes come (section 5.3).
 */
export type PageImage = { id: string; width: number; height: number; phone: boolean };

/** The query an image's address takes while a DM previews a Player or the party, since an `<img>` sends no header of its own (D-261208-117). */
export const IMAGE_PREVIEW_QUERY = "preview";

/** Which budget a full budget's refusal names: the DMs' pages' or the asker's own (section 7). */
export type ImageCap = "dms" | "player";

/** The hourly limit an upload's refusal names, as `limit` beside `429 rate_limited`. */
export const IMAGE_LIMIT = "images:new";
