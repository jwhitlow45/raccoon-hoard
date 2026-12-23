import type { CSSProperties, ReactNode } from "react";

/**
 * Words that change with a choice, in the room of the longest of them
 * (docs/design/ux-pass.md, section 5): every one of `room` is drawn unseen
 * in the same place as the words said now, so the place is as tall and as
 * wide as the largest at any width, and nothing around it moves when the
 * words change, come or go. `inline` is for the words of a button.
 */
export function HeldRoom({ room, inline = false, style, children }: { room: readonly string[]; inline?: boolean; style?: CSSProperties; children: ReactNode }) {
  const Box = inline ? "span" : "div";
  const Words = inline ? "span" : "p";
  // The same style on both, since other wrapping would be other room.
  const words: CSSProperties = { margin: 0, gridArea: "1 / 1", minWidth: 0, ...style };
  return (
    <Box style={{ display: inline ? "inline-grid" : "grid", gridTemplateColumns: "minmax(0, 1fr)", minWidth: 0 }}>
      {[...new Set(room)].map((held) => (
        <Words key={held} data-room={held} aria-hidden="true" style={{ ...words, visibility: "hidden" }} />
      ))}
      <Words style={words}>{children}</Words>
    </Box>
  );
}
