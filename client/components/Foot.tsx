import type { CSSProperties, ReactNode } from "react";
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
 * past them. Alone it stands on the edge the others would. `children` are
 * the other steps, the main one first. `far` is a Remove, which stands at
 * the other end, never beside the main step, or once a Remove asks what
 * must stay in reach meanwhile.
 */
export function Foot(props: FootParts) {
  return <FootOn phone={useNarrow()} {...props} />;
}

type FootParts = { over?: boolean; leave?: ReactNode; far?: ReactNode; children?: ReactNode };

/** Whether a part has something to draw, since callers leave one out with a condition. */
const shows = (part: ReactNode): boolean => part !== undefined && part !== null && part !== false;

/** The same on a window known to be a phone's or not. */
export function FootOn({ phone, over = false, leave, far, children }: FootParts & { phone: boolean }) {
  const alone = !shows(children);
  const fills = over && phone;
  // The ends of the way out that can stand on the content's edge. In the page it is the right one once the line is full, and
  // the left one where a narrow line sends it under the main step, whose edge its letters then keep.
  const beside = !over && !alone;
  const hangs: CSSProperties = beside ? { marginInline: -HANG } : over ? (alone ? { marginRight: -HANG } : phone ? { marginLeft: -HANG } : {}) : { marginLeft: -HANG };
  const out = leave !== undefined && (
    <span key="leave" data-hangs="" style={{ display: "flex", flex: "0 0 auto", ...hangs }}>
      {leave}
    </span>
  );
  const steps = !alone && (
    <span key="steps" style={{ display: fills ? "grid" : "flex", flexWrap: "wrap", gap: gap.within, minWidth: 0, ...(fills ? { flex: "1 1 auto" } : {}) }}>
      {children}
    </span>
  );
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.within, alignSelf: "stretch", minWidth: 0, justifyContent: over ? "flex-end" : "flex-start" }}>
      {beside && out ? (
        // The gap makes up for the left end, which hangs also while both stand on one line.
        <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: gap.within + HANG, rowGap: gap.within, minWidth: 0 }}>
          {steps}
          {out}
        </span>
      ) : (
        [out, steps]
      )}
      {shows(far) && <span style={{ display: "flex", marginLeft: "auto" }}>{far}</span>}
    </div>
  );
}
