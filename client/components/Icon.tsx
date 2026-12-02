import type { ReactNode } from "react";
import { MARK_SHAPES, type Shape } from "./markIcons.ts";

/**
 * The few icons the shell draws. They are Lucide's, path data copied from
 * version 0.525.0 (lucide.dev) and credited in CREDITS.md, because the app
 * ships only existing, openly licensed art (CONTRIBUTING.md, Art). Each
 * keeps Lucide's name, except close, which is Lucide's `x`. A new icon comes
 * from the same set, in its 24 unit box and 2 px round stroke, so they read
 * as one. Each takes the color of the text around it, and none is the only
 * way a meaning is shown: each sits beside its words.
 */
export type IconName = "lock" | "eye" | "menu" | "close" | "skull" | "shield-off" | "circle-question-mark" | "ellipsis";

/** The Status marks' shapes as elements, from markIcons.ts, which the editor's links draw from too. */
function shapes(list: readonly Shape[]): ReactNode {
  return (
    <>
      {list.map(([tag, attrs], i) => (tag === "path" ? <path key={i} {...attrs} /> : <circle key={i} {...attrs} />))}
    </>
  );
}

const PATHS: Record<IconName, ReactNode> = {
  lock: (
    <>
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </>
  ),
  eye: (
    <>
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  menu: <path d="M4 12h16M4 18h16M4 6h16" />,
  close: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  // The Status marks (docs/design/m3-pages.md, section 5.8): Dead, Destroyed and Missing, each beside its words.
  skull: shapes(MARK_SHAPES.dead),
  "shield-off": shapes(MARK_SHAPES.destroyed),
  "circle-question-mark": shapes(MARK_SHAPES.missing),
  // The page's menu, Page actions.
  ellipsis: (
    <>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </>
  ),
};

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flex: "0 0 auto" }}>
      {PATHS[name]}
    </svg>
  );
}

