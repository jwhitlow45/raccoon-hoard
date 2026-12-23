import type { ButtonHTMLAttributes, ReactNode, Ref } from "react";
import { useTooltip } from "../editor/useTooltip.tsx";
import { drawn, ICON_ALONE, kinds, stateOf } from "../lib/kinds.ts";
import { touch } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";

/** How much of an icon's 24 unit square is empty at its sides, for those that stand alone at the end of a line. */
export const EMPTY: Partial<Record<IconName, number>> = { "trash-2": 3, ellipsis: 3, close: 5 };

/**
 * An icon alone, for a meaning everyone knows: a bin, a cross, three dots.
 * No box, and 44 px to tap, in the colors of its `kind`. `label` is its
 * name, which shows as a tooltip on hover, on keyboard focus and on a long
 * press, since a phone has no hover. At the end of a line it hangs, so that
 * its drawing and not its target stands on the column's edge.
 *
 * `asks` is the question a Remove shows in the icon's place while its next
 * tap acts (AskTwice.tsx).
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
  style,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & { icon: IconName; label: string; kind?: "act" | "remove" | "leave" | "open"; hangs?: boolean; asks?: string | null; children?: ReactNode; ref?: Ref<HTMLButtonElement> }) {
  const tooltip = useTooltip(label, false);
  const look = kinds[`${kind}Icon`];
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
        onClick={(e) => {
          if (!disabled) onClick?.(e);
        }}
        {...drawn(look, stateOf({ off: disabled, busy: rest["aria-busy"] === true, armed: asks !== null, chosen: rest["aria-expanded"] === true }), { width: touch, marginRight: hangs ? -look.hang - ((EMPTY[icon] ?? 0) / 24) * ICON_ALONE : 0, ...style })}
      >
        {asks ?? <Icon name={icon} size={ICON_ALONE} />}
        {children}
      </button>
      {asks === null && tooltip.tip}
    </>
  );
}
