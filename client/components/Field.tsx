import type { CSSProperties, ReactNode } from "react";
import { color, fieldLetters, font, gap, radius, space, touch } from "../lib/theme.ts";

/**
 * Every text field and select: 44 px tall and 16 px text, which a finger
 * finds no smaller at any size of the interface, so iOS never zooms the
 * page when one takes focus. The outline is controlBorder, because a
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
  fontSize: fieldLetters,
};

/**
 * The browser's own arrow stands against a select's border, with no way to
 * move it, so a select draws its own: Lucide's `chevron-down`, in the
 * color of its words, as far from the edge as the words are from theirs. It is a
 * data address, since a select holds no element of its own to draw it in.
 */
const arrow = (stroke: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`)}")`;

/** A select's ground and its arrow, `size` px wide and `edge` px from the border. `words` is their color where it isn't the text's. */
export function selectGround(edge: number, size: number, words: string = color.text): string {
  return `${color.bg} ${arrow(words)} no-repeat right ${edge}px center / ${size}px ${size}px`;
}

/** A select, a field with room for its arrow. */
export const selectStyle: CSSProperties = {
  ...fieldStyle,
  appearance: "none",
  WebkitAppearance: "none",
  padding: `0 ${space(7)}px 0 ${space(3)}px`,
  background: selectGround(space(2), 18),
};

/** What a select looks like while it is off, in place of the browser's own dimming, which differs from one to the next. */
export const selectOff = (words: string): CSSProperties => ({ color: words, borderColor: color.border, background: selectGround(space(2), 18, words), opacity: 1 });

/** A label above its control. */
export function Field({ id, label, children, style }: { id: string; label: string; children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0, ...style }}>
      <label htmlFor={id} style={{ fontSize: font.small, color: color.textMuted }}>
        {label}
      </label>
      {children}
    </div>
  );
}
