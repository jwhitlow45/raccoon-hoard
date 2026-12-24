import type { ButtonHTMLAttributes, Ref } from "react";
import { audienceKinds, drawn, stateOf } from "../lib/kinds.ts";
import { audience, type Audience, color, font, space, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";
import { OpenArrow } from "./OpenButton.tsx";
import { Words } from "./Words.tsx";

/*
 * Who sees something, always in words with its color and its icon, the lock
 * for what only you see and the eye for the rest (docs/design/ux-pass.md,
 * rule 1). What only tells it is words, and what changes it is a box, so
 * nothing that merely tells looks as if it could be tapped.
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
      <OpenArrow open={open} own />
    </button>
  );
}
