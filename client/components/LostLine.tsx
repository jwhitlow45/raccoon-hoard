import type { ReactNode } from "react";
import { gap } from "../lib/theme.ts";
import { breaksAnywhere, muted } from "./Form.tsx";

/**
 * The line that takes a whole thing away, in the last section of its page:
 * what is lost at the left and the red button at the right end, in one
 * place on every page (docs/design/ux-pass.md, section 6). Where the words
 * need the width the button stands under them, at the right end still. It
 * always asks first, since that end is also where a thumb rests.
 */
export function LostLine({ lost, children }: { lost: ReactNode; children: ReactNode }) {
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: gap.between }}>
      <p style={{ ...muted, ...breaksAnywhere, flex: "1 1 240px", minWidth: 0 }}>{lost}</p>
      <span data-wraps="" style={{ display: "flex", marginLeft: "auto", minWidth: 0 }}>
        {children}
      </span>
    </div>
  );
}
