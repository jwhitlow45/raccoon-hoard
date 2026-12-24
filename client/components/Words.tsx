import type { CSSProperties, ReactNode } from "react";

/**
 * The words of a control, which stand by the middle of their capitals and so
 * on one line with the sign beside them (`[data-words]` in globals.css, which
 * says why a line of text alone does not). The rule needs a box, so this is
 * always a child of a flex or a grid box, never part of a line of text. Nor
 * does it hold a box of words itself: the rule would trim that away after
 * its first line, and what comes next would lie over the others.
 */
export function Words({ id, style, children }: { id?: string; style?: CSSProperties; children: ReactNode }) {
  return (
    <span id={id} data-words="" style={{ minWidth: 0, ...style }}>
      {children}
    </span>
  );
}
