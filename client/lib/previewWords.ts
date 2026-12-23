import type { PreviewAs } from "./preview.ts";

/*
 * **Preview as**'s words (docs/design/m4-audiences.md, Appendix C): the
 * page menu's row, the list of whom to preview as, the banner and the
 * line when the server ended a preview.
 */

export const PREVIEW_WORDS = {
  /** The page menu's line, and the name of the list it opens under itself. */
  menu: "Preview as",
  viewer: "A Viewer",
  viewerDetail: "what the party sees",
  noPlayers: "No players yet. Preview as a Viewer to see what the party sees.",
  back: "Back to DM view",
  loading: "Loading players…",
} as const;

/** The banner across the campaign's screens while a preview lasts. */
export function bannerWords(as: PreviewAs): string {
  return as.kind === "party"
    ? "Previewing as a Viewer. This is exactly what the party sees. Editing is off while you preview"
    : `Previewing as ${as.name}. This is exactly what ${as.name} sees. Editing is off while you preview`;
}

/**
 * The line over the DM's view once the server said the previewed Player is
 * no Player of the campaign now. A preview of the party never meets that
 * refusal today, so its words are a deliberate default, kept so the type
 * needs no case of its own should another refusal end one.
 */
export function endedWords(as: PreviewAs): string {
  return as.kind === "party" ? "The preview ended." : `${as.name} isn't a player here any more, so the preview ended.`;
}

/** A row's accessible name in the list, which says what choosing it does. */
export function rowName(as: PreviewAs): string {
  return as.kind === "party" ? `Preview as a Viewer, ${PREVIEW_WORDS.viewerDetail}` : `Preview as ${as.name}`;
}
