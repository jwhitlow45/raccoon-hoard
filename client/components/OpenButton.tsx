import type { ButtonHTMLAttributes, CSSProperties, Ref } from "react";
import { clicks, drawn, HANG, kinds, stateOf } from "../lib/kinds.ts";
import { color } from "../lib/theme.ts";
import { Spinner } from "./Button.tsx";
import { Icon, type IconName } from "./Icon.tsx";
import { Words } from "./Words.tsx";

/** The arrow of what opens right here: down while shut, up while open. It comes last, after the words and any value or count. */
export function OpenArrow({ open = false, size = 16, own = false }: { open?: boolean; size?: number; /** In the color of the words before it, as on an audience, rather than one step back. */ own?: boolean }) {
  return (
    <span data-arrow={open ? "up" : "down"} style={{ flex: "0 0 auto", display: "inline-flex", color: own ? "inherit" : color.textMuted }}>
      <Icon name={open ? "chevron-up" : "chevron-down"} size={size} />
    </span>
  );
}

/**
 * Shows or hides more right here: a menu, a picker, a form. A box with an
 * arrow after its words, turned up with a light edge while open, and never
 * yellow, since open is not "on". `controls` is the id of what it opens.
 * `words` leaves the box away, for a line of its own such as **Show more**,
 * whose letters then stand on the column's edge. `sign` is what the thing it
 * opens is about, before its words, and a second line of them starts under
 * the first. `end` sets the arrow at the end of a box
 * wider than its words.
 */
export function OpenButton({
  open,
  controls,
  sign,
  words = false,
  end = false,
  disabled = false,
  onClick,
  style,
  children,
  ...rest
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-expanded" | "aria-controls"> & { open: boolean; controls?: string; sign?: IconName; words?: boolean; end?: boolean; ref?: Ref<HTMLButtonElement> }) {
  const state = stateOf({ off: disabled, busy: rest["aria-busy"] === true, chosen: open && !words });
  const place: CSSProperties = words ? { marginLeft: -HANG, ...style } : { ...style };
  return (
    <button
      type="button"
      {...(words ? { "data-hangs": "" } : {})}
      {...rest}
      aria-expanded={open}
      aria-controls={controls}
      aria-disabled={disabled || undefined}
      onClick={(e) => {
        if (!disabled) onClick?.(e);
      }}
      {...drawn(words ? kinds.leave : kinds.open, state, place)}
    >
      {sign !== undefined && <Icon name={sign} size={16} />}
      <Words style={{ overflow: "hidden", textOverflow: "ellipsis", ...(end ? { flex: 1 } : {}), ...(end || sign !== undefined ? { textAlign: "start" } : {}) }}>{children}</Words>
      <OpenArrow open={open} />
    </button>
  );
}

/**
 * The next part of a list, under its rows: words alone with an arrow down.
 * It says nothing of open or shut, since it goes on and never back. `edge`
 * is how far in from the column's edge the rows' words start, which its own
 * letters stand on. Words that say how much is left take a second line where
 * the column is too narrow for one.
 */
export function ShowMore({ edge = 0, busy = false, onClick, children = "Show more" }: { edge?: number; busy?: boolean; onClick: () => void; children?: string }) {
  return (
    <button type="button" data-wraps="" {...(edge < HANG ? { "data-hangs": "" } : {})} aria-busy={busy || undefined} onClick={clicks(busy, onClick)} {...drawn(kinds.leave, stateOf({ busy }), { alignSelf: "flex-start", marginLeft: edge - HANG, maxWidth: `calc(100% - ${edge - HANG}px)` })}>
      <Words style={{ textAlign: "start" }}>{children}</Words>
      {busy ? <Spinner size={16} doing="Loading" /> : <OpenArrow />}
    </button>
  );
}
