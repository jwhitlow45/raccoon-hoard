import type { CSSProperties } from "react";
import type { SecretLabel } from "../lib/secretWords.ts";
import { audience, color, radius, space } from "../lib/theme.ts";

/*
 * A secret's frame's box (docs/design/m4-audiences.md, section 8): apart
 * from client/components/SecretFrame.tsx, so the body drawn without the
 * editor (bodyElements.ts), which loads under Node in its tests, draws the
 * same box.
 */

/**
 * The frame's box: its border in the label's color and line, with room
 * inside for the label's row and the blocks. The space above it is the
 * space between any two blocks (client/body.css).
 */
export function secretBox(label: SecretLabel): CSSProperties {
  const look = audience[label.look];
  return {
    boxSizing: "border-box",
    padding: `${space(2)}px ${space(3)}px`,
    border: `2px ${look.line} ${label.look === "party" ? color.controlBorder : look.border}`,
    borderRadius: radius.md,
    minWidth: 0,
    // TipTap's wrapper of the editor's frame sets this, and the read-only body's frame matches it (client/body.css).
    whiteSpace: "normal",
  };
}
