import type { Section } from "../lib/sections.ts";
import { color, font, leading, space, weight } from "../lib/theme.ts";

/** A page type with nothing in it yet says what goes there (docs/design/ux-pass.md, rule 7). */
export function EmptySection({ section, narrow }: { section: Section; narrow: boolean }) {
  return (
    <div style={{ padding: narrow ? `${space(6)}px ${space(4)}px` : `${space(8)}px ${space(9)}px`, display: "flex", flexDirection: "column", gap: space(3), maxWidth: 760 }}>
      <h1 style={{ margin: 0, fontSize: font.pageTitle, fontWeight: weight.bold, letterSpacing: "-0.015em", lineHeight: leading.tight }}>{section.label}</h1>
      <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{section.empty}</p>
    </div>
  );
}
