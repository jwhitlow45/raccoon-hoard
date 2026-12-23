import type { AnchorHTMLAttributes, ButtonHTMLAttributes, CSSProperties, ReactNode, Ref } from "react";
import { drawn, kinds, stateOf } from "../lib/kinds.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { layout, space } from "../lib/theme.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { Link } from "./Link.tsx";

/** What a tap on a button does: the main step of its area, something else now, taking something away, going without changing anything, or typing into the field above. */
export type ButtonKind = "main" | "act" | "remove" | "leave" | "fillIn";

/**
 * A button, of the kind its tap is (docs/design/ux-pass.md, section 6).
 * `main` does what the area is for: crest yellow, one per area (rule 5).
 * `remove` takes something away: red words, and with `armed`, the step that
 * acts, a red edge and tint as well, so the tap that acts never looks like
 * the tap that asks, as RaccoonVTT's `dangerLook` does. `leave` changes
 * nothing, such as **Cancel**: words without a box, which `Foot` puts in
 * their place. `fillIn` types a ready value into the field above it: a flat
 * patch without an edge, since nothing is sent or saved. Every other button
 * is an `act`. Labels never wrap: a label that does not fit gets a shorter
 * word, never a second line (rule 11). Only where a larger interface size
 * lays a small phone out under 320 px, which a word like "password" fills
 * half of, does a label wider than its whole row take one. `sign` is an icon
 * before the label that says what the tap does, one meaning to each
 * (Icon.tsx, `SignName`).
 *
 * `disabled` takes no tap and has no color. The keyboard still reaches it,
 * so words beside it that say what is missing can be its description. While
 * `aria-busy` a button keeps its colors, its size and its focus, and a
 * spinner stands before its words. No state changes a button's size. One
 * whose words change says the `widest` of them, whose room it then holds.
 */
export function Button({
  kind = "act",
  armed = false,
  sign,
  disabled = false,
  type = "button",
  widest,
  onClick,
  style,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: ButtonKind; armed?: boolean; sign?: IconName; widest?: string; ref?: Ref<HTMLButtonElement> }) {
  const busy = rest["aria-busy"] === true;
  const off = disabled || rest["aria-disabled"] === true;
  const roomy = useLayoutFrom(layout.smallestPhone);
  return (
    <button
      type={type}
      {...rest}
      aria-disabled={off || undefined}
      onClick={(e) => {
        // A form sends itself on its button's click, also on Enter in a field, unless the click is stopped.
        if (disabled) e.preventDefault();
        else onClick?.(e);
      }}
      {...drawn(kinds[kind], stateOf({ off, busy, armed }), roomy ? style : { ...TAKES_LINES, ...style })}
    >
      {widest === undefined ? (
        <Label sign={sign} busy={busy}>
          {children}
        </Label>
      ) : (
        <span style={{ display: "inline-grid", justifyItems: "center" }}>
          <span aria-hidden="true" style={{ ...stacked, visibility: "hidden" }}>
            <Label sign={sign} busy={false}>
              {widest}
            </Label>
          </span>
          <span style={stacked}>
            <Label sign={sign} busy={busy}>
              {children}
            </Label>
          </span>
        </span>
      )}
    </button>
  );
}

/** A link to one of the app's own paths, drawn as a button: a main step that is a page of its own, or a way on that leaves this one. */
export function ButtonLink({ kind = "act", style, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; kind?: "main" | "act" }) {
  return <Link {...rest} {...drawn(kinds[kind], "rest", style)} />;
}

/** One of two sets of words on the same spot. */
const stacked: CSSProperties = { gridArea: "1 / 1", display: "inline-flex", alignItems: "center", gap: space(2) };

/** A label wider than its whole row, in a layout under a small phone's. */
const TAKES_LINES: CSSProperties = { maxWidth: "100%", whiteSpace: "normal", paddingBlock: space(1) };

const SIGN = 16;
/** The spinner shows only once a tap has waited this long, so a quick answer never flashes one. globals.css moves the words at the same time. */
const AFTER = "1ms 300ms both";

/** What turns while a tap is on its way. */
export function Spinner({ size, style }: { size: number; style?: CSSProperties }) {
  return (
    <span style={{ display: "inline-flex", animation: `hoard-appear ${AFTER}`, ...style }}>
      <span data-hoard-spinner="" style={{ display: "inline-flex", animation: "hoard-spin 900ms linear infinite" }}>
        <Icon name="loader-circle" size={size} />
      </span>
    </span>
  );
}

/**
 * A button's sign and words. While busy the spinner takes the sign's place,
 * or stands before the words in the room the button has at its sides
 * anyway, the words moved half its width, so the button stays as wide as it
 * was and nothing beside it moves.
 */
function Label({ sign, busy, children }: { sign?: IconName | undefined; busy: boolean; children?: ReactNode }) {
  const spinner = (at: CSSProperties) => <Spinner size={sign === undefined ? 14 : SIGN} style={{ position: "absolute", ...at }} />;
  if (sign !== undefined) {
    return (
      <>
        <span style={{ position: "relative", display: "inline-flex" }}>
          <span style={{ display: "inline-flex", ...(busy ? { animation: `hoard-appear ${AFTER} reverse` } : {}) }}>
            <Icon name={sign} size={SIGN} />
          </span>
          {busy && spinner({ inset: 0 })}
        </span>
        {children}
      </>
    );
  }
  if (!busy) return children;
  return (
    <span style={{ position: "relative", display: "inline-flex", alignItems: "center", animation: `hoard-make-room ${AFTER}` }}>
      {spinner({ right: "100%", marginRight: 6 })}
      {children}
    </span>
  );
}
