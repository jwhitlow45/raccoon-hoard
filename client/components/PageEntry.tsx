import { useId, type CSSProperties, type ReactNode } from "react";
import type { ListCover } from "#shared/pages.ts";
import { PAGE_TYPES, type PageType, type StatusMark } from "#shared/pageTypes.ts";
import { drawn, kinds } from "../lib/kinds.ts";
import { pagePath } from "../lib/router.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { color, font, gap, layout, leading, lineHeight, space, touch, weight, wholeLine } from "../lib/theme.ts";
import { CoverAvatar } from "./coverAvatar.ts";
import { GoArrow, goRow } from "./GoRow.tsx";
import { Link } from "./Link.tsx";
import { MarkedName } from "./MarkedName.tsx";
import { MARK } from "./sectionIcons.ts";

/** The height of the name and one line under it, a little less than the target, which holds it in its middle. */
const TWO_LINES = 2 * lineHeight;

/** The room between the cover, or the mark, and the words of an entry that goes elsewhere. */
const goGap = (covers: boolean) => (covers ? space(3) : space(2));

/** How far in the words of an entry that goes elsewhere start, past a cover `size` px wide or, in a list without covers, a type's mark. */
export const entryWordsStart = (size: number, covers: boolean) => (covers ? size : MARK) + goGap(covers);

/**
 * A page in a list that says something of it, as **Trash**, **Who knows
 * what** and **Linked from** do: its cover, or its type's mark in the
 * cover's slot (docs/design/m4b-covers.md, section 5.3), its name, with
 * its Status mark in a list that shows them, and its type, and under the
 * name the list's own lines. The whole entry is the
 * link, so the lines can stand close under the name and the target is
 * still 44 px tall. A screen reader hears the name and the type as the
 * link's name, and the lines as its description. With no lines, `null`, the
 * name stands level with the cover alone, and nothing describes it.
 *
 * `go` draws it as what goes elsewhere, with an arrow right at its end: a
 * `row` is a card of its own, and a `line` stands in a card beside what
 * else can be done with the page. There the type goes under a name it has
 * no room beside, and a list in which no page has a cover says so with
 * `covers`, so its marks take a mark's room and not a cover's.
 */
export function PageEntry({ campaignId, pageId, type, cover, size, title, mark = null, lines, go, covers = true, style }: { campaignId: string; pageId: string; type: PageType; cover: ListCover | null; size: number; title: string; mark?: StatusMark | null; lines: ReactNode | null; go?: "row" | "line"; covers?: boolean; style?: CSSProperties }) {
  const id = useId();
  // Beside a cover and the arrow, a word of twelve letters is too long for the line at a larger size there.
  const roomy = useLayoutFrom(layout.smallestPhone);
  const slot = covers ? size : MARK;
  const between = go === undefined ? gap.within : goGap(covers);
  const own: CSSProperties = { gap: between, minWidth: 0, ...style };
  const look =
    go === "row"
      ? goRow({ ...own, paddingInlineStart: (covers ? space(2) : space(3)) - 1 })
      : go === "line"
        ? drawn(kinds.goLine, "rest", { ...own, display: "flex", justifyContent: "flex-start", whiteSpace: "normal", fontSize: "inherit", fontWeight: "inherit" })
        : { style: { display: "flex", alignItems: "flex-start", boxSizing: "border-box", minHeight: touch, padding: `${(touch - TWO_LINES) / 2}px 0`, color: color.text, textDecoration: "none", ...own } satisfies CSSProperties };
  return (
    <Link href={pagePath(campaignId, pageId)} aria-labelledby={`${id}-name`} aria-describedby={lines === null ? undefined : `${id}-lines`} {...look}>
      {/* A cover stands level with the name and the first line, wherever the lines after them end, and a mark with the name
          alone, also in a cover's slot. Where no line follows the name, both stand in the row's middle, as it does. */}
      <span style={{ flex: "0 0 auto", display: "flex", ...(lines === null ? { alignSelf: "center" } : { alignSelf: "flex-start", marginTop: ((cover === null ? lineHeight : TWO_LINES) - slot) / 2 }) }}>
        <CoverAvatar campaignId={campaignId} type={type} cover={cover} size={slot} />
      </span>
      <span style={{ flex: "1 1 0", minWidth: 0, minHeight: covers ? TWO_LINES : undefined, display: "flex", flexDirection: "column", justifyContent: "center" }}>
        <span id={`${id}-name`} style={{ display: "flex", alignItems: go === undefined ? "center" : "baseline", columnGap: gap.within, minWidth: 0, flexWrap: go === undefined ? "nowrap" : "wrap" }}>
          <MarkedName title={title} mark={mark} whole={go !== undefined} style={{ fontWeight: weight.strong, ...(go === undefined ? {} : { fontSize: roomy ? font.input : font.body14, lineHeight: `${lineHeight}px` }) }} />
          {/* A lower line than the name's, or their one baseline would make the row a fraction of a pixel taller. */}
          <span style={{ flex: "0 0 auto", color: color.textMuted, fontSize: font.small, ...(go === undefined ? {} : { lineHeight: wholeLine(font.small, leading.tight) }) }}>{PAGE_TYPES[type].label}</span>
        </span>
        {lines !== null && (
          <span id={`${id}-lines`} style={{ display: "flex", flexDirection: "column", fontSize: font.small, color: color.textMuted, lineHeight: wholeLine(font.small, leading.body), overflowWrap: "anywhere" }}>
            {lines}
          </span>
        )}
      </span>
      {go !== undefined && <GoArrow />}
    </Link>
  );
}
