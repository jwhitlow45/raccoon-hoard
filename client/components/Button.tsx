import { useEffect, useRef, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type CSSProperties, type ReactNode, type Ref } from "react";
import { clicks, drawn, kinds, stateOf } from "../lib/kinds.ts";
import { space } from "../lib/theme.ts";
import { working, WORKING_AFTER_MS } from "../lib/working.ts";
import { Icon, type IconName } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { Words } from "./Words.tsx";

/** What a tap on a button does: the main step of its area, something else now, taking something away, going without changing anything, or typing into the field above. */
export type ButtonKind = "main" | "act" | "actQuiet" | "remove" | "leave" | "fillIn";

/**
 * A button, of the kind its tap is (docs/design/ux-pass.md, section 6).
 * `main` does what the area is for: crest yellow, one per area (rule 5).
 * `remove` takes something away: red words, and with `armed`, the step that
 * acts, a red edge and tint as well, so the tap that acts never looks like
 * the tap that asks, as RaccoonVTT's `dangerLook` does. `leave` changes
 * nothing, such as **Cancel**: words without a box, which `Foot` puts in
 * their place. `fillIn` types a ready value into the field above it: a flat
 * patch without an edge, since nothing is sent or saved. Every other button
 * is an `act`, or `actQuiet` without a box where one has no room, as beside
 * the label over a field. A label that does not fit gets a shorter word, never a second
 * line (rule 11), but for the few that globals.css lets break. `sign` is an
 * icon before the label that says what the tap does, one meaning to each
 * (Icon.tsx, `SignName`).
 *
 * `disabled` takes no tap and has no color. The keyboard still reaches it,
 * so words beside it that say what is missing can be its description. While
 * `aria-busy` a button takes no second tap, keeps its colors, its size and
 * its focus, and a spinner stands before its words. `doing` is what a
 * screen reader hears meanwhile, as "Saving". One whose work `mayStop`
 * without the page hearing of it, as when the browser leaves for another
 * site, takes a tap while busy too, or it would wait for good, and what it
 * calls says whether that begins anew. No state changes a button's
 * size. One whose words change says the `widest` of them, whose room it
 * then holds. One whose words hold a name of any length `cuts` them with "…"
 * where its place is too narrow, on its second line in a layout under 320 px
 * (`[data-cuts]` in globals.css), so the name also stands in full beside it.
 */
export function Button({
  kind = "act",
  armed = false,
  sign,
  disabled = false,
  type = "button",
  widest,
  cuts = false,
  mayStop = false,
  doing,
  onClick,
  style,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { kind?: ButtonKind; armed?: boolean; sign?: IconName; widest?: string; cuts?: boolean; mayStop?: boolean; doing?: string; ref?: Ref<HTMLButtonElement> }) {
  const busy = rest["aria-busy"] === true;
  const off = disabled || rest["aria-disabled"] === true;
  return (
    <button
      type={type}
      {...rest}
      aria-disabled={off || undefined}
      data-cuts={cuts ? "" : undefined}
      onClick={clicks(disabled || (busy && !mayStop), onClick)}
      {...drawn(kinds[kind], stateOf({ off, busy, armed }), cuts ? { minWidth: 0, ...style } : style)}
    >
      {widest === undefined ? (
        <Label sign={sign} busy={busy} doing={doing} cuts={cuts}>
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
            <Label sign={sign} busy={busy} doing={doing}>
              {children}
            </Label>
          </span>
        </span>
      )}
    </button>
  );
}

/** A link to one of the app's own paths, drawn as a button: a main step that is a page of its own, or a way on that leaves this one. */
export function ButtonLink({ kind = "act", style, children, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; kind?: "main" | "act" }) {
  return (
    <Link {...rest} {...drawn(kinds[kind], "rest", style)}>
      <Words>{children}</Words>
    </Link>
  );
}

/** One of two sets of words on the same spot. */
const stacked: CSSProperties = { gridArea: "1 / 1", display: "inline-flex", alignItems: "center", gap: space(2) };

const SIGN = 16;
/** The spinner of a button without a sign, and its space to the words. */
const TURNS = 14;
const BESIDE = 6;
/** The spinner shows only once a tap has waited this long, so a quick answer never flashes one. globals.css moves the words at the same time. */
const AFTER = `1ms ${WORKING_AFTER_MS}ms both`;

/**
 * What turns while a tap is on its way, and what a screen reader hears of
 * it. Whoever asked for less motion gets a circle of dots, since the arc
 * standing still reads as a letter C (globals.css shows one of the two).
 */
export function Spinner({ size, doing = "Working", style }: { size: number; doing?: string | undefined; style?: CSSProperties }) {
  const place = useRef<HTMLSpanElement>(null);
  // Anew once it is doing something else, as a sign-in that has its answer and waits for a person's check does.
  useEffect(() => (place.current === null ? undefined : working(place.current, doing)), [doing]);
  return (
    <span ref={place} data-hoard-spinner="" style={{ display: "inline-flex", animation: `hoard-appear ${AFTER}`, ...style }}>
      <Icon name="loader-circle" size={size} />
      <StillCircle size={size} />
    </span>
  );
}

/** Eight dots around a circle, x, y and radius of each, from large to small, so it reads as a turn although nothing moves. RaccoonVTT draws the same one. Three dots in a row would be the sign of a menu. */
const DOTS = [
  [12, 3, 2.75],
  [5.64, 5.64, 2.5],
  [3, 12, 2.2],
  [5.64, 18.36, 1.9],
  [12, 21, 1.6],
  [18.36, 18.36, 1.3],
  [21, 12, 1.1],
  [18.36, 5.64, 1],
] as const;

/** How far the first dot reaches higher than the last ones reach low, halved: down by this, the middle of all that is painted is the middle of the square, as every other sign has it. */
const TOP_HEAVY = 0.575;

function StillCircle({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox={`0 ${-TOP_HEAVY} 24 24`} fill="currentColor" aria-hidden="true" style={{ flex: "0 0 auto" }}>
      {DOTS.map(([cx, cy, r]) => (
        <circle key={`${cx} ${cy}`} cx={cx} cy={cy} r={r} />
      ))}
    </svg>
  );
}

/** A sign, whose place the spinner takes once the tap has waited. */
export function Sign({ name, size, busy, doing }: { name: IconName; size: number; busy: boolean; doing?: string | undefined }) {
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <span style={{ display: "inline-flex", ...(busy ? { animation: `hoard-appear ${AFTER} reverse` } : {}) }}>
        <Icon name={name} size={size} />
      </span>
      {busy && <Spinner size={size} doing={doing} style={{ position: "absolute", inset: 0 }} />}
    </span>
  );
}

/**
 * A button's sign and words. While busy the spinner takes the sign's place,
 * or stands before the words in the room the button has at its sides
 * anyway, the words moved by half of what it takes, so the button stays as
 * wide as it was and nothing beside it moves.
 */
function Label({ sign, busy, doing, cuts = false, children }: { sign?: IconName | undefined; busy: boolean; doing?: string | undefined; cuts?: boolean; children?: ReactNode }) {
  const cut: CSSProperties = cuts ? { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : {};
  if (sign !== undefined) {
    return (
      <>
        <Sign name={sign} size={SIGN} busy={busy} doing={doing} />
        {/* On two lines the words of a button stand centered, which beside a sign would take the first away from it. */}
        <Words style={{ textAlign: "start", ...cut }}>{children}</Words>
      </>
    );
  }
  if (!busy) return <Words style={cut}>{children}</Words>;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: BESIDE, marginInline: -(TURNS + BESIDE) / 2, minWidth: 0 }}>
      <Spinner size={TURNS} doing={doing} />
      <Words style={{ ...cut, animation: `hoard-make-room ${AFTER}` }}>{children}</Words>
    </span>
  );
}
