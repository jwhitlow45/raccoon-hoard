/**
 * How every kind of control looks, in every state. The rule behind it: a
 * control's look says what a tap does, before the tap. So a caller picks a
 * kind by what the tap does, never by how important the control is, and
 * takes the whole look with it.
 *
 * Plain style objects with no class names and no CSS text, so an app spreads
 * them into its own components. The colors come in by role and the sizes by
 * name, so two apps with other palettes and other room share one table. No
 * icons are in here: each entry's comment names the sign its kind wears, and
 * each app draws its own.
 *
 * `hover` is for a mouse only, under `@media (hover: hover)`, or a touch
 * screen keeps it on after a tap. An app wires that itself, and `pressed`
 * and `focus` too, since a plain style object holds no selector.
 *
 * This file imports nothing, so it can move between apps word for word.
 */

/** The colors a look is made of, by the part they play. Any CSS color, custom properties included. */
export type KindColors = {
  /** The fill of what is typed into, and of the frame a pick moves in. */
  ground: string;
  /** The faint fill that lifts a box off its ground, and the fill a flat kind takes under a mouse. */
  fill: string;
  /** The flat patch of a ready value. Faint, and still seen on every ground, a raised one too. */
  patch: string;
  /** The outline that identifies a box. At least 3:1 on every ground. */
  edge: string;
  words: string;
  /** Words and signs one step back. At least 4.5:1. */
  wordsQuiet: string;
  /** Words in a sentence that lead somewhere. */
  link: string;
  /** What cannot act now: its words at 3:1 or more, dimmer than `wordsQuiet`, and its edge too faint to pass for `edge`. That edge also draws a card or a bar's box, whose sign is something else. */
  off: { words: string; edge: string };
  /** The main action, and what is chosen or on. `words` stand on the solid `fill`, and `tint` lies behind the fill's own color as words. */
  accent: { fill: string; words: string; tint: string };
  /** What takes something away: its words, its edge once armed, and the tint behind them then. */
  danger: { words: string; edge: string; tint: string };
  /** For an app that colors who can see a thing: only you, the whole party, or players you chose. */
  audiences?: Readonly<Record<AudienceName, AudienceColors>>;
};

export type AudienceName = "private" | "party" | "chosen";
/** A dashed `line` says that not everybody sees the thing, beside the color and the sign. No other control wears one. Solid when left out. */
export type AudienceColors = { edge: string; words: string; line?: "solid" | "dashed" };

/** The sizes a look is drawn at, in px. */
export type KindSizes = {
  /** The least height and width of everything that taps. */
  height: number;
  /** Beside the words, inside a box. */
  side: number;
  letters: number;
  /** A line's name, such as a section's header or a setting's. */
  name: number;
  /** What is typed. Under 16, iOS zooms the page as a field takes the focus. */
  typed: number;
  corner: number;
  /** The least height of a line that spans its column. */
  line: number;
  /** The sign of a control that is an icon alone, a square in the middle of its tap area. */
  sign: number;
  /** How far the tap area of words without a box reaches past them. The first in a line hangs by it, so its letters stand on the edge of what is above. */
  hang: number;
  /** Between two tap areas where one has no box. */
  between: number;
};

/** One size of a compact panel. An app passes its own, or a part of one, for a roomier place. */
export const KIND_SIZES: Readonly<KindSizes> = { height: 44, side: 12, letters: 14, name: 16, typed: 16, corner: 10, line: 48, sign: 20, hang: 12, between: 4 };

/** From the letters of a control without a box to the box beside it. */
export function besideBox(sizes: Pick<KindSizes, "hang" | "between"> = KIND_SIZES): number {
  return sizes.hang + sizes.between;
}

/**
 * The room between things, which says what belongs together. The larger gap
 * is what tells that a new thing starts, so nothing stands between two of
 * these steps.
 */
export const GAPS = {
  /** A label and its field, a title and the line under it: they read as one thing. */
  label: 4,
  /** Inside a group: boxes in a row, rows of a list, a heading and what it heads. */
  group: 8,
  /** One group and the next: a field and the next field, words and the buttons under them. */
  groups: 16,
  /** One section and the next. */
  sections: 24,
  /** In place of `group` in the few dense places an app names. */
  dense: 4,
} as const;

/**
 * The states. `chosen` is the kind's own lasting state: open, on, picked,
 * or the place you are at. `off` cannot act now, and words nearby say why
 * (`reasonLook`), and `offChosen` is what stays chosen while it cannot
 * change. `armed` asks for the second tap. A kind that never has a state
 * draws its `rest` there, so a component can look any state up, and
 * `KIND_STATES` says which are its own.
 */
export type KindState = "rest" | "hover" | "pressed" | "focus" | "chosen" | "off" | "offChosen" | "busy" | "armed";
export const ALL_KIND_STATES: readonly KindState[] = ["rest", "hover", "pressed", "focus", "chosen", "off", "offChosen", "busy", "armed"];

/** What changes with the state: colors only, so a control never changes size. */
export type StateLook = {
  backgroundColor: string;
  borderColor: string;
  color: string;
  /** The ring's color, which is the words' where the accent would lie on itself. It shows only with `outlineStyle`. */
  outlineColor: string;
  /** A second pixel of edge inside the border, the line under a view, or a line's fill past its words: none of them moves anything. */
  boxShadow?: string;
  outlineWidth?: number;
  outlineStyle?: "solid";
  outlineOffset?: number;
};

/** What stays the same in every state. */
export type BoxLook = {
  minHeight: number;
  minWidth: number;
  paddingBlock: number;
  paddingInline: number;
  borderRadius: number;
  borderWidth: number;
  borderStyle: "solid" | "dashed";
  fontSize?: number;
  fontWeight?: number;
  textDecorationLine?: "underline";
};

export type KindLook = Readonly<Record<KindState, Readonly<StateLook>>> & {
  box: Readonly<BoxLook>;
  /** How far the first in a line stands past the edge, so its letters or its sign's square line up with what is above. 0 for a box. A sign's own empty margin comes on top, which the app knows. */
  hang: number;
};

/** One weight for the words of every control, in every state, or a chosen one would grow. */
const STRONG = 600;
const CLEAR = "transparent";
const EDGE = 1;
const FOCUS = { outlineWidth: 2, outlineStyle: "solid", outlineOffset: 2 } as const;
/** Inside a joined frame, and inside a chosen part's edge, where a ring outside would lie under the next part. */
const FOCUS_INSIDE = { ...FOCUS, outlineOffset: -4 } as const;
const secondPixel = (color: string): string => `inset 0 0 0 1px ${color}`;

/** Above and under words that take a second line. One line stands clear of it. */
const WRAPPED = 4;

function box(sizes: KindSizes, own: Partial<BoxLook> = {}): BoxLook {
  return { minHeight: sizes.height, minWidth: sizes.height, paddingBlock: WRAPPED, paddingInline: sizes.side, borderRadius: sizes.corner, borderWidth: EDGE, borderStyle: "solid", fontSize: sizes.letters, fontWeight: STRONG, ...own };
}

type OwnStates = { rest: StateLook; hover: StateLook; pressed: StateLook; off: StateLook; chosen?: StateLook; offChosen?: StateLook; armed?: StateLook };

/** Fills in the states a kind does not have, and its focus and busy, which every kind draws alike. */
function kind(boxLook: BoxLook, states: OwnStates, own: { hang?: number; ring?: object } = {}): KindLook {
  const { rest, off } = states;
  return { box: boxLook, hang: own.hang ?? 0, chosen: rest, armed: rest, offChosen: off, ...states, focus: { ...rest, ...(own.ring ?? FOCUS) }, busy: rest };
}

/**
 * An icon alone, where a box would crowd: in a list, a header or a corner.
 * It takes the colors of its kind, so a Remove looks like a Remove in
 * either form. It hangs by what its tap area leaves beside the sign.
 */
function icon(sizes: KindSizes, colors: OwnStates): KindLook {
  return kind(box(sizes, { paddingInline: 0 }), colors, { hang: (sizes.height - sizes.sign) / 2 });
}

/** A line of a menu, as wide as the menu. Its words are read as a list, so they are regular. The caller stretches it and starts its words at the left. */
function menuLine(sizes: KindSizes, colors: OwnStates): KindLook {
  return kind(box(sizes, { fontWeight: 400 }), colors, { ring: FOCUS_INSIDE });
}

/** Words without a box. The clear edge is part of the hang, so the letters stand on the edge to the pixel. */
function words(sizes: KindSizes, colors: OwnStates): KindLook {
  return kind(box(sizes, { paddingInline: sizes.hang - EDGE }), colors, { hang: sizes.hang });
}

/** The states a kind has of its own. Every kind also rests, takes a mouse, a press and the focus, and can be off. */
export const KIND_STATES = {
  main: ["busy"],
  act: ["busy"],
  actQuiet: ["busy"],
  actIcon: ["busy"],
  actLine: ["busy"],
  remove: ["busy", "armed"],
  removeQuiet: ["busy", "armed"],
  removeIcon: ["busy", "armed"],
  removeLine: ["busy", "armed"],
  leave: [],
  leaveIcon: [],
  add: [],
  open: ["chosen"],
  openIcon: ["chosen"],
  openLine: ["chosen"],
  go: ["chosen"],
  goRow: ["chosen", "busy"],
  goLine: ["chosen", "busy"],
  goLink: [],
  view: ["chosen"],
  choose: ["chosen", "offChosen"],
  chooseApart: ["chosen", "offChosen"],
  pick: ["chosen", "offChosen"],
  turnOn: ["chosen", "offChosen", "busy"],
  turnOnBar: ["chosen", "offChosen", "busy"],
  turnOnWords: ["chosen", "offChosen", "busy"],
  turnOnIcon: ["chosen", "offChosen"],
  type: [],
  fillIn: [],
  step: [],
} as const satisfies Record<string, readonly KindState[]>;

export type KindName = keyof typeof KIND_STATES;

/** Every kind's look, for one palette at one size. */
export function kindLooks(c: KindColors, own: Partial<KindSizes> = {}): Readonly<Record<KindName, KindLook>> {
  const sizes: KindSizes = { ...KIND_SIZES, ...own };
  const { accent, danger } = c;
  /** Over a chosen part: the tint behind the accent's own words and a 2 px edge. */
  const picked: StateLook = { backgroundColor: accent.tint, borderColor: accent.fill, color: accent.fill, outlineColor: c.words, boxShadow: secondPixel(accent.fill) };
  /** What stays chosen while it cannot change keeps an edge, in the color of its words, and loses the accent. */
  const pickedOff: StateLook = { ...flat(c).off, borderColor: c.off.words };
  /** The place you are at: the edge alone, since its words stay what they are. */
  const here: StateLook = { ...picked, backgroundColor: CLEAR, color: c.words };
  const armed: StateLook = { backgroundColor: danger.tint, borderColor: danger.edge, color: danger.words, outlineColor: accent.fill };
  const acts: OwnStates = flat(c);
  /** Armed, a Remove without a box takes the edge all the same. */
  const removes: OwnStates = { ...flat(c, danger.words), armed };
  /** A box that lights when it is on. At rest it is clear inside, where a box that acts is filled. */
  const lights: OwnStates = {
    ...boxed(c),
    rest: { ...boxed(c).rest, backgroundColor: CLEAR },
    off: { ...boxed(c).off, backgroundColor: CLEAR },
    chosen: picked,
    offChosen: pickedOff,
  };
  const line = (own: Partial<BoxLook> = {}) => box(sizes, { minHeight: sizes.line, paddingInline: 0, borderRadius: 0, borderWidth: 0, fontSize: sizes.name, ...own });
  const patch = (borderColor: string): StateLook => ({ ...flat(c).rest, backgroundColor: c.patch, borderColor });
  const main: StateLook = { backgroundColor: accent.fill, borderColor: accent.fill, color: accent.words, outlineColor: c.words };
  return {
    /**
     * Does what this area is for. At most one in a card, dialog or sheet.
     * Sign: the solid accent, which nothing else that acts wears.
     */
    main: kind(box(sizes), {
      rest: main,
      hover: { ...main, borderColor: c.words },
      pressed: { ...main, borderColor: c.words, boxShadow: secondPixel(c.words) },
      off: boxed(c).off,
    }),
    /**
     * Does something now, and is named by a verb. Sign: a box with a clear
     * edge. Three dots end its words where it asks for more first.
     */
    act: kind(box(sizes), boxed(c)),
    /**
     * An Act that helps a value beside it: Copy, Show password, Select all.
     * Sign: its own icon before its words, always, since a Leave is words
     * alone. Never what a card is for, and never two in a row.
     */
    actQuiet: words(sizes, acts),
    actIcon: icon(sizes, acts),
    actLine: menuLine(sizes, acts),
    /**
     * Takes something away. It asks first or offers Undo, always. Sign: red
     * words, and before them a sign of what goes, since red alone is no sign
     * for who can't see it. Armed, its own words are a question.
     */
    remove: kind(box(sizes), { ...boxed(c, danger.words), armed }),
    /** A Remove at the end of the line of the value it is about. Sign: red words and what stands before them. */
    removeQuiet: words(sizes, removes),
    removeIcon: icon(sizes, removes),
    removeLine: menuLine(sizes, removes),
    /**
     * Shows or hides more right here: a menu, a picker, a drawer. Sign: an
     * arrow down after the words, turned up while open. Open is not on, so it
     * never wears the accent.
     */
    open: opens(c, sizes),
    /** The three dots of a row, or the three lines of a page's menu: they stand for the arrow. */
    openIcon: icon(sizes, { ...flat(c), chosen: { ...flat(c).hover, borderColor: c.words } }),
    /** An Open that is a line of its column: the header of a part that folds. Sign: the arrow at the line's end, the last thing in it. */
    openLine: kind(line(), lined(c)),
    /**
     * Backs out or closes: Cancel, Back, Close, and a Done where all is saved.
     * Also takes a line out of a list where what it names stands on elsewhere.
     * Deletes nothing. Sign: words alone beside another control, or a cross,
     * or in a header an arrow left.
     */
    leave: words(sizes, flat(c)),
    leaveIcon: icon(sizes, flat(c)),
    /** Puts in an empty place to fill, and saves nothing yet. Sign: a plus before quiet words, on the edge of the things it adds to. */
    add: words(sizes, flat(c, c.wordsQuiet)),
    /**
     * Takes you to something else, and changes nothing. Sign: an arrow right
     * after the words, or an arrow out of a box where it leaves the app.
     */
    go: words(sizes, { ...flat(c), chosen: here }),
    /** A Go that is a card of a list. */
    goRow: kind(box(sizes, { paddingBlock: 8, fontSize: sizes.name }), { ...boxed(c, c.words, c.off.edge), off: flat(c).off, chosen: { ...picked, color: c.words } }),
    /** A Go that is a line of its column, with no box. */
    goLine: kind(line({ paddingBlock: 4 }), { ...lined(c), chosen: { ...lined(c).rest, color: accent.fill } }),
    /** A Go in a sentence. Sign: the underline. It keeps the type of its sentence. */
    goLink: kind(
      { minHeight: 0, minWidth: 0, paddingBlock: 0, paddingInline: 0, borderRadius: 0, borderWidth: 0, borderStyle: "solid", textDecorationLine: "underline" },
      { rest: { ...flat(c, c.link).rest }, hover: { ...flat(c).rest }, pressed: { ...flat(c).rest }, off: flat(c).off },
    ),
    /**
     * Shows another part in the same place, and sets nothing. Sign: a line
     * under the one shown. No box, or it would pass for a Choose one.
     */
    view: kind(box(sizes, { borderRadius: 0 }), { ...flat(c, c.wordsQuiet), chosen: { ...flat(c).rest, boxShadow: `inset 0 -3px 0 ${accent.fill}` } }, { ring: FOCUS_INSIDE }),
    /**
     * Moves the pick: exactly one always holds, at once. Sign: one frame
     * around all (`kindParts`), and a ring on the picked one, with no check.
     */
    choose: kind(box(sizes), { ...joined(c), chosen: picked, offChosen: pickedOff }, { ring: FOCUS_INSIDE }),
    /**
     * The same where none picked is a usual state and a second tap clears the
     * pick, such as Adv and Dis. Sign: boxes 4 px apart (`GAPS.dense`), since
     * a frame says that one always holds.
     */
    chooseApart: kind(box(sizes), lights),
    /**
     * Puts one of many in or out: a filter, a person. Sign: a pill, with a
     * check before the words when in. Each side keeps half of the check's
     * room (`CHECK`). Once in, an app takes that half off both sides and puts
     * the check there, so check and words stand in the middle as one group
     * and a pill never changes width.
     */
    pick: kind(box(sizes, { paddingInline: sizes.side + CHECK_ROOM, borderRadius: 999 }), lights),
    /** Turns one thing on or off, at once, and is named for what on means. Sign: a switch at the end of its line. */
    turnOn: kind(line({ paddingBlock: 4 }), { ...lined(c), chosen: { ...lined(c).rest, outlineColor: c.words } }),
    /**
     * The same in a tool's bar. Sign: one icon in two forms before words that
     * stay, such as an eye and a crossed eye. On also has the ring and the
     * tint.
     */
    turnOnBar: kind(box(sizes), lights),
    /** The same in a bar where no icon has two such forms. Sign: a small switch after the words, and no box around the two, since a switch in a button reads as two controls. */
    turnOnWords: words(sizes, flat(c)),
    /** The same as an icon in a text's bar, such as bold. Sign: the lit icon. */
    turnOnIcon: kind(box(sizes, { paddingInline: 0 }), { ...flat(c), chosen: picked, offChosen: pickedOff }),
    /** Takes words or a number. Sign: a field in the ground's color with a clear edge. */
    type: kind(box(sizes, { minWidth: 0, fontSize: sizes.typed, fontWeight: 400 }), { ...boxed(c), rest: typed(c), hover: { ...typed(c), borderColor: c.wordsQuiet }, pressed: { ...typed(c), borderColor: c.wordsQuiet }, off: { ...boxed(c).off, backgroundColor: c.ground } }),
    /** Types a ready value into the field beside it, and never stays marked. Sign: a flat patch with no edge. The patch stays under a mouse, since the raised fill is the ground itself on a raised card. */
    fillIn: kind(box(sizes), { rest: patch(CLEAR), hover: patch(c.edge), pressed: patch(c.words), off: flat(c).off }),
    /** Moves one number up or down: the minus and the plus of one frame (`kindParts`) around the value. */
    step: kind(box(sizes, { paddingInline: 0 }), joined(c), { ring: FOCUS_INSIDE }),
  };
}

/** A pill's check, or its cross, and the room from it to the words, in px. It never shrinks: a name too long for the line ends in dots. */
export const CHECK = { size: 14, gap: 6 } as const;
/** What each side of a pill keeps of that room while no check is in it. */
export const CHECK_ROOM = (CHECK.size + CHECK.gap) / 2;

/** Words with no box: clear at rest, the raised fill under a mouse, and an edge as well under a press. */
function flat(c: KindColors, words: string = c.words) {
  const at = (backgroundColor: string, borderColor: string, color: string = words): StateLook => ({ backgroundColor, borderColor, color, outlineColor: c.accent.fill });
  return { rest: at(CLEAR, CLEAR), hover: at(c.fill, c.fill), pressed: at(c.fill, c.edge), off: at(CLEAR, CLEAR, c.off.words) };
}

/** A part of a joined frame. Under a mouse its edge stays clear, so the frame's own line is not covered. */
function joined(c: KindColors) {
  const look = flat(c);
  return { ...look, hover: { ...look.hover, borderColor: CLEAR } };
}

/** A line with no sides of its own: its fill reaches past its words, which stay on the column's edge. */
function lined(c: KindColors) {
  const { rest, off } = flat(c);
  const under = (backgroundColor: string): StateLook => ({ ...rest, backgroundColor, boxShadow: `-8px 0 0 ${backgroundColor}, 8px 0 0 ${backgroundColor}` });
  return { rest, off, hover: under(c.fill), pressed: under(c.patch) };
}

function typed(c: KindColors): StateLook {
  return { backgroundColor: c.ground, borderColor: c.edge, color: c.words, outlineColor: c.accent.fill };
}

/** One of a frame's two states, or one of the four of a switch or a tick box. */
export type PartLook = { backgroundColor: string; borderColor: string };
export type OnOff = "rest" | "chosen" | "off" | "offChosen";

/**
 * The parts that belong to a kind and are no control of their own.
 *
 * `frame` is the one outline around a Choose one or a Step, and `frameOff`
 * the same while none of it can change. `wrong` is a Type whose value cannot
 * be, with an edge as red as the words below that say why. The switch's `knob` stands at its start while off
 * and at its end while on, in every state. `tick` is the box of a form that
 * waits for its button, with a check in it once ticked.
 */
export function kindParts(c: KindColors) {
  const { accent, off } = c;
  return {
    frame: { backgroundColor: c.ground, borderColor: c.edge },
    frameOff: { backgroundColor: c.ground, borderColor: off.edge },
    wrong: { ...typed(c), borderColor: c.danger.words },
    track: {
      rest: { backgroundColor: c.fill, borderColor: c.edge, knob: c.wordsQuiet },
      chosen: { backgroundColor: accent.fill, borderColor: accent.fill, knob: accent.words },
      off: { backgroundColor: c.fill, borderColor: off.edge, knob: off.words },
      offChosen: { backgroundColor: c.fill, borderColor: off.edge, knob: off.words },
    },
    tick: {
      rest: { backgroundColor: c.ground, borderColor: c.edge, check: CLEAR },
      chosen: { backgroundColor: accent.fill, borderColor: accent.fill, check: accent.words },
      off: { backgroundColor: c.fill, borderColor: off.edge, check: CLEAR },
      offChosen: { backgroundColor: c.fill, borderColor: off.edge, check: off.words },
    },
  } as const satisfies { frame: PartLook; frameOff: PartLook; wrong: StateLook; track: Record<OnOff, PartLook & { knob: string }>; tick: Record<OnOff, PartLook & { check: string }> };
}

/** A box at rest, off, under a mouse and under a press. Off keeps its shape. */
function boxed(c: KindColors, words: string = c.words, edge: string = c.edge) {
  const at = (borderColor: string, color: string = words): StateLook => ({ backgroundColor: c.fill, borderColor, color, outlineColor: c.accent.fill });
  return { rest: at(edge), hover: at(c.wordsQuiet), pressed: at(c.words), off: at(c.off.edge, c.off.words) };
}

function opens(c: KindColors, sizes: KindSizes, audience?: AudienceColors): KindLook {
  const look = boxed(c, audience?.words, audience?.edge);
  return kind(box(sizes, { borderStyle: audience?.line ?? "solid" }), { ...look, chosen: look.pressed });
}

/**
 * Who can see a thing, where the sign that says so also opens the choice: an
 * Open in the audience's own color, with its sign and its name in words.
 */
export function audienceLooks(c: KindColors & Required<Pick<KindColors, "audiences">>, own: Partial<KindSizes> = {}): Readonly<Record<AudienceName, KindLook>> {
  const of = (name: AudienceName) => opens(c, { ...KIND_SIZES, ...own }, c.audiences[name]);
  return { private: of("private"), party: of("party"), chosen: of("chosen") };
}

/** The words that say why something is off or what is missing, near it. */
export function reasonLook(c: Pick<KindColors, "wordsQuiet">): { color: string; fontSize: number } {
  return { color: c.wordsQuiet, fontSize: 13 };
}
