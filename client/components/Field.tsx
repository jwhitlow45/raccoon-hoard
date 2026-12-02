import type { CSSProperties, ReactNode } from "react";
import { color, font, radius, space, touch } from "../lib/theme.ts";

/**
 * Every text field and select: 44 px tall and 16 px text, so iOS never zooms
 * the page when one takes focus. The outline is controlBorder, because a
 * field's edge is all that shows where it is, and the decorative border
 * shows it at only 1.5:1 on a card. The border is set in longhands, since a
 * field with an error sets its own `borderColor` beside them, which beside
 * a `border` shorthand React would update one key at a time.
 */
export const fieldStyle: CSSProperties = {
  minHeight: touch,
  boxSizing: "border-box",
  minWidth: 0,
  width: "100%",
  padding: `0 ${space(3)}px`,
  borderRadius: radius.md,
  borderWidth: 1,
  borderStyle: "solid",
  borderColor: color.controlBorder,
  background: color.bg,
  color: color.text,
  fontSize: font.input,
};

/** A label above its control. */
export function Field({ id, label, children, style }: { id: string; label: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: space(1.5), minWidth: 0, ...style }}>
      <label htmlFor={id} style={{ fontSize: font.small, color: color.textMuted }}>
        {label}
      </label>
      {children}
    </div>
  );
}
