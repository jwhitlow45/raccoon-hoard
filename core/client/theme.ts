// From raccoon-vtt d2768be0258d client/lib/theme.ts, its shared tokens only:
// the two palettes, the crest accent, radii, spacing, the type scale and the
// weights, at RaccoonVTT's values. Its board tokens, its CSS property names
// and its member colors stay there, with the rest of its theme. Paths in its
// comments are RaccoonVTT's.

/**
 * Design tokens. Components style themselves inline from these (the house
 * convention), and globals.css carries only what an inline style cannot.
 *
 * Dark by default, because the app is mostly a map on a phone at a dim table,
 * with the crest's yellow as the accent. The crest's orange stays in the
 * logo only: the yellow was chosen for the interface (2026-10-14).
 *
 * Each device may pick a light theme instead (This device, Theme, kept by
 * lib/scheme.ts), so the colors that differ live in two palettes below.
 */

/** The two looks a device can show. */
export type Scheme = "dark" | "light";
export const SCHEMES: readonly Scheme[] = ["dark", "light"];

/**
 * The colors that differ by scheme. Each key missing from one palette fails
 * typecheck. The light values hold the same contrasts as the dark ones on
 * their own grounds (docs/design/design-v1-light-theme.md 6.1).
 */
export type Palette = {
  bg: string;
  surface: string;
  surfaceRaised: string;
  /** Card and section separators. Decoration only: it identifies no control. */
  border: string;
  /**
   * The outline that identifies a control with no text of its own: a text,
   * number or select field, a Switch's off track. At least 3:1 against
   * bg, surface and a raised surface, as WCAG 1.4.11 asks (dark: 3.9, 3.6
   * and 3.1).
   */
  controlBorder: string;
  text: string;
  textMuted: string;
  /**
   * The label of a control that cannot act yet. Dim, but still legible:
   * 3.4:1 on a raised surface. A disabled control never fades by opacity,
   * which turned a member's accent into a muddy copy of itself.
   */
  textDisabled: string;
  /**
   * Highlights: the creature whose turn it is (its ring, its row, its
   * name), whispers and similar marks. Never a member's color, so it never
   * follows one into a clash. In dark a pale cream rather than a second
   * yellow, so it reads apart from the crest yellow and every member color
   * beside it, and still bright enough to stand out on a dark or a brown
   * map. In light an amber that reads as text. A fill under ink takes
   * `highlightFill`, which stays cream in both.
   */
  accentSoft: string;
  /** Behind the turn in progress: the tracker's active row, and the strip on a player's own turn. */
  turnTint: string;
  /** Outlines, stripes and fills. Never text, which takes `dangerText`. */
  danger: string;
  /**
   * The text of a destructive button (components/Button.tsx) and any red
   * words. `danger` reads at only about 3.6:1 on a dark raised surface,
   * short of the 4.5:1 that 16 px text needs, so words take this red.
   */
  dangerText: string;
  /** Behind an armed destructive button. */
  dangerTint: string;
  /** The fill of a danger notice, such as "You are offline". */
  dangerFill: string;
  success: string;
  warning: string;
  /** The fill of a warning notice, such as "Reconnecting...". */
  warningFill: string;
  ally: string;
  neutral: string;
  hostile: string;
  /**
   * Bars floating over the map, translucent so the map stays in view. Both
   * schemes lie at 0.92: at 0.88 white art lifted dark's ground enough that
   * a chosen tool's name in a mid-light accent read about 4.1:1.
   */
  overlay: string;
  /** Behind every dialog. */
  scrim: string;
  /**
   * The 1 px ring every mark in a member's raw color wears (a member's dot,
   * a swatch), so a white or yellow dot still shows its edge on a light
   * page. Dark keeps the card separator it had.
   */
  markRing: string;
};

export const PALETTES: Readonly<Record<Scheme, Readonly<Palette>>> = {
  dark: {
    bg: "#16161a",
    surface: "#1f1f25",
    surfaceRaised: "#2a2a32",
    border: "#3a3a44",
    controlBorder: "#76747f",
    text: "#f1efe9",
    textMuted: "#a7a5ad",
    textDisabled: "#7c7a84",
    accentSoft: "#ffe8a3",
    turnTint: "rgba(247, 223, 0, 0.08)",
    danger: "#e5484d",
    dangerText: "#f87171",
    dangerTint: "rgba(229, 72, 77, 0.12)",
    dangerFill: "#3b1214",
    success: "#30a46c",
    warning: "#f5a524",
    warningFill: "#3a2a07",
    ally: "#3e8ef7",
    neutral: "#c9c9c9",
    hostile: "#e5484d",
    overlay: "rgba(22, 22, 26, 0.92)",
    scrim: "rgba(0, 0, 0, 0.6)",
    markRing: "#3a3a44",
  },
  light: {
    bg: "#f3f1ec",
    surface: "#fcfbf8",
    surfaceRaised: "#e9e7e1",
    border: "#d3d0c8",
    controlBorder: "#7a7781",
    text: "#1b1a1f",
    textMuted: "#55535c",
    textDisabled: "#7b7882",
    accentSoft: "#8a4f00",
    turnTint: "rgba(247, 223, 0, 0.2)",
    danger: "#d1343a",
    dangerText: "#b4232a",
    dangerTint: "rgba(209, 52, 58, 0.1)",
    dangerFill: "#fbe4e3",
    success: "#157246",
    warning: "#945400",
    warningFill: "#fbecd2",
    ally: "#1d61c0",
    neutral: "#6d6c73",
    hostile: "#c8333a",
    overlay: "rgba(252, 251, 248, 0.92)",
    scrim: "rgba(20, 18, 24, 0.45)",
    markRing: "#7a7781",
  },
};

/**
 * The crest accent as plain colors, for filled buttons, the chosen option,
 * the focus ring and the selected tool. RaccoonVTT's `theme.color.accent`
 * and its kin fall back to these before any CSS property is set, and
 * lib/accent.ts swaps in the viewing member's own color in a room.
 */
export const ACCENT = {
  /** The crest yellow. */
  accent: "#f7df00",
  /** Text and icons on an accent fill, dark or light by the accent. */
  onAccent: "#1a1206",
  /** The faint fill behind a pressed or chosen control that wears the accent border. */
  accentTint: "rgba(247, 223, 0, 0.14)",
} as const;

export const tokens = {
  radius: { xs: 3, sm: 6, md: 10, lg: 16, pill: 999, round: "50%" },
  space: (n: number) => n * 4,
  font: {
    /** Inter, which each app bundles (lib/interFont.ts). The system fonts after it draw until it loads, and any character it lacks. */
    body: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    mono: 'ui-monospace, "SF Mono", Menlo, monospace',
    /** Tags in dense rows, counters and badges only. Never a sentence. */
    tiny: 11,
    /** Help, details under a title, section labels, tags. */
    small: 13,
    /** Body text, field labels, small buttons. */
    body14: 14,
    /**
     * Inputs, buttons, and the name of a thing: row titles, setting names,
     * pane titles. 16 px minimum on inputs, or iOS zooms the page when one
     * is focused.
     */
    input: 16,
    /** Sheet, dialog and card titles. */
    heading: 18,
    title: 20,
    /** A page's own name: Home, Join, Admin. */
    display: 24,
  },
  weight: { regular: 400, strong: 600, bold: 700 },
} as const;
