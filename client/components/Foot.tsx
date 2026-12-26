import { useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { HANG } from "../lib/kinds.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { color, gap, layout, space } from "../lib/theme.ts";
import { useColumn } from "../lib/useColumn.ts";
import { useNarrow } from "../lib/useNarrow.ts";

/**
 * The end of a form, a step that asks, a sheet or a dialog: the one place
 * that knows which side it ends on and in which order.
 *
 * In a column up to `layout.narrowColumn` wide, as a phone's is, and over
 * the page at any width, it ends at the right, with the way out first and
 * the main step last, where a thumb is. In a column that narrow the main
 * step fills what the way out leaves, and a second step that has to go to
 * a line of its own fills that, but not in a dialog of a laptop. A
 * form of a page with more room ends at the left, under its fields, with
 * the main step first and the way out after it. Where the two don't fit one
 * line the way out stands under the main step on every side, so what a step
 * is for comes first and nobody has to pass the way out to see it.
 *
 * `leave` is the way out, words without a box, whose target reaches 12 px
 * past them. Alone it stands on the edge the others would. `children` are
 * the other steps, the main one first. `said` is the word that says the main
 * step worked, as "Saved", for a form of the page. Its room at the end of the
 * line is kept before it shows, so nothing moves. In a narrow column, where
 * the main step fills the line, it comes under the line. `far` is a Remove, which stands at
 * the right end, never beside the main step, so on a line of its own where
 * that one fills the line, or once a Remove asks what must stay in reach
 * meanwhile. `oneLine` is for a main step whose words change as people
 * choose, so that none of them sends it to a line of its own or moves the
 * way out, which stands at the line's other end. It is a `Button` that
 * `cuts` them instead. On a laptop it is as wide as they are, and cuts them
 * before it comes within `ENDS_APART` of the way out, so nobody on the way
 * back presses it.
 *
 * Nothing can measure a sheet before it opens, so it shows by a guess
 * first: that it spans the window, `edge` px in from its sides, or, with
 * `small`, that its box is no wider than a narrow column.
 */
export function Foot({ small = false, edge = space(4), ...parts }: FootParts & { small?: boolean; edge?: number }) {
  const line = useRef<HTMLDivElement>(null);
  const phone = useNarrow();
  const spansWide = useLayoutFrom(layout.narrowColumn + 2 * edge + 1);
  return <FootOn phone={phone} column={useColumn(line, small || (parts.over ? !spansWide : phone))} line={line} {...parts} />;
}

type FootParts = { over?: boolean; oneLine?: boolean; leave?: ReactNode; said?: { word: string; shown: boolean }; far?: ReactNode; children?: ReactNode };

/** The least room between a way out and a main step at the two ends of a line. */
const ENDS_APART = 100;

/** Whether a part has something to draw, since callers leave one out with a condition. */
const shows = (part: ReactNode): boolean => part !== undefined && part !== null && part !== false;

/** The same on a window known to be a phone's or not, in a column known to be narrow or not. */
export function FootOn({ phone, column, line, over = false, oneLine = false, leave, said, far, children }: FootParts & { phone: boolean; column: boolean; line?: Ref<HTMLDivElement> }) {
  const alone = !shows(children);
  const right = over || (column && shows(leave));
  const fills = column && (!over || phone);
  // The ends of the way out that can stand on the content's edge. At the left it is the right one once the line is full, and
  // the left one where a narrow line sends it under the main step, whose edge its letters then keep.
  const beside = !right && !alone;
  // At the right the lines fill from the bottom, so the way out, first on a shared line, is the lower of two. A red button at
  // the far end would then stand over both.
  const lifts = right && !alone && !oneLine && !shows(far);
  const starts: CSSProperties = fills || oneLine ? { marginLeft: -HANG } : {};
  const hangs: CSSProperties = beside ? { marginInline: -HANG } : right ? (alone ? { marginRight: -HANG } : { ...starts, ...(lifts ? { marginRight: -HANG } : {}) }) : { marginLeft: -HANG };
  const out = shows(leave) && (
    <span key="leave" data-hangs="" data-wraps="" style={{ display: "flex", minWidth: 0, ...hangs }}>
      {leave}
    </span>
  );
  // What widens the main step, and nothing else, is in globals.css: a red button stays as wide as its words, and goes to a
  // line of its own under a main step that is widened.
  const steps = !alone && (
    <span key="steps" {...(fills ? { "data-main-fills": "" } : {})} data-wraps="" style={{ display: "flex", flexWrap: "wrap", justifyContent: right ? "flex-end" : "flex-start", gap: gap.within, minWidth: 0, ...(oneLine ? { flex: "1 1 0" } : {}) }}>
      {children}
    </span>
  );
  // The form's status line has the whole sentence, for a screen reader.
  const worked = said && (
    <span key="said" aria-hidden="true" style={{ color: color.textMuted, ...(beside ? { visibility: said.shown ? "visible" : "hidden" } : { flex: "0 0 100%", order: lifts ? -1 : undefined, display: said.shown ? "block" : "none" }) }}>
      {said.word}
    </span>
  );
  return (
    <div ref={line} style={{ display: "flex", flexWrap: lifts ? "wrap-reverse" : "wrap", alignItems: "center", columnGap: oneLine && !fills ? ENDS_APART : gap.within + (lifts ? HANG : 0), rowGap: gap.within, alignSelf: "stretch", minWidth: 0, justifyContent: right ? "flex-end" : "flex-start" }}>
      {beside && out ? (
        // The gap makes up for the left end, which hangs also while both stand on one line.
        <span style={{ display: "flex", flexWrap: "wrap", alignItems: "center", columnGap: gap.within + HANG, rowGap: gap.within, minWidth: 0 }}>
          {steps}
          {out}
          {worked}
        </span>
      ) : (
        [out, steps, worked]
      )}
      {shows(far) && (
        <span data-far="" data-wraps="" style={{ display: "flex", justifyContent: "flex-end", marginLeft: "auto", minWidth: 0 }}>
          {far}
        </span>
      )}
    </div>
  );
}
