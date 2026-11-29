import type { ButtonHTMLAttributes, CSSProperties } from "react";
import { color, font, radius, space, touch, weight } from "../lib/theme.ts";

/**
 * A button. `primary` is crest yellow and there is one per area
 * (docs/design/ux-pass.md, rule 5). Every other button is `secondary`.
 * Labels never wrap: a label that does not fit gets a shorter word, never a
 * second line (rule 11).
 */
export function Button({ kind = "secondary", style, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "primary" | "secondary" }) {
  const look: CSSProperties =
    kind === "primary"
      ? { background: color.crest, color: color.ink, border: 0, fontWeight: weight.bold }
      : { background: color.surfaceRaised, color: color.text, border: `1px solid ${color.border}`, fontWeight: weight.strong };
  return (
    <button
      type="button"
      {...rest}
      style={{
        cursor: "pointer",
        minHeight: touch,
        padding: `0 ${space(4)}px`,
        borderRadius: radius.md,
        fontSize: font.body14,
        whiteSpace: "nowrap",
        flex: "0 0 auto",
        ...look,
        ...style,
      }}
    />
  );
}
