import { audience, type Audience, font, radius, space, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";

/**
 * An audience in words, with its color and its icon (docs/design/ux-pass.md,
 * rule 1). Words wider than their row, as a chip that names long display
 * names, end in an ellipsis rather than push the row past a phone's edge,
 * and **Who sees this** names every reader in full
 * (docs/design/m4-audiences.md, section 8).
 */
export function AudienceChip({ kind, children }: { kind: Audience; children: string }) {
  const look = audience[kind];
  return (
    <span
      style={{
        flex: "0 1 auto",
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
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
      <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{children}</span>
    </span>
  );
}
