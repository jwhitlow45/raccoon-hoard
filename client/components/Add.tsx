import type { ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from "react";
import { drawn, HANG, kinds, SIGN_INSET } from "../lib/kinds.ts";
import { space } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { guardDoubleTap } from "./doubleTap.ts";
import { Words } from "./Words.tsx";

/** How far an Add stands past the edge its plus is painted on. */
const PULL = HANG + SIGN_INSET;
const PLUS = 16;
/** From an Add's plus to its words. */
const TO_WORDS = PLUS + space(1.5);

/**
 * Puts in an empty place to fill, and saves nothing yet: a plus and quiet
 * words, with no box. It stands at the end of what it adds to, its plus on
 * the same left edge, inside `AddLine`. What creates and saves at once is a
 * Button with no plus. `leads` is the first one in a line that `indents`.
 * `sign` says what kind of thing it adds, between the plus and the words.
 * What it puts in stands right there, so for a moment after its press a
 * second one there does nothing: that of a double tap would take the focus
 * out of the field again, which shuts an empty one.
 */
export function Add({ leads = false, sign, onClick, children, style, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { leads?: boolean; sign?: IconName; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button
      type="button"
      data-hangs=""
      {...rest}
      onClick={(e) => {
        guardDoubleTap();
        onClick?.(e);
      }}
      {...drawn(kinds.add, "rest", { gap: space(1.5), marginLeft: leads ? -PULL - TO_WORDS : -PULL, ...style })}
    >
      <Icon name="plus" size={PLUS} />
      {sign !== undefined && <Icon name={sign} size={14} />}
      <Words>{children}</Words>
    </button>
  );
}

/**
 * The line that holds the Adds of one place. Each reaches past its letters
 * on every side, so the line takes that room back and its words stand as
 * far from their neighbors as any other line. Two Adds on a line leave 4 px
 * between what a finger hits, though the second hangs too, and so do two
 * lines.
 *
 * `under` says what stands right above: "words" lets the targets reach over
 * it, and "control" keeps them off what taps there. In a line that
 * `indents`, an Add with no room beside the first goes under its words, so
 * it still reads as part of what the first one names.
 */
export function AddLine({ under, indents = false, style, children }: { under: "words" | "control"; indents?: boolean; style?: CSSProperties; children: ReactNode }) {
  return <div style={{ display: "flex", flexWrap: "wrap", columnGap: PULL + space(1), rowGap: space(1), marginTop: under === "words" ? -HANG : 0, marginBottom: -HANG, paddingLeft: indents ? TO_WORDS : 0, ...style }}>{children}</div>;
}
