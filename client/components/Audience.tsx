import type { ButtonHTMLAttributes, CSSProperties, Ref } from "react";
import { audienceKinds, drawn, HANG, kinds, stateOf } from "../lib/kinds.ts";
import { audience, type Audience, color, font, gap, space, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { OpenArrow } from "./OpenButton.tsx";
import { Words } from "./Words.tsx";

/*
 * Who sees something, always in words with its color and its icon, the lock
 * for what only you see and the eye for the rest (docs/design/ux-pass.md,
 * rule 1). What only tells it is words, and what changes it is a box, or on
 * a part of a page the words with an arrow down, so nothing that merely
 * tells looks as if it could be tapped.
 */

/**
 * Who sees something, told and no more. `quiet` lets the party's words step
 * back, in lines where most say the same. `body` is as large as the text
 * around it, where it says something by itself rather than about the line
 * over it. Long display names go on to more lines, but with `cuts` they end
 * in an ellipsis, where the line's height is someone else's.
 */
export function AudienceWord({ kind, quiet = false, body = false, cuts = false, children }: { kind: Audience; quiet?: boolean; body?: boolean; cuts?: boolean; children: string }) {
  const look = audience[kind];
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), minWidth: 0, maxWidth: "100%", color: quiet && kind === "party" ? color.textMuted : look.text, fontSize: body ? font.body14 : font.small, fontWeight: weight.strong }}>
      <Icon name={look.icon} size={body ? 14 : 12} />
      <Words style={cuts ? { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : { overflowWrap: "anywhere" }}>{children}</Words>
    </span>
  );
}

/** The room of the dot between two groups of a line. */
const DOT = space(4);

/**
 * What a page holds for whom, one group for each audience, in one line that
 * flows on where the column is too narrow: "Only you: 2 secrets, 1 value ·
 * Bree: 1 secret". It tells and does nothing, so its weight is that of the
 * text, or it would read as a row of links. A new line starts with a group,
 * whose dot then stands left of the edge, where nothing is drawn, and a
 * group breaks only where it is wider than the column, its sign beside its
 * first line.
 */
export function AudienceGroups({ groups }: { groups: ReadonlyArray<{ key: string; look: Audience; words: string }> }) {
  return (
    <div style={{ overflow: "hidden", minWidth: 0, fontSize: font.small }}>
      <div data-hangs="" style={{ display: "flex", flexWrap: "wrap", rowGap: gap.line, marginLeft: -DOT }}>
        {groups.map(({ key, look, words }) => (
          <span key={key} style={{ display: "inline-flex", alignItems: "flex-start", minWidth: 0, maxWidth: "100%", color: look === "party" ? color.textMuted : audience[look].text }}>
            <span aria-hidden="true" style={{ flex: `0 0 ${DOT}px`, textAlign: "center", color: color.textMuted }}>
              ·
            </span>
            <span style={{ display: "inline-flex", alignItems: "flex-start", gap: space(1.5), minWidth: 0 }}>
              <span style={{ flex: "0 0 auto", height: "1lh", display: "grid", placeItems: "center" }}>
                <Icon name={audience[look].icon} size={12} />
              </span>
              <Words style={{ overflowWrap: "anywhere" }}>{words}</Words>
            </span>
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * The box that names who sees something and opens the sheet that changes it.
 * It is as wide as its words, and long display names end in an ellipsis
 * before the arrow, since the sheet names every reader in full
 * (docs/design/m4-audiences.md, section 8).
 */
export function AudienceBox({ kind, open, children, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-expanded" | "aria-haspopup" | "style"> & { kind: Audience; open: boolean; children: string; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button type="button" {...rest} aria-haspopup="dialog" aria-expanded={open} {...drawn(audienceKinds[kind], stateOf({ chosen: open }), { maxWidth: "100%", minWidth: 0 })}>
      <Icon name={audience[kind].icon} size={16} />
      <Words style={{ textAlign: "start", overflow: "hidden", textOverflow: "ellipsis" }}>{children}</Words>
      <OpenArrow open={open} on="box" />
    </button>
  );
}

/**
 * The same for a part of a page, a secret or a value, as the label over it:
 * the words that would tell it, on the same spot, with the arrow of what
 * opens. It has no box, since it stands inside the part's own frame or right
 * over its field, and its sign stands on the column's edge.
 */
export function AudienceOpen({ kind, open, style, children, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-expanded" | "aria-haspopup"> & { kind: Audience; open: boolean; style?: CSSProperties; children: string; ref?: Ref<HTMLButtonElement> }) {
  const look = audience[kind];
  return (
    <button type="button" data-hangs="" {...rest} aria-haspopup="dialog" aria-expanded={open} {...drawn(kinds.leave, "rest", { flex: "0 1 auto", minWidth: 0, maxWidth: `calc(100% + ${HANG}px)`, marginLeft: -HANG, gap: space(1.5), color: look.text, fontSize: font.small, fontWeight: weight.strong, ...style })} data-kind="open">
      <Icon name={look.icon} size={12} />
      <Words style={{ textAlign: "start", overflow: "hidden", textOverflow: "ellipsis" }}>{children}</Words>
      <OpenArrow open={open} on="their" />
    </button>
  );
}
