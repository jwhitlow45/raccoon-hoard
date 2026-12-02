// From raccoon-vtt 0a4ede20ec70 shared/protocol.ts. Paths in its comments are RaccoonVTT's.
// The id here is private, since ids stay in each app. It checks only the asset ids an image holds.

import { z } from "zod";
import { ICON_KEY_RE, MODEL_SHAPE } from "./imageBounds.ts";
import { storable } from "./text.ts";

/**
 * An id refuses exactly what jsonb cannot store, half a surrogate pair and
 * U+0000, and no other character. Replay checks every stored op against
 * today's schema, and a stored op may hold an id with another control
 * character in it, so a wider rule could stop a stored room from loading.
 * jsonb never held either of these two, so refusing them changes no stored room.
 */
const id = z.string().min(1).max(64).refine(storable, { message: "not an id the room can store" });

/** An edge of a model frame's drawn box, in whole hundredths of the frame. */
export const boxEdge = z.number().int().min(0).max(MODEL_SHAPE.boxMax);
/**
 * A 3D model on a picture (docs/design/design-v1-token-models.md 4.1 and
 * 4.2): its sheet, which the permissions hold to an asset of kind `model`,
 * a frame's side in footprint sides, the anchor down the frame, and each of
 * the 8 frames' drawn box with its corners in order. Strict, as the image it
 * rides on is, so a build from before models refuses it by its op version.
 */
export const modelRef = z.strictObject({
  assetId: id,
  side: z.number().min(MODEL_SHAPE.minSide).max(MODEL_SHAPE.maxSide),
  anchorY: z.number().min(0).max(1),
  boxes: z
    .array(z.tuple([boxEdge, boxEdge, boxEdge, boxEdge]).refine(([x0, y0, x1, y1]) => x0 < x1 && y0 < y1, { message: "a drawn box has its corners in order" }))
    .length(MODEL_SHAPE.frames),
});
export const assetImage = z.strictObject({
  assetId: id,
  crop: z.strictObject({ cx: z.number().min(-1).max(1), cy: z.number().min(-1).max(1), zoom: z.number().min(0.1).max(10) }),
  model: modelRef.optional(),
});
/**
 * A shipped game-icons.net icon on a disk of `color` (docs/design/design-v1-dm-tools.md
 * 3.12). Only the key's shape is checked: a key the client does not know
 * draws as initials, as an unknown stamp key draws as a dashed box.
 */
export const iconKey = z.string().regex(ICON_KEY_RE, "not an icon key");
export const iconImage = z.strictObject({ icon: iconKey, color: z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/), model: modelRef.optional() });
/** A token's, a portrait's or a monster's image: an upload from the room's library, or a shipped icon. */
export const imageRef = z.union([assetImage, iconImage]);
