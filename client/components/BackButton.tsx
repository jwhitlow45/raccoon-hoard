import type { CSSProperties, ReactNode } from "react";
import { HANG } from "../lib/kinds.ts";
import { Button } from "./Button.tsx";

/** An arrow to the left is painted this far inside its own 16 px box. */
const ARROW_INSET = 5;

/** The way back to what was here before: an arrow to the left and words, with no box. It hangs, so the arrow and not its target stands on the edge. */
export function BackButton({ onClick, style, children }: { onClick: () => void; style?: CSSProperties; children: ReactNode }) {
  return (
    <Button kind="leave" sign="chevron-left" data-hangs="" onClick={onClick} style={{ marginLeft: -(HANG + ARROW_INSET), ...style }}>
      {children}
    </Button>
  );
}
