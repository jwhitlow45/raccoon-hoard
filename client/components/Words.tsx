import type { CSSProperties, ReactNode } from "react";

/**
 * The words of a control, which stand by the middle of their capitals and so
 * on one line with the sign beside them (`[data-words]` in globals.css, which
 * says why a line of text alone does not). The rule needs a box, so this is
 * always a child of a flex or a grid box, never part of a line of text. Nor
 * does it hold a box of words itself: the rule would trim that away after
 * its first line, and what comes next would lie over the others. `room` is
 * drawn in place of words nobody says, for the room they take
 * (`[data-room]` in globals.css).
 */
export function Words({ id, room, style, children }: { id?: string; room?: string; style?: CSSProperties; children?: ReactNode }) {
  return (
    <span id={id} data-words="" data-room={room} style={{ minWidth: 0, ...style }}>
      {children}
    </span>
  );
}
