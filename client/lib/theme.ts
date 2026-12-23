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
  /** Filled primary buttons, the current step and the current selection. One per area (docs/design/ux-pass.md, rule 5). */
  crest: ACCENT.accent,
  /** Text and icons on crest yellow. */
  ink: ACCENT.onAccent,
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
 * words, with its color and its icon, and never by color alone.
 */
export const audience = {
  /** Only you (the DM), or only me (a player): amber, dashed, with a lock. */
  only: { text: dark.warning, fill: "#24211a", border: "#6b5a2e", line: "dashed", icon: "lock" },
  /** The party: no tint, with an eye. */
  party: { text: color.text, fill: color.bg, border: color.border, line: "solid", icon: "eye" },
  /** Shared with chosen players, named: blue, dashed, with an eye. */
  chosen: { text: "#6fabff", fill: "#1a2230", border: "#2f5f9e", line: "dashed", icon: "eye" },
} as const;

export type Audience = keyof typeof audience;

export const radius = tokens.radius;

export const space = tokens.space;

export const font = {
  ...tokens.font,
  /** A campaign's or a section's name at the top of the main column, as the design canvas draws it. */
  pageTitle: 32,
} as const;

export const weight = tokens.weight;

export const leading = { tight: 1.2, body: 1.5 } as const;

/** Minimum touch target, per Apple's and Google's guidance (docs/design/ux-pass.md, rule 10). */
export const touch = 44;

export const layout = {
  /** Below this width the index leaves the side and opens from a Menu button (docs/design/ux-pass.md, rule 11). */
  narrowBelow: 640,
  sidebarWidth: 256,
  /** A page's text, a list and a campaign's Home. */
  readingWidth: 760,
  /** Settings, forms and the campaign list. */
  formWidth: 560,
  /** What stands beside a page's text, as its details do. */
  asideWidth: 280,
  /** Every page before sign-in, which is one card. */
  signedOutWidth: 400,
} as const;

/**
 * The spaces between things, by how much they belong together
 * (docs/design/ux-pass.md, section 5). client/body.css holds the rhythm of
 * a page's own text.
 */
export const gap = {
  /** Parts of one thing: a label and its field, a title and the line under it. */
  tight: space(1.5),
  /** Neighbors of one kind: buttons in a row, the rows of a list. */
  near: space(2),
  /** One card's heading, words and actions. */
  block: space(3),
  /** The fields of a form, and the cards of a page. */
  field: space(4),
  /** The parts of a page: its title and what it holds, one section and the next. */
  section: space(6),
} as const;

/** The room between a card's edge and what it holds. */
export const cardPadding = space(5);
