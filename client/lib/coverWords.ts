import { ApiError } from "./api.ts";
import { pageRefusal } from "./pageWords.ts";

/*
 * A cover's words (docs/design/m4b-covers.md, section 8 and Appendix A),
 * beside m4b's and ux-pass.md's glossary: a cover, never a hero image,
 * banner image, thumbnail or avatar, the part to center, never a crop or a
 * focal point, and a description, never alt text. The description's own
 * words are m4b's (client/lib/imageWords.ts).
 */

export const COVER_WORDS = {
  cover: "Cover",
  add: "Add a cover",
  /** In the page's menu, where the dots say that it asks for a picture first. */
  addLine: "Add a cover…",
  change: "Change cover",
  move: "Move",
  /** In the cover's menu, where the dots say that each asks for something before it changes anything. */
  changeLine: "Change cover…",
  moveLine: "Move…",
  descriptionLine: "Description…",
  description: "Description",
  remove: "Remove cover",
  offline: "You can change the cover once you're back online.",
  fromPage: "Or use one from this page",
  moveHint: "Drag or tap the part to center.",
  offCenter: "The picture can't move further this way, so this part sits off center.",
  inHeader: "In the header",
  inLists: "In lists",
  save: "Save",
  cancel: "Cancel",
  removed: "Cover removed.",
  back: "Cover is back.",
  undo: "Undo",
  refused: "That picture isn't available to this page. Choose another.",
  invalid: "That cover couldn't be saved. Try again.",
  unavailable: "This image isn't available.",
} as const;

/** The marker's name, which says where the part to center is: "Center of the cover, 30% across, 50% down". */
export function markerWords(x: number, y: number): string {
  return `Center of the cover, ${Math.round(x * 100)}% across, ${Math.round(y * 100)}% down`;
}

/** Why a cover's write was refused, in the header's status line (Appendix A). Other refusals keep milestone 3's and m4b's words. */
export function coverRefusalWords(err: unknown): string {
  if (err instanceof ApiError && err.code === "image_refused") return COVER_WORDS.refused;
  if (err instanceof ApiError && err.code === "invalid_body") return COVER_WORDS.invalid;
  return pageRefusal(err, { change: true });
}
