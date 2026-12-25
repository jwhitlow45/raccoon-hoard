import type { CSSProperties, ReactNode } from "react";
import { HANG } from "../lib/kinds.ts";
import { Button } from "./Button.tsx";

/** An arrow to the left is painted this far inside its own 16 px box. */
const ARROW_INSET = 5;

/**
 * The way back to what was here before: an arrow to the left and words, with
 * no box. It hangs, so the arrow and not its target stands on the edge.
 * `room` is how much the page has beside that edge, where that is less than
 * the target would take, since the window would cut it with its focus ring.
 */
export function BackButton({ room = Infinity, onClick, style, children }: { room?: number; onClick: () => void; style?: CSSProperties; children: ReactNode }) {
  const past = Math.min(room, HANG + ARROW_INSET);
  return (
    // The box's own 1 px edge is part of what the arrow stands in from.
    <Button kind="leave" sign="chevron-left" data-hangs="" onClick={onClick} style={{ marginLeft: -past, paddingLeft: past - ARROW_INSET - 1, ...style }}>
      {children}
    </Button>
  );
}
