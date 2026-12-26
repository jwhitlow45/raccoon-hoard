import type { CSSProperties } from "react";
import { type AudienceColors, audienceLooks, KIND_SIZES, type KindColors, type KindLook, type KindName, kindParts, type KindState, kindLooks } from "./kindLooks.ts";
import { type Audience, audience, color, space, weight } from "./theme.ts";

/*
 * The app's own kinds of control (docs/design/ux-pass.md, section 6): the
 * looks of kindLooks.ts in the theme's colors, and what turns one into an
 * inline style. A component asks for a kind by what a tap does and takes
 * the whole look, so no page has colors of its own for a control.
 */

const audienceColors = ({ edge, text, line }: (typeof audience)[Audience]): AudienceColors => ({ edge, words: text, line });

/** The theme's colors by the part they play in a control's look. */
export const KIND_COLORS = {
  ground: color.bg,
  fill: color.surfaceRaised,
  patch: color.patch,
  edge: color.controlBorder,
  words: color.text,
  wordsQuiet: color.textMuted,
  link: color.link,
  off: { words: color.textDisabled, edge: color.border },
  accent: { fill: color.crest, words: color.ink, tint: color.crestTint },
  danger: { words: color.dangerText, edge: color.danger, tint: color.dangerTint },
  audiences: { private: audienceColors(audience.only), party: audienceColors(audience.party), chosen: audienceColors(audience.chosen) },
} satisfies KindColors;

/** The 12 px that words without a box reach past their letters. The first of them in a line stands that far past the column's edge, so its letters stand on it. */
export const HANG = KIND_SIZES.hang;

/** A plus is painted this far inside its own 16 px box, so what starts with one hangs by it as well. */
export const SIGN_INSET = 3;

/** A sign beside a button's words is drawn this large. */
export const SIGN = 16;

/** An icon that is a control by itself is drawn this large. */
export const ICON_ALONE = 18;

const looks = kindLooks(KIND_COLORS, { side: space(4), sign: ICON_ALONE });
// An Open's arrow stands as far from its box's end as the arrow of a list to pick from does.
const { open, type } = kindLooks(KIND_COLORS, { side: space(3) });

export const kinds: Readonly<Record<KindName, KindLook>> = { ...looks, open, type };

/** What belongs to a kind and is no control of its own: a frame, a switch, a tick box and a circle to pick. */
export const parts = kindParts(KIND_COLORS);

/** A field whose value cannot be. Its red edge stays under a mouse. */
export const wrongField: KindLook = { ...kinds.type, rest: parts.wrong, hover: parts.wrong, pressed: parts.wrong };

const boxes = audienceLooks(KIND_COLORS, { side: space(3) });
/** The box that names who sees something and changes it: an Open in that audience's own color and line. */
export const audienceKinds: Readonly<Record<Audience, KindLook>> = { only: boxes.private, party: boxes.party, chosen: boxes.chosen };

/** A menu's signs are drawn this large. */
export const MENU_SIGN = 18;

/**
 * The lines of a menu, an Act or a Remove. A menu's box has the raised
 * fill, on which the raised fill of a line under a mouse would not show, so
 * the lines take the patch there. Their words are as strong as a button's.
 */
const inMenu = kindLooks({ ...KIND_COLORS, fill: color.patch }, { side: space(2.5) - 1 });
const strong = (look: KindLook): KindLook => ({ ...look, box: { ...look.box, fontWeight: weight.strong } });
export const menuLines = {
  actLine: strong(inMenu.actLine),
  removeLine: strong(inMenu.removeLine),
  /** One of a few in a menu, with the ring of a pick on the one that stands. */
  chooseLine: strong({ ...inMenu.actLine, chosen: looks.choose.chosen }),
} as const;

const nameOf = new Map([...Object.entries(kinds), ...Object.entries(menuLines), ["type", wrongField] as const, ...Object.values(audienceKinds).map((look) => ["open", look] as const)].map(([name, look]) => [look, name]));

/** What `data-kind` says of a look, for the rules of globals.css. */
export const kindName = (look: KindLook): string | undefined => nameOf.get(look);

/** A state of kindLooks.ts, or armed or chosen while a tap is on its way. */
export type DrawnState = KindState | "busyArmed" | "busyChosen";

/**
 * The state a control is drawn in. Busy comes before off, since what is on
 * its way is still the step that was tapped, and off before armed. What is
 * armed or chosen stays so while it is busy, or a tap would take the red of
 * a Remove or the ring of a pick away before its answer is there.
 */
export function stateOf(now: { off?: boolean; busy?: boolean; armed?: boolean; chosen?: boolean }): DrawnState {
  if (now.busy) return now.armed ? "busyArmed" : now.chosen ? "busyChosen" : "busy";
  if (now.off) return now.chosen ? "offChosen" : "off";
  if (now.armed) return "armed";
  return now.chosen ? "chosen" : "rest";
}

type PointerVar = `--kind-${"hover" | "press"}-${"fill" | "edge" | "shadow"}`;

/** What a pointer changes, as the custom properties client/globals.css reads, since an inline style cannot say "under the mouse". */
function pointerVars({ hover, pressed }: KindLook): Record<PointerVar, string> {
  return {
    "--kind-hover-fill": hover.backgroundColor,
    "--kind-hover-edge": hover.borderColor,
    "--kind-hover-shadow": hover.boxShadow ?? "none",
    "--kind-press-fill": pressed.backgroundColor,
    "--kind-press-edge": pressed.borderColor,
    "--kind-press-shadow": pressed.boxShadow ?? "none",
  };
}

/**
 * A control's click, refused while it is off or its last tap is on its way,
 * so two quick taps send one request. The refused click is stopped, since a
 * form sends itself on its button's click, also on Enter in a field.
 */
export function clicks<E extends { preventDefault(): void }>(refused: boolean, onClick: ((event: E) => void) | undefined): (event: E) => void {
  return (event) => {
    if (refused) event.preventDefault();
    else onClick?.(event);
  };
}

type Drawn = { style: CSSProperties; "data-kind"?: string | undefined; "data-at-rest"?: ""; "data-chosen"?: ""; "data-off"?: "" };

/** What lays out the words and the sign of a button or a link. */
const AS_BUTTON: CSSProperties = { flex: "0 0 auto", display: "inline-flex", alignItems: "center", justifyContent: "center", gap: space(2), whiteSpace: "nowrap", textDecorationLine: "none" };

/**
 * What a button or a link of a kind takes to be drawn in a state, with the
 * place's own `style` over it. `data-at-rest` is what globals.css draws
 * under a pointer: only a control at rest changes there, so one that is
 * open, chosen, armed or off keeps saying so. The ring is the look's
 * `outlineColor`, which globals.css draws on keyboard focus alone.
 * `data-kind`, `data-chosen` and `data-off` are for forced colors, which
 * take the fills and the shadows away and with them what those say.
 */
export function drawn(look: KindLook, state: DrawnState = "rest", style: CSSProperties = {}): Drawn {
  return inState(look, state, { cursor: state === "off" || state === "offChosen" ? "default" : state.startsWith("busy") ? "progress" : "pointer", ...AS_BUTTON }, style);
}

/** The same for a field or a list to pick from, which the browser lays out and gives its cursor. */
export function drawnField(look: KindLook, state: DrawnState = "rest", style: CSSProperties = {}): Drawn {
  return inState(look, state, {}, style);
}

function inState(look: KindLook, state: DrawnState, layout: CSSProperties, style: CSSProperties): Drawn {
  const { backgroundColor, borderColor, color: words, outlineColor, boxShadow } = look[state === "busyArmed" ? "armed" : state === "busyChosen" ? "chosen" : state];
  const own: CSSProperties = {
    ...layout,
    boxSizing: "border-box",
    ...look.box,
    backgroundColor,
    borderColor,
    color: words,
    outlineColor,
    outlineOffset: look.focus.outlineOffset ?? 0,
    boxShadow: boxShadow ?? "none",
  };
  const kind = { "data-kind": kindName(look) };
  if (state === "rest") return { ...kind, "data-at-rest": "", style: { ...pointerVars(look), ...own, ...style } };
  return {
    ...kind,
    ...(state === "chosen" || state === "busyChosen" || state === "offChosen" ? { "data-chosen": "" } : {}),
    ...(state === "off" || state === "offChosen" ? { "data-off": "" } : {}),
    style: { ...own, ...style },
  };
}
