import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { drawn, kinds } from "../lib/kinds.ts";
import { useLook } from "../lib/look.ts";
import { goBack } from "../lib/navigation.ts";
import { layoutBox, useLayoutFrom } from "../lib/scale.ts";
import { color, gap, layout, space, touch, weight } from "../lib/theme.ts";
import { BackButton } from "./BackButton.tsx";
import { Icon } from "./Icon.tsx";
import { Link } from "./Link.tsx";
import { Words } from "./Words.tsx";

/** A step of the breadcrumb, and where it goes. The last one is where you are, and goes nowhere. */
export type Crumb = { words: string; href?: string };

/**
 * The header over the main column: where you are, as a breadcrumb whose
 * steps before the last go back up to that place, such as the campaign and
 * its section, on a phone in a campaign the Menu button that opens the
 * index, and at the end the account's menu. A path too long for its room
 * ends in an ellipsis. On a wide window the steps before the last give up
 * theirs first, since they are the long ones and the page's own name is
 * why you look. A page of no campaign that people open and leave again,
 * as Account, has the way `back` in the path's place, since its title says
 * the rest. A phone has room for one step back and no more, so
 * CampaignShell leaves the campaign out there, whose home is in Menu, and
 * the page's own name gives way first, since it stands right below as the
 * title. A layout under 320 px, which a larger interface size makes of a
 * phone, has room for that name alone: the way back is in Menu, or outside
 * a campaign in the account's menu.
 */
export function Header({ crumbs, back = false, narrow, onMenu, account }: { crumbs: readonly Crumb[]; back?: boolean; narrow: boolean; onMenu: (() => void) | null; account: ReactNode }) {
  const here = crumbs.at(-1)?.words ?? "";
  const roomy = useLayoutFrom(layout.smallestPhone);
  const steps = roomy ? crumbs.slice(0, -1) : [];
  // The widths of the page's own crumb and of the steps before it, whole, which the breadcrumb asks room for.
  const list = useRef<HTMLOListElement>(null);
  const [widths, setWidths] = useState({ steps: 0, here: 0 });
  const said = [...steps.map((c) => c.words), here].join("\n");
  const look = useLook();
  useLayoutEffect(() => {
    const measure = () => {
      const each = [...(list.current?.querySelectorAll("[data-crumb]") ?? [])].map(wordsWidth);
      setWidths({ steps: each.slice(0, -1).reduce((sum, w) => sum + w, 0), here: each.at(-1) ?? 0 });
    };
    measure();
    // The webfont can arrive after the first layout and widen the words.
    void document.fonts?.ready.then(measure);
  }, [said, look]);
  const before = steps.length;
  const room = narrow ? `${widths.steps}px + ${before} * ${SEPARATOR} + min(${widths.here}px, 4ch)` : `${before} * (max(3ch, ${touch - pastWords(false)}px) + ${SEPARATOR}) + ${widths.here}px`;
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
        <button type="button" onClick={onMenu} aria-haspopup="dialog" {...drawn(kinds.open)}>
          <Icon name="menu" size={18} />
          <Words>Menu</Words>
        </button>
      )}
      {back && (
        // On a phone the header stands 4 px nearer to the window's edge than the page, whose edge the arrow keeps.
        <span style={{ flex: "1 1 auto", display: "flex", marginLeft: narrow ? space(1) : 0 }}>
          <BackButton room={narrow ? space(4) : undefined} onClick={() => goBack("/campaigns")}>
            Back
          </BackButton>
        </span>
      )}
      {/*
        At least the least of each crumb before the page's and the page's
        own whole, or on a phone the steps whole and a few letters of the
        page's, so in a crowded header the account's button gives up its
        room first. Never past 45% of the header, which leaves Menu and the
        account's button the rest. On a header too small for that too, the
        crumbs give up what is still missing, once the account's button is
        as small as a target may be (`FIRST_TO_SHRINK`).
      */}
      <nav aria-label="Breadcrumb" hidden={back} style={{ flex: `1 1 min(calc(${room}), 45%)`, minWidth: 0 }}>
        {crumbs.length > 0 && (
          <ol ref={list} style={{ listStyle: "none", margin: 0, padding: 0, color: color.textMuted, display: "flex", minWidth: 0 }}>
            {steps.map((crumb, i) => (
              <li key={i} style={narrow ? wayBack : crumbItem(crumb.words, 1_000, SEPARATOR, touch - pastWords(i === steps.length - 1))}>
                {crumb.href === undefined ? (
                  <span data-crumb="" style={crumbText}>
                    {crumb.words}
                  </span>
                ) : (
                  <Link data-crumb="" data-hangs="" href={crumb.href} style={{ ...crumbText, ...stepTarget(i === steps.length - 1) }}>
                    {crumb.words}
                  </Link>
                )}
                {/* A width and no flex basis: Safari leaves a basis out as it sizes the step around it, and would cut the step's last letters. */}
                <span aria-hidden="true" style={{ flex: "0 0 auto", width: SEPARATOR, textAlign: "center", whiteSpace: "nowrap" }}>
                  {"\u00a0/\u00a0"}
                </span>
              </li>
            ))}
            {/*
              On a wide window it shrinks only once the crumbs before it are
              at their least, since they shrink a thousand times faster. On
              a phone it alone shrinks. Its basis is its words' width
              rounded up, since a box of the words' own fractional width can
              still draw the ellipsis.
            */}
            <li style={{ ...crumbText, ...crumbItem(here, 1, "0px"), display: "block", flexBasis: widths.here > 0 ? `${widths.here}px` : "auto", color: color.text, fontWeight: weight.strong }}>
              <span data-crumb="" aria-current="page">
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

/** How wide a crumb's words are whole, also where they are cut, and without what a finger hits past them. Rounded up, since `scrollWidth` can round down and cut them. */
function wordsWidth(crumb: Element): number {
  const words = document.createRange();
  words.selectNodeContents(crumb);
  return Math.ceil(layoutBox(words.getBoundingClientRect()).width);
}

/** The room between two crumbs, which holds their "/". */
const SEPARATOR = "1em";

/**
 * What a finger hits of a step: 44 px tall and at least as wide, so past the
 * word's sides, since "Lore" alone is 30 px wide. The page's own name goes
 * nowhere, so the step before it reaches 12 px that way, and one before
 * another step as far as leaves 4 px between them.
 */
function stepTarget(last: boolean): CSSProperties {
  const after = pastEnd(last);
  return { color: color.link, textDecoration: "underline", textUnderlineOffset: 2, boxSizing: "border-box", minWidth: touch, paddingBlock: space(3), paddingLeft: BEFORE, paddingRight: after, marginBlock: -space(3), marginLeft: -BEFORE, marginRight: -after, position: "relative" };
}

/** How far a step's target reaches before its words and past them, and both. */
const BEFORE = space(1);
const pastEnd = (last: boolean) => (last ? space(3) : space(1.5));
const pastWords = (last: boolean) => BEFORE + pastEnd(last);

/** A phone's step back keeps its words whole, up to a share of the path that leaves the page's own name a few letters. */
const wayBack = { display: "flex", flexGrow: 0, flexShrink: 0, flexBasis: "auto", minWidth: 0, maxWidth: "75%" } as const;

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
 * already, so it keeps its width and no empty room beside it. A step keeps
 * `least` px, which its target needs of the row.
 */
function crumbItem(text: string, shrink: number, separator: string, least = 0) {
  const long = [...text].length > 3;
  return { display: "flex", flexGrow: 0, flexShrink: long ? shrink : 0, flexBasis: "auto", minWidth: long ? `calc(max(3ch, ${least}px) + ${separator})` : 0 } as const;
}
