import type { ButtonHTMLAttributes, CSSProperties, Ref } from "react";
import { useLayoutFrom } from "../lib/scale.ts";
import { color, font, layout, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";

/**
 * A button, of the kind its tap is. `main` does what the area is for: crest
 * yellow, one per area (docs/design/ux-pass.md, rule 5). `remove` is for
 * what cannot be undone, such as **Delete account**: red words on the raised
 * ground at rest, and with `armed`, the step that acts, a red outline and
 * tint as well, so the tap that acts never looks like the tap that asks, as
 * RaccoonVTT's `dangerLook` does. Every other button is an `act`. Labels
 * never wrap: a label that does not fit gets a shorter word, never a second
 * line (rule 11). Only where a larger interface size lays a small phone out
 * under 320 px, which a word like "password" fills half of, does a label
 * wider than its whole row take one. `sign` is an icon before the label
 * that says what the tap does, one meaning to each (Icon.tsx, `SignName`).
 */
export function Button({
  kind = "act",
  armed = false,
  sign,
  style,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "main" | "act" | "remove"; armed?: boolean; sign?: IconName; ref?: Ref<HTMLButtonElement> }) {
  const look: CSSProperties =
    kind === "main"
      ? { background: color.crest, color: color.ink, border: 0, fontWeight: weight.bold }
      : kind === "remove"
        ? { background: armed ? color.dangerTint : color.surfaceRaised, color: color.dangerText, border: `1px solid ${armed ? color.danger : color.border}`, fontWeight: weight.strong }
        : { background: color.surfaceRaised, color: color.text, border: `1px solid ${color.border}`, fontWeight: weight.strong };
  const roomy = useLayoutFrom(layout.smallestPhone);
  return (
    <button
      type="button"
      {...rest}
      style={{
        cursor: "pointer",
        minHeight: touch,
        padding: `${roomy ? 0 : space(1)}px ${space(4)}px`,
        borderRadius: radius.md,
        fontSize: font.body14,
        flex: "0 0 auto",
        ...(roomy ? { whiteSpace: "nowrap" } : { maxWidth: "100%" }),
        ...(sign === undefined ? {} : { display: "inline-flex", alignItems: "center", justifyContent: "center", gap: space(2) }),
        ...look,
        ...style,
      }}
    >
      {sign !== undefined && <Icon name={sign} size={16} />}
      {children}
    </button>
  );
}
