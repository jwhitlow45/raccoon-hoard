import type { ReactNode } from "react";
import { safeArea, screenHeight } from "../lib/scale.ts";
import { color, font, gap, layout, space, weight } from "../lib/theme.ts";

/**
 * The frame of every page a device sees before it signs in, and of sign-up
 * (docs/design/m1-accounts.md, section 7): the app's name, then one
 * column that fills a phone and stays at most 400 px wide on a wider
 * screen.
 */
export function SignedOutShell({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        minHeight: screenHeight(100),
        boxSizing: "border-box",
        background: color.bg,
        color: color.text,
        display: "flex",
        justifyContent: "center",
        padding: `calc(${space(8)}px + ${safeArea("top")}) ${space(4)}px calc(${space(8)}px + ${safeArea("bottom")})`,
      }}
    >
      <div style={{ width: "100%", maxWidth: layout.signedOutWidth, minWidth: 0, display: "flex", flexDirection: "column", gap: gap.section }}>
        <div style={{ display: "flex", alignItems: "center", gap: space(2.5) }}>
          <span
            aria-hidden="true"
            style={{ flex: "0 0 auto", width: 28, height: 28, borderRadius: 8, background: color.crest, color: color.ink, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: weight.bold, fontSize: 12 }}
          >
            RH
          </span>
          <span style={{ fontSize: font.input, fontWeight: weight.bold }}>Raccoon Hoard</span>
        </div>
        <main style={{ display: "flex", flexDirection: "column", gap: gap.between, minWidth: 0 }}>{children}</main>
      </div>
    </div>
  );
}
