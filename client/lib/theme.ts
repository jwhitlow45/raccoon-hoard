/**
 * Design tokens. Components style themselves inline from these (the house
 * convention, as in RaccoonVTT), and globals.css carries only what an
 * inline style cannot.
 *
 * The look is RaccoonVTT's dark "Den" look (docs/design/exploration.md,
 * section 10): charcoal surfaces, Inter, crest yellow for the one primary
 * action in an area and for the current selection, cream for links, amber
 * for what only the DM sees and blue for what is shared with chosen
 * players. The values are raccoon-vtt's client/lib/theme.ts at commit
 * d2768be0, until raccoon-core carries them.
 */

export const color = {
  bg: "#16161a",
  surface: "#1f1f25",
  surfaceRaised: "#2a2a32",
  /** Card and section separators. Decoration only: it identifies no control. */
  border: "#3a3a44",
  text: "#f1efe9",
  textMuted: "#a7a5ad",
  /** Filled primary buttons, the current step and the current selection. One per area (docs/design/ux-pass.md, rule 5). */
  crest: "#f7df00",
  /** Text and icons on crest yellow. */
  ink: "#1a1206",
  /** Links. */
  link: "#ffe8a3",
  /** Saved, and other good news. */
  success: "#30a46c",
} as const;

/**
 * The three audiences (docs/design/ux-pass.md, rule 1). Each is shown in
 * words, with its color and its icon, and never by color alone.
 */
export const audience = {
  /** Only you (the DM), or only me (a player): amber, dashed, with a lock. */
  only: { text: "#f5a524", fill: "#24211a", border: "#6b5a2e", line: "dashed", icon: "lock" },
  /** The party: no tint, with an eye. */
  party: { text: color.text, fill: color.bg, border: color.border, line: "solid", icon: "eye" },
  /** Shared with chosen players, named: blue, dashed, with an eye. */
  chosen: { text: "#6fabff", fill: "#1a2230", border: "#2f5f9e", line: "dashed", icon: "eye" },
} as const;

export type Audience = keyof typeof audience;

export const radius = { sm: 6, md: 10, lg: 16, pill: 999, round: "50%" } as const;

export const space = (n: number) => n * 4;

export const font = {
  /** Inter, bundled (lib/interFont.ts). The system fonts after it draw until it loads, and any character it lacks. */
  body: 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  /** Times, counts and modifiers. */
  mono: 'ui-monospace, "SF Mono", Menlo, monospace',
  /** Counts and badges only. Never a sentence. */
  tiny: 11,
  /** Help, details under a title, section labels. */
  small: 13,
  body14: 14,
  /** Inputs, buttons, and the name of a thing. 16 px minimum on inputs, or iOS zooms the page when one is focused. */
  input: 16,
  heading: 18,
  display: 32,
} as const;

export const weight = { regular: 400, strong: 600, bold: 700 } as const;

export const leading = { tight: 1.2, body: 1.5 } as const;

/** Minimum touch target, per Apple's and Google's guidance (docs/design/ux-pass.md, rule 10). */
export const touch = 44;

export const layout = {
  /** Below this width the index leaves the side and opens from a Menu button (docs/design/ux-pass.md, rule 11). */
  narrowBelow: 640,
  sidebarWidth: 256,
} as const;
