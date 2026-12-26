import { ACCENT, PALETTES, tokens } from "#core/client/theme.ts";

/**
 * Design tokens. Components style themselves inline from these (the house
 * convention, as in RaccoonVTT), and globals.css carries only what an
 * inline style cannot.
 *
 * The look is RaccoonVTT's dark "Den" look (docs/design/exploration.md,
 * section 10): charcoal surfaces, Inter, crest yellow for the one primary
 * action in an area and for the current selection, cream for links, amber
 * for what only the DM sees and blue for what is shared with chosen
 * players. The shared tokens come from raccoon-core (core/client/theme.ts),
 * so the two apps keep one palette. What only Raccoon Hoard draws (the
 * audiences' blue, the page types' marks, the layout) is defined here.
 */

const dark = PALETTES.dark;

export const color = {
  bg: dark.bg,
  surface: dark.surface,
  surfaceRaised: dark.surfaceRaised,
  /** Card and section separators. Decoration only: it identifies no control. */
  border: dark.border,
  /** The outline of a field, the edge that shows where it is. At least 3:1 on every ground, as WCAG 1.4.11 asks. */
  controlBorder: dark.controlBorder,
  text: dark.text,
  textMuted: dark.textMuted,
  /** The words of a control that cannot act, at least 3:1. Never a sentence, which takes textMuted. */
  textDisabled: dark.textDisabled,
  /** Filled primary buttons, the current step and the current selection. One per area (docs/design/ux-pass.md, rule 5). */
  crest: ACCENT.accent,
  /** Behind the picked one of a few, whose words are crest too. */
  crestTint: ACCENT.accentTint,
  /** Text and icons on crest yellow. */
  ink: ACCENT.onAccent,
  /** The flat patch of a ready value, in the text's own color so it is seen on every ground, a raised one too. */
  patch: "rgba(241, 239, 233, 0.09)",
  /** Links. */
  link: dark.accentSoft,
  /** Saved, and other good news. */
  success: dark.success,
  /** Red words: a field's error, and the label of a destructive button. 4.5:1 on every ground. */
  dangerText: dark.dangerText,
  /** The outline of a destructive button waiting for its second step. Never text. */
  danger: dark.danger,
  /** Behind that button, over a card. */
  dangerTint: dark.dangerTint,
  /** A QR code's quiet zone, white whatever the theme, since phone cameras read dark modules on white far more reliably than a code drawn inverted. */
  paper: "#ffffff",
} as const;

/**
 * The three audiences (docs/design/ux-pass.md, rule 1). Each is shown in
 * words, with its color and its icon, and never by color alone. `frame` is
 * the line around what an audience reads, a secret's, and `edge` the
 * stronger one of the box that changes the audience, at least 3:1 on every
 * ground, since it shows where a control is.
 */
export const audience = {
  /** Only you (the DM), or only me (a player): amber, dashed, with a lock. */
  only: { text: dark.warning, frame: "#6b5a2e", edge: "#96782f", line: "dashed", icon: "lock" },
  /** The party: no color of its own, with an eye. */
  party: { text: color.text, frame: color.controlBorder, edge: color.controlBorder, line: "solid", icon: "eye" },
  /** Shared with chosen players, named: blue, dashed, with an eye. */
  chosen: { text: "#6fabff", frame: "#2f5f9e", edge: "#4a7fc4", line: "dashed", icon: "eye" },
} as const;

export type Audience = keyof typeof audience;

export const radius = tokens.radius;

export const space = tokens.space;

export const font = {
  ...tokens.font,
  /** A campaign's or a section's name at the top of the main column, as the design canvas draws it. */
  pageTitle: 32,
  /** The same in a layout under `layout.smallestPhone`, where a word of ten letters fills the line at 32. */
  pageTitleSmall: 24,
} as const;

/** The interface's scale as a number, which look.ts sets on the app's root beside its zoom, for the sizes CSS works out from it. */
export const SCALE_PROPERTY = "--hoard-ui";

/** The least a field's letters draw at on the screen, which client/globals.css sets where a finger may tap and nowhere else. */
export const FLOOR_PROPERTY = "--hoard-field-floor";

/**
 * The letters of every field a person types in or picks from. iOS zooms the
 * page into one that draws under 16 px, so where a finger may tap they keep
 * that while the interface is smaller than 100% (docs/design/m6-players.md,
 * section 5.12, D-261223-606).
 */
export const fieldLetters = `max(${font.input}px, calc(var(${FLOOR_PROPERTY}, 0px) / var(${SCALE_PROPERTY}, 1)))`;

export const weight = tokens.weight;

export const leading = { tight: 1.2, body: 1.5 } as const;

/**
 * The height of a line of letters `size` px high that stands over controls,
 * on a whole pixel. The browser rounds a control's box, its words and its
 * sign each by itself, so under a line that ends on a fraction they stand
 * off each other's middle.
 */
export const wholeLine = (size: number, lead: number): string => `${Math.round(size * lead)}px`;

/** The height in px of a line that sets none of its own, as client/globals.css sets it. */
export const lineHeight = 20;

/** Minimum touch target, per Apple's and Google's guidance (docs/design/ux-pass.md, rule 10). */
export const touch = 44;

/** How far in from its end a list fades out while more of it comes: about half a target, so it never looks like a whole one switched off. A row that scrolls sideways keeps the button that the keyboard comes to as far from its end. */
export const fade = space(6);

export const layout = {
  /** Below this width the index leaves the side and opens from a Menu button (docs/design/ux-pass.md, rule 11). */
  narrowBelow: 640,
  /** The narrowest phone at its usual size. Less is only ever a small phone at a larger interface size, down to 246 (docs/design/m6-players.md, section 5.12). */
  smallestPhone: 320,
  /** Up to this width a column ends its forms and steps at the right, its main step as wide as what the way out leaves (docs/design/ux-pass.md, section 6). */
  narrowColumn: 480,
  sidebarWidth: 256,
  /** A list and a campaign's Home. */
  listWidth: 760,
  /** A page: about 85 of its text's letters to a line (client/body.css), past which the eye loses its place on the way back, and as narrow as the formatting bar's one row of buttons allows. */
  textWidth: 680,
  /** Settings, forms and the campaign list. */
  formWidth: 560,
  /** What stands beside a page's text, as its details do. */
  asideWidth: 280,
  /** The least width of a campaign's Home that leaves its card beside it. With less, the card goes under it. */
  homeBesideCard: 480,
  /** Every page before sign-in, which is one card. */
  signedOutWidth: 400,
} as const;

/**
 * The spaces between things, in three steps by how much they belong
 * together (docs/design/ux-pass.md, section 5), and `line` for the parts of
 * one thing. No other size stands between two things, but inside a control,
 * where it is the control's look. client/body.css holds the rhythm of a
 * page's own text.
 */
export const gap = {
  /** Lines that read as one thing: a label over its field, a title over the line that explains it. */
  line: space(1),
  /** Within a group: a heading and what it heads, buttons in a row, chips, the rows of a list. */
  within: space(2),
  /** Between groups: the fields of a form, words and their buttons, the cards of a page. */
  between: space(4),
  /** Between sections: a page's title and what it holds, one part of the page and the next. */
  section: space(6),
} as const;

/** The room between a card's edge and what it holds. A box inside a card or among a page's text, as a step that asks first, takes `gap.between`. */
export const cardPadding = space(5);
