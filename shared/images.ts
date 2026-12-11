/*
 * Images (docs/design/m4b-images.md): the facts the server answers about an
 * image and the bounds both sides read. The server checks and re-encodes
 * every image whatever the client did first, so nothing here is a trust
 * boundary.
 */

/** The most bytes an upload's body may hold, by its `Content-Length` and as it streams (section 7). */
export const IMAGE_UPLOAD_MAX_BYTES = 10 * 1_048_576;

/** The two files an image may have: the full one at most 2,048 px on its longer side, and the phone one at 1,024 px (D-261208-114). */
export const IMAGE_SIZES = ["full", "phone"] as const;
export type ImageSize = (typeof IMAGE_SIZES)[number];

/** The longest side of each file, in pixels. */
export const IMAGE_FULL_PX = 2_048;
export const IMAGE_PHONE_PX = 1_024;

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
