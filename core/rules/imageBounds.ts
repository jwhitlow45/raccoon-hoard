// From raccoon-vtt 0a4ede20ec70 shared/imageRef.ts and shared/limits.ts. Paths in its comments are RaccoonVTT's.
// No zod here, so a module that imports only these constants never loads zod.

/**
 * An icon's key, `"<author>/<name>"`: the folder and file name of its SVG
 * under public/game-icons/, as slugs, never a path that could climb out.
 */
export const ICON_KEY_RE = /^[a-z0-9-]{1,40}\/[a-z0-9-]{1,60}$/;

/**
 * A model frame's stored shape (ModelRef in shared/model.ts): the four keys
 * of MODEL_LIMITS (shared/limits.ts) that modelRef checks. They are part of
 * the stored format, not a budget, so an app does not pass its own.
 */
export const MODEL_SHAPE = {
  frames: 8,
  /** A frame's side in footprint sides (ModelRef.side). Past 4 a frame's pixels spread too thin to stay sharp. */
  minSide: 0.25,
  maxSide: 4,
  /** A drawn box's edges, in whole hundredths of its frame. */
  boxMax: 100,
} as const;
