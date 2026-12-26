import type { CSSProperties, ReactNode } from "react";
import { drawnField, kinds, stateOf, wrongField } from "../lib/kinds.ts";
import { color, fieldLetters, font, gap, space } from "../lib/theme.ts";

/** What a field or a list adds to the look of its kind: nothing, a value that is `wrong`, or `off`. `style` is the place's own. */
type FieldState = { wrong?: boolean; off?: boolean; style?: CSSProperties };

/**
 * What every text field takes: the look of its kind, 44 px tall, as wide as
 * its place, with letters which a finger finds no smaller than 16 px at any
 * size of the interface, so iOS never zooms the page when one takes focus.
 * What says why a value is `wrong` stands under it. A field that is `off` is
 * drawn by us, since browsers dim one each in a way of its own.
 */
export function fieldLook({ wrong = false, off = false, style }: FieldState = {}): ReturnType<typeof drawnField> {
  return drawnField(wrong ? wrongField : kinds.type, stateOf({ off }), { width: "100%", fontSize: fieldLetters, ...(off ? { opacity: 1 } : {}), ...style });
}

/**
 * The browser's own arrow stands against a select's border, with no way to
 * move it, so a select draws its own: Lucide's `chevron-down`, in the
 * color of its words, as far from the edge as the words are from theirs. It is a
 * data address, since a select holds no element of its own to draw it in.
 */
const arrow = (stroke: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${stroke}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`)}")`;

/** A list to pick from, a field with room for its arrow: `size` px wide and `edge` px from the border, with `start` and `end` px beside the words. */
export function selectLook({ off = false, style, arrow: { size, edge, start, end } = ARROW, ...state }: FieldState & { arrow?: { size: number; edge: number; start: number; end: number } } = {}): ReturnType<typeof drawnField> {
  return fieldLook({
    ...state,
    off,
    style: {
      appearance: "none",
      WebkitAppearance: "none",
      paddingInline: `${start}px ${end}px`,
      backgroundImage: arrow(kinds.type[off ? "off" : "rest"].color),
      backgroundRepeat: "no-repeat",
      backgroundPosition: `right ${edge}px center`,
      backgroundSize: `${size}px ${size}px`,
      ...style,
    },
  });
}

const ARROW = { size: 18, edge: space(2), start: space(3), end: space(7) };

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
