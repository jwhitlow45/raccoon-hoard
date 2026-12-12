/*
 * Images (docs/design/m4b-images.md): the facts the server answers about an
 * image and the bounds both sides read. The server checks and re-encodes
 * every image whatever the client did first, so nothing here is a trust
 * boundary.
 */

/** The most bytes an upload's body may hold, by its `Content-Length` and as it streams (section 7). A fetched image's body is held to the same. */
export const IMAGE_UPLOAD_MAX_BYTES = 10 * 1_048_576;

/** The longest address the server fetches an image from, in characters (section 5.5). */
export const IMAGE_FETCH_URL_MAX = 2_048;

/**
 * `POST .../pages/:pageId/images/fetch`'s body (section 5.5): the address
 * of a picture elsewhere, `https:` on the default port, which the server
 * fetches through its egress proxy and adds as an upload's bytes are
 * added. It answers as the upload does, `ImageAnswer`.
 */
export type ImageFetchBody = { url: string };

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
 * The part of a picture a frame of `aspect`, its width to its height,
 * shows at cover scale: the largest region of the frame's shape that fits
 * the picture, centered on `crop`'s point, `cx` across and `cy` down as
 * fractions of the picture's width and height, and kept inside the
 * picture, so a point near an edge sits off the frame's center.
 *
 * Copied from RaccoonVTT at commit 282963d130ec, `client/lib/tokenView.ts`,
 * at zoom 1 (docs/design/m4b-covers.md, sections 1 and 10, D-261211-102):
 * RaccoonVTT's zoom, which divides the region, and its stored crop are not
 * copied, since a cover stores its point alone and lists draw the small
 * file. So a cover and the token **Send to RaccoonVTT** carries later
 * show the same pixels for the same point.
 */
export function cropSourceRect(image: { width: number; height: number }, crop: { cx: number; cy: number } | undefined, aspect = 1): { x: number; y: number; width: number; height: number } {
  const width = Math.min(image.width, image.height * aspect);
  const height = width / aspect;
  const cx = (Number.isFinite(crop?.cx) ? crop!.cx : 0.5) * image.width;
  const cy = (Number.isFinite(crop?.cy) ? crop!.cy : 0.5) * image.height;
  const x = Math.min(image.width - width, Math.max(0, cx - width / 2));
  const y = Math.min(image.height - height, Math.max(0, cy - height / 2));
  return { x, y, width, height };
}

/**
 * The cover's point as `object-position` percentages for a frame of
 * `aspect`, width to height (docs/design/m4b-covers.md, section 1): with
 * `object-fit: cover`, the browser offsets the picture by that share of
 * what overflows the frame, so `cropSourceRect()`'s region shows whatever
 * the frame's width, and a frame of fixed aspect needs no measuring. On an
 * axis where the picture does not overflow the frame, the point cannot
 * move, and the answer is the middle. The header, every list, **Move**'s
 * previews and the export all draw through this.
 */
export function coverPosition(image: { width: number; height: number }, aspect: number, point: { x: number; y: number }): { x: number; y: number } {
  const shown = cropSourceRect(image, { cx: point.x, cy: point.y }, aspect);
  return { x: share(shown.x, image.width - shown.width), y: share(shown.y, image.height - shown.height) };
}

/** `offset` as a percentage of `spare`, from 0 to 100, or the middle when nothing spills over but rounding. */
function share(offset: number, spare: number): number {
  if (!(spare > 1e-6)) return 50;
  return Math.min(100, Math.max(0, (offset / spare) * 100));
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

/** The hourly limit on fetches by address a refusal names beside `images:new` (section 7). */
export const IMAGE_FETCH_LIMIT = "images:fetch";
