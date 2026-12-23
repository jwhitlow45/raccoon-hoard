import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useLook } from "../lib/look.ts";
import { inLayout } from "../lib/scale.ts";
import { color, font, gap, radius, space, touch, weight } from "../lib/theme.ts";
import { Icon } from "./Icon.tsx";

/**
 * The header over the main column: where you are, as a breadcrumb that ends
 * in an ellipsis when it does not fit, such as the campaign and its
 * section, on a phone in a campaign the Menu button that opens the index,
 * and at the end the account's menu. On a phone a page's trail starts at
 * its section, since three crumbs leave the page's own name a few letters,
 * and the index names the campaign.
 */
export function Header({ crumbs: trail, narrow, onMenu, account }: { crumbs: readonly string[]; narrow: boolean; onMenu: (() => void) | null; account: ReactNode }) {
  const crumbs = narrow ? trail.slice(-2) : trail;
  const here = crumbs.at(-1) ?? "";
  // The width of the page's own crumb, whole, which the breadcrumb asks room for.
  const hereRef = useRef<HTMLLIElement>(null);
  const [hereWidth, setHereWidth] = useState(0);
  const look = useLook();
  useLayoutEffect(() => {
    const measure = () => setHereWidth(Math.ceil(inLayout(hereRef.current?.firstElementChild?.getBoundingClientRect().width ?? 0)));
    measure();
    // The webfont can arrive after the first layout and widen the words.
    void document.fonts?.ready.then(measure);
  }, [here, look]);
  const before = Math.max(0, crumbs.length - 1);
  return (
    <header
      style={{
        display: "flex",
        alignItems: "center",
        gap: gap.within,
        minHeight: 56,
        padding: `${space(2)}px ${narrow ? space(3) : space(6)}px`,
        borderBottom: `1px solid ${color.border}`,
        background: color.surface,
      }}
    >
      {narrow && onMenu && (
        <button
          type="button"
          onClick={onMenu}
          aria-haspopup="dialog"
          style={{
            cursor: "pointer",
            flex: "0 0 auto",
            display: "inline-flex",
            alignItems: "center",
            gap: space(2),
            minHeight: touch,
            minWidth: touch,
            padding: `0 ${space(3)}px`,
            borderRadius: radius.md,
            border: `1px solid ${color.border}`,
            background: color.bg,
            color: color.text,
            fontSize: font.body14,
            fontWeight: weight.strong,
            whiteSpace: "nowrap",
          }}
        >
          <Icon name="menu" size={18} />
          Menu
        </button>
      )}
      {/*
        At least the least of each crumb before the page's and the page's
        own whole, so on a crowded phone the account's button gives up its
        room first. Never past 45% of the header, which leaves Menu and the
        account's button the rest. On a header too small for that too, the
        crumbs give up what is still missing, once the account's button is
        as small as a target may be (`FIRST_TO_SHRINK`).
      */}
      <nav aria-label="Breadcrumb" style={{ flex: `1 1 min(calc(${3 * before}ch + ${before} * ${SEPARATOR} + ${hereWidth}px), 45%)`, minWidth: 0 }}>
        {/* The crumbs before the last give up their room first, so a long campaign name ends in an ellipsis and the page's own name stays whole while it fits. */}
        {crumbs.length > 0 && (
          <ol style={{ listStyle: "none", margin: 0, padding: 0, color: color.textMuted, display: "flex", minWidth: 0 }}>
            {crumbs.slice(0, -1).map((crumb, i) => (
              <li key={i} style={crumbItem(crumb, 1_000, SEPARATOR)}>
                <span style={crumbText}>{crumb}</span>
                <span aria-hidden="true" style={{ flex: `0 0 ${SEPARATOR}`, textAlign: "center", whiteSpace: "nowrap" }}>
                  {"\u00a0/\u00a0"}
                </span>
              </li>
            ))}
            {/*
              Shrinks only once the crumbs before it are at their least, since
              they shrink a thousand times faster. Its basis is its words'
              width rounded up, since a box of the words' own fractional width
              can still draw the ellipsis.
            */}
            <li ref={hereRef} style={{ ...crumbText, ...crumbItem(here, 1, "0px"), display: "block", flexBasis: hereWidth > 0 ? `${hereWidth}px` : "auto" }}>
              <span aria-current="page" style={{ color: color.text, fontWeight: weight.strong }}>
                {here}
              </span>
            </li>
          </ol>
        )}
      </nav>
      {account}
    </header>
  );
}

/** The account button's share of a header's missing room beside the crumbs' share of 1: all of it, until the button is at its least. */
export const FIRST_TO_SHRINK = 1_000_000;

/** The room between two crumbs, which holds their "/". */
const SEPARATOR = "1em";

/**
 * A crumb's words, which end in an ellipsis when its item is narrower than
 * they are. Its flex is set in longhands, as `crumbItem()`'s is, since the
 * page's own crumb sets `flexBasis` beside both, and a shorthand there
 * would reset the basis whenever it changed.
 */
const crumbText = { flexGrow: 0, flexShrink: 1, flexBasis: "auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as const;

/**
 * A crumb's item: it shrinks by `shrink` beside the others, to about one
 * character and the ellipsis, with room for the separator after it, so a
 * crumb never disappears and leaves a bare "/" (docs/design/m2-campaigns.md,
 * section 8). A crumb of 3 characters or fewer is about that narrow
 * already, so it keeps its width and no empty room beside it.
 */
function crumbItem(text: string, shrink: number, separator: string) {
  const long = [...text].length > 3;
  return { display: "flex", flexGrow: 0, flexShrink: long ? shrink : 0, flexBasis: "auto", minWidth: long ? `calc(3ch + ${separator})` : 0 } as const;
}
