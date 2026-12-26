import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { useTooltip } from "../editor/useTooltip.tsx";
import { clicks, drawn, ICON_ALONE, kindName, kinds, SIGN, stateOf } from "../lib/kinds.ts";
import { space, touch } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { Words } from "./Words.tsx";

/** How much of an icon's 24 unit square is empty at its sides, for those that stand alone at the end of a line. */
const EMPTY: Partial<Record<IconName, number>> = { "trash-2": 3, ellipsis: 3, close: 5 };

/**
 * How far the target of an icon alone hangs past its column's edge, so that
 * its drawing ends there. Never further than a phone's page has room at its
 * side, or the page would move sideways under a thumb. A cross, the
 * narrowest drawing, ends 0.75 px inside the edge for that.
 */
export const pastEdge = (icon: IconName, hang: number): number => Math.min(space(4), hang + ((EMPTY[icon] ?? 0) / 24) * ICON_ALONE);

/**
 * An icon alone, for a meaning everyone knows: a bin, a cross, three dots.
 * No box, and 44 px to tap, in the colors of its `kind`. `label` is its
 * name, which shows as a tooltip on hover, on keyboard focus and on a long
 * press, since a phone has no hover. At the end of a line it hangs, so that
 * its drawing and not its target stands on the column's edge.
 *
 * `asks` is the question shown while the next tap acts (AskTwice.tsx). A
 * Remove asks in its own red and keeps its icon before the words, as any
 * red button has one. Any other kind asks as an Act, whose box says that the
 * words are a button, and without its icon, since a cross beside a question
 * reads as No.
 */
export function IconButton({
  icon,
  label,
  kind = "act",
  hangs = true,
  disabled = false,
  asks = null,
  onClick,
  onBlur,
  onClickCapture,
  style,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & { icon: IconName; label: string; kind?: "act" | "remove" | "leave" | "open"; hangs?: boolean; asks?: string | null; children?: ReactNode; ref?: Ref<HTMLButtonElement> }) {
  const tooltip = useTooltip(label, false);
  const own = kinds[`${kind}Icon`];
  const removes = kind === "remove";
  const look = asks !== null && !removes ? kinds.act : own;
  const busy = rest["aria-busy"] === true;
  return (
    <>
      <button
        type="button"
        {...(hangs ? { "data-hangs": "" } : {})}
        {...tooltip.anchor}
        {...rest}
        aria-label={label}
        aria-disabled={disabled || undefined}
        onBlur={(e) => {
          tooltip.anchor.onBlur();
          onBlur?.(e);
        }}
        onClickCapture={(e) => {
          // The lift of a long press that showed the name is no press.
          tooltip.anchor.onClickCapture(e);
          if (!e.isPropagationStopped()) onClickCapture?.(e);
        }}
        onClick={clicks(disabled || busy, onClick)}
        {...drawn(look, stateOf({ off: disabled, busy, armed: asks !== null, chosen: rest["aria-expanded"] === true }), { width: touch, gap: space(2), marginRight: hangs ? -pastEdge(icon, look.hang) : 0, ...style })}
        // Its own name also while it asks as an Act, whose words wrap in a layout under 320 px (globals.css), here into the icon's 44 px.
        data-kind={kindName(own)}
      >
        {(asks === null || removes) && <Icon name={icon} size={asks === null ? ICON_ALONE : SIGN} />}
        {asks !== null && <Words>{asks}</Words>}
        {children}
      </button>
      {asks === null && tooltip.tip}
    </>
  );
}
