import type { ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from "react";
import { drawn, HANG, kinds, SIGN_INSET } from "../lib/kinds.ts";
import { space } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { Words } from "./Words.tsx";

/** How far an Add stands past the edge its plus is painted on. */
const PULL = HANG + SIGN_INSET;

/**
 * Puts in an empty place to fill, and saves nothing yet: a plus and quiet
 * words, with no box. It stands at the end of what it adds to, its plus on
 * the same left edge, inside `AddLine`. What creates and saves at once is a
 * Button with no plus.
 */
export function Add({ children, style, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }) {
  return (
    <button type="button" data-hangs="" {...rest} {...drawn(kinds.add, "rest", { gap: space(1.5), marginLeft: -PULL, ...style })}>
      <Icon name="plus" size={16} />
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
 * it, and "control" keeps them off what taps there.
 */
export function AddLine({ under, style, children }: { under: "words" | "control"; style?: CSSProperties; children: ReactNode }) {
  return <div style={{ display: "flex", flexWrap: "wrap", columnGap: PULL + space(1), rowGap: space(1), marginTop: under === "words" ? -HANG : 0, marginBottom: -HANG, ...style }}>{children}</div>;
}
