import { audience, type Audience, font, radius, space, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";

/** An audience in words, with its color and its icon (docs/design/ux-pass.md, rule 1). */
export function AudienceChip({ kind, children }: { kind: Audience; children: string }) {
  const look = audience[kind];
  return (
    <span
      style={{
        flex: "0 0 auto",
        display: "inline-flex",
        alignItems: "center",
        gap: space(1.5),
        height: 28,
        padding: `0 ${space(2.5)}px`,
        borderRadius: radius.pill,
        border: `1px ${look.line} ${look.border}`,
        background: look.fill,
        color: look.text,
        fontSize: 12,
        fontWeight: weight.strong,
        whiteSpace: "nowrap",
      }}
    >
      <Icon name={look.icon} size={12} />
      {children}
    </span>
  );
}
