import { createContext, useContext, type CSSProperties, type ReactNode } from "react";
import { breaksAnywhere } from "./Form.tsx";
import { useLayoutFrom } from "../lib/scale.ts";
import { cardPadding, color, font, gap, layout, leading, radius, space, touch, weight, wholeLine } from "../lib/theme.ts";

/*
 * The one place a signed-in page takes its width and its place in the
 * window from (docs/design/ux-pass.md, section 5), so every page starts
 * at the same edge and none sets a width of its own
 * (client/lib/pageLayout.test.ts holds the pages to it).
 */

/**
 * Whether the campaign's index stands beside the page, as CampaignShell
 * says. The index gives a page its left edge. Without one the column has
 * nothing to lean on and would hug the window's side, so it is centered.
 */
export const BesideIndex = createContext(false);

/** Room a page keeps under its end for what is fixed over the window's bottom, as the editor's bar on a phone is: the name of the property it sets on the page's root. */
export const PAGE_END_ROOM = "--hoard-page-end-room";

/** `list` for a list and a campaign's Home, `text` for a page, all of it as wide as its text so it has one right edge, `form` for settings, forms and the campaign list. */
const WIDTHS = { list: layout.listWidth, text: layout.textWidth, form: layout.formWidth } as const;

/** Where a page's column stands in the window. A phone's column is as wide as the window lets it be. */
function usePlace(narrow: boolean, width: keyof typeof WIDTHS): { frame: CSSProperties; widest: number | undefined } {
  const beside = useContext(BesideIndex);
  return { frame: { boxSizing: "border-box", display: "flex", justifyContent: beside || narrow ? "flex-start" : "center" }, widest: narrow ? undefined : WIDTHS[width] };
}

/**
 * A page's column, its cards or its parts apart. `aside` is what stands
 * beside it, as a page's details do, and `asideFrom` the least width that
 * leaves the column: with less, the aside goes under it, as wide as the
 * column is.
 */
export function PageColumn({ narrow, width = "list", as: Column = "div", aside, asideFrom, children }: { narrow: boolean; width?: keyof typeof WIDTHS; as?: "div" | "article"; aside?: ReactNode; asideFrom?: number; children: ReactNode }) {
  const { frame, widest } = usePlace(narrow, width);
  const between = space(8);
  const own = layout.asideWidth;
  // All or nothing: the whole row while the frame is too small for both, else the aside's own width.
  const asideBasis = asideFrom === undefined ? `${own}px` : `clamp(min(${own}px, 100%), calc((${asideFrom + between + own}px - 100%) * 999), 100%)`;
  return (
    <div style={{ ...frame, alignItems: "flex-start", flexWrap: asideFrom === undefined ? "nowrap" : "wrap", gap: between, padding: narrow ? `${space(6)}px ${space(4)}px calc(${space(8)}px + var(${PAGE_END_ROOM}, 0px))` : `${space(8)}px ${space(9)}px ${space(10)}px` }}>
      <Column style={{ boxSizing: "border-box", flex: `1 1 min(${asideFrom ?? 0}px, 100%)`, minWidth: 0, maxWidth: widest, display: "flex", flexDirection: "column", gap: gap.between }}>{children}</Column>
      {aside !== undefined && <div style={{ flex: `0 0 ${asideBasis}`, minWidth: 0, maxWidth: widest }}>{aside}</div>}
    </div>
  );
}

/**
 * A page's title at the top of its column, with the line that explains the
 * page under it and the page's one primary action at its end. The action is
 * taller than the title's line, which it would push down from where every
 * other page's title stands, so there it takes the line's height. On a
 * phone (`narrow`) it can wrap onto a line of its own, and keeps its height.
 */
export function PageTitle({ children, line, action, narrow = false }: { children: ReactNode; line?: ReactNode; action?: ReactNode; narrow?: boolean }) {
  const titleStyle = useTitleStyle();
  return (
    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: `${gap.between}px ${gap.within}px`, marginBottom: gap.section - gap.between }}>
      <div style={{ display: "flex", flexDirection: "column", gap: gap.line, minWidth: 0 }}>
        <h1 style={titleStyle}>{children}</h1>
        {line !== undefined && <p style={{ margin: 0, color: color.textMuted, lineHeight: leading.body }}>{line}</p>}
      </div>
      {action && <div style={{ marginBlock: narrow ? 0 : (Math.round(font.pageTitle * leading.tight) - touch) / 2 }}>{action}</div>}
    </div>
  );
}

/**
 * A page's or a campaign's name at the top of its column, whole, with its
 * lines balanced, breaking anywhere rather than running off a phone
 * (section 2, rule 11). Only where a larger interface size leaves a phone
 * less than 320 px is it smaller, so it breaks between words there too. It
 * takes no hyphens, since nobody asked for one in a name.
 */
export function useTitleStyle(size: number = font.pageTitle): CSSProperties {
  const roomy = useLayoutFrom(layout.smallestPhone);
  const fontSize = roomy ? size : font.pageTitleSmall;
  return { ...title, fontSize, lineHeight: wholeLine(fontSize, leading.tight) };
}

const title: CSSProperties = {
  margin: 0,
  fontWeight: weight.bold,
  letterSpacing: "-0.015em",
  textWrap: "balance",
  ...breaksAnywhere,
};

/** The place of what stands over a page, as wide as a form and at the page's own edge. */
function useOverPage(narrow: boolean): { frame: CSSProperties; widest: number | undefined } {
  const { frame, widest } = usePlace(narrow, "form");
  return { frame: { ...frame, padding: narrow ? `${space(4)}px ${space(4)}px 0` : `${space(6)}px ${space(9)}px 0` }, widest };
}

/** A line over a page that says what just happened. */
export function PageNews({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  const { frame, widest } = useOverPage(narrow);
  return (
    <div style={frame}>
      <p role="status" style={{ margin: 0, flex: "1 1 0", maxWidth: widest, lineHeight: leading.body, ...breaksAnywhere }}>
        {children}
      </p>
    </div>
  );
}

/** A card over a page that asks for something first. `narrow` is null inside a column that already has its place. */
export function Banner({ label, narrow, children }: { label: string; narrow: boolean | null; children: ReactNode }) {
  const { frame, widest } = useOverPage(narrow ?? true);
  const card = (
    <section
      aria-label={label}
      style={{ boxSizing: "border-box", flex: "1 1 0", minWidth: 0, maxWidth: widest, padding: cardPadding, borderRadius: radius.lg, background: color.surfaceRaised, border: `1px solid ${color.border}`, display: "flex", flexDirection: "column", gap: gap.between }}
    >
      {children}
    </section>
  );
  if (narrow === null) return <div style={{ display: "flex" }}>{card}</div>;
  return <div style={frame}>{card}</div>;
}
