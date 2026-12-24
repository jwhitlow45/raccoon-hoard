import { audience, type Audience, color, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { Words } from "./Words.tsx";

/** A chip's height. */
const CHIP = 28;

/** What a 44 px target drawn as a chip takes back, so its line is as tall as a chip and no taller. */
export const chipTargetPull = (CHIP - touch) / 2;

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
        height: CHIP,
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
      <Words style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{children}</Words>
    </span>
  );
}

/** The same as words alone, for a line that only tells who sees something and opens nothing. */
export function AudienceWord({ kind, children }: { kind: Audience; children: string }) {
  const look = audience[kind];
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), minWidth: 0, color: kind === "party" ? color.textMuted : look.text, fontWeight: weight.strong }}>
      <Icon name={look.icon} size={12} />
      <Words style={{ overflowWrap: "anywhere" }}>{children}</Words>
    </span>
  );
}
