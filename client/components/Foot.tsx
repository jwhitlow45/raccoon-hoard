import type { ReactNode } from "react";
import { HANG } from "../lib/kinds.ts";
import { gap } from "../lib/theme.ts";
import { useNarrow } from "../lib/useNarrow.ts";

/**
 * The end of a form, a step that asks, a sheet or a dialog: the one place
 * that knows which side it ends on and in which order.
 *
 * What stands in the page ends at the left, under its fields, with the main
 * step first and the way out after it. What stands `over` the page ends at
 * the right, with the way out first and the main step last, where a thumb
 * is. On a phone the main step of a sheet fills what the way out leaves, and
 * the way out's letters stand on the content's edge.
 *
 * `leave` is the way out, words without a box, whose target reaches 12 px
 * past them. `children` are the other steps, the main one first. `far` is a
 * Remove, which stands at the other end, never beside the main step.
 */
export function Foot(props: FootParts) {
  return <FootOn phone={useNarrow()} {...props} />;
}

type FootParts = { over?: boolean; leave?: ReactNode; far?: ReactNode; children?: ReactNode };

/** The same on a window known to be a phone's or not. */
export function FootOn({ phone, over = false, leave, far, children }: FootParts & { phone: boolean }) {
  const fills = over && phone;
  const out = leave !== undefined && (
    <span key="leave" data-hangs="" style={{ display: "flex", flex: "0 0 auto", ...(over ? { marginLeft: phone ? -HANG : 0 } : { marginRight: -HANG }) }}>
      {leave}
    </span>
  );
  const steps = children !== undefined && (
    <span key="steps" style={{ display: fills ? "grid" : "flex", flexWrap: "wrap", gap: gap.within, minWidth: 0, ...(fills ? { flex: "1 1 auto" } : {}) }}>
      {children}
    </span>
  );
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, alignSelf: "stretch", minWidth: 0, justifyContent: over ? "flex-end" : "flex-start" }}>
      {over ? [out, steps] : [steps, out]}
      {far !== undefined && <span style={{ display: "flex", marginLeft: "auto" }}>{far}</span>}
    </div>
  );
}
