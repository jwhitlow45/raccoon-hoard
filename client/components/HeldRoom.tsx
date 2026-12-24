import type { CSSProperties, ReactElement, ReactNode } from "react";

/**
 * Words that change with a choice, in the room of the longest of them
 * (docs/design/ux-pass.md, section 5): every one of `room` is drawn unseen
 * in the same place as the words said now, so the place is as tall and as
 * wide as the largest at any width, and nothing around it moves when the
 * words change, come or go. Words in more than one style are an element of
 * the caller's, whose spans take `data-room` themselves (globals.css).
 */
export function HeldRoom({ id, room, style, children }: { /** The words said now, for a button that points at them. */ id?: string; room: ReadonlyArray<string | ReactElement>; style?: CSSProperties; children: ReactNode }) {
  // The same style on both, since other wrapping would be other room.
  const words: CSSProperties = { margin: 0, gridArea: "1 / 1", minWidth: 0, ...style };
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
      {[...new Set(room)].map((held, i) => (
        <p key={i} {...(typeof held === "string" ? { "data-room": held } : {})} aria-hidden="true" style={{ ...words, visibility: "hidden" }}>
          {typeof held === "string" ? undefined : held}
        </p>
      ))}
      <p id={id} style={words}>
        {children}
      </p>
    </div>
  );
}
