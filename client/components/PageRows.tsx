import type { PageListRow } from "#shared/pages.ts";
import { PAGE_TYPES } from "#shared/pageTypes.ts";
import { audienceInWords, audienceLook } from "../lib/audienceWords.ts";
import { AVATAR } from "../lib/coverView.ts";
import { DOT } from "../lib/dot.ts";
import { changedWords, markOf, statusWords } from "../lib/pageWords.ts";
import { statusSeen } from "../lib/pageStatus.ts";
import { pagePath } from "../lib/router.ts";
import { useLayoutFrom } from "../lib/scale.ts";
import { audience, color, font, gap, layout, space, touch, weight } from "../lib/theme.ts";
import { AudienceWord } from "./Audience.tsx";
import { CoverAvatar } from "./coverAvatar.ts";
import { GoArrow, goRow } from "./GoRow.tsx";
import { Icon } from "./Icon.tsx";
import { visuallyHidden } from "./Index.tsx";
import { Link } from "./Link.tsx";
import { MarkedName } from "./MarkedName.tsx";
import type { Guard } from "./rowsInPlace.ts";
import { MARK } from "./sectionIcons.ts";
import { Words } from "./Words.tsx";

/** The rows of a list of pages, a type's or the one on a DM's Home, whose rows name their `types` too. `guard` holds back a press on rows that have just come up. */
export function PageRows({ campaignId, dmCount, rows, types = false, narrow, guard }: { campaignId: string; dmCount: number; rows: readonly PageListRow[]; types?: boolean; narrow: boolean; guard: Guard }) {
  const covers = hasCovers(rows);
  return (
    <ul {...guard} style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: gap.within }}>
      {rows.map((row) => (
        <li key={row.id}>
          <Row campaignId={campaignId} dmCount={dmCount} row={row} covers={covers} types={types} narrow={narrow} />
        </li>
      ))}
    </ul>
  );
}

/** What stands in a row before its words: its edge, then its type's mark, or a cover in a list that has any. */
const ROW = { side: space(3), gap: space(2), coverSide: space(2), coverGap: space(3) } as const;

const hasCovers = (rows: readonly PageListRow[]) => rows.some((row) => row.cover !== null);

/** Where the words of the rows start, from their edge: past their types' marks, or past the covers in a list that has any. */
export const wordsStart = (rows: readonly PageListRow[]) => (hasCovers(rows) ? ROW.coverSide + AVATAR.list + ROW.coverGap : ROW.side + MARK + ROW.gap);

/**
 * A row, the whole of which goes to the page: its cover or its type's
 * mark, then the title with its Status mark, and under it who sees a page
 * that is not the party's, which only a DM is told, its Status word, with
 * a lock or an eye where only some see that Status, and its first Other name.
 * A list of every type together says the type in place of the Status and
 * the name. When it changed stands before the arrow, or on a phone after
 * the rest, on their line where it fits, so eight short rows fit a window.
 * There the title takes a second line too. On a DM's Home, whose rows hold
 * their room while they load, a phone's date has a line of its own in every
 * row, or their height would hang on how long its words are. In a list with
 * a cover in it every row keeps the cover's slot, so the names line up
 * (docs/design/m4b-covers.md, section 5.3).
 */
function Row({ campaignId, dmCount, row, covers, types, narrow }: { campaignId: string; dmCount: number; row: PageListRow; covers: boolean; types: boolean; narrow: boolean }) {
  const status = types ? null : statusWords(row.type, row.status);
  const also = types ? PAGE_TYPES[row.type].label : row.otherName === null ? null : `also ${row.otherName}`;
  // As in every list of pages: under 320 px a word of twelve letters is too long for the line at a larger size.
  const roomy = useLayoutFrom(layout.smallestPhone);
  const changed = <span style={{ flex: !narrow ? "0 0 auto" : types ? "1 0 100%" : "0 1 auto", minWidth: 0, ...(narrow ? {} : { whiteSpace: "nowrap" }), fontSize: font.small, color: color.textMuted }}>{changedWords(row.updatedAt)}</span>;
  const size = covers ? AVATAR.list : MARK;
  return (
    <Link href={pagePath(campaignId, row.id)} {...goRow({ gap: covers ? ROW.coverGap : ROW.gap, minHeight: types ? typesRowHeight(narrow) : touch + space(3), paddingBlock: covers ? space(1.5) : space(2), paddingInlineStart: (covers ? ROW.coverSide : ROW.side) - 1 })}>
      {/* Level with the title, or a cover's middle with the middle of the row's first two lines. */}
      <span style={{ flex: "0 0 auto", display: "flex", alignSelf: "flex-start", marginTop: covers ? 0 : (TITLE_LINE - size) / 2 }}>
        <CoverAvatar campaignId={campaignId} type={row.type} cover={row.cover} size={size} />
      </span>
      <span style={{ flex: "1 1 0", display: "flex", flexDirection: "column", justifyContent: "center", gap: LINES_APART, minWidth: 0, ...(covers ? { minHeight: size } : {}) }}>
        <MarkedName title={row.title} mark={types ? null : markOf(row.type, row.status)} whole={narrow} style={{ fontSize: roomy ? font.input : font.body14, fontWeight: weight.strong, lineHeight: `${TITLE_LINE}px` }} />
        <span style={{ display: "flex", flexWrap: "wrap", columnGap: space(3), fontSize: font.small, lineHeight: `${WORDS_LINE}px`, color: color.textMuted, minWidth: 0 }}>
          {row.audience !== undefined && (
            <AudienceWord kind={audienceLook(row.audience.kind)} quiet>
              {audienceInWords(row.audience, dmCount)}
            </AudienceWord>
          )}
          {(status !== null || also !== null) && (
            <span style={{ minWidth: 0, ...(narrow ? { overflowWrap: "anywhere" } : { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }) }}>
              {status !== null && <Status words={status} {...statusSeen(row.audience ?? PARTYS, row.statusAudience, dmCount)} />}
              {status !== null && also !== null && DOT}
              {also}
            </span>
          )}
          {narrow && changed}
        </span>
      </span>
      {!narrow && changed}
      <GoArrow />
    </Link>
  );
}

/** Who sees a page whose row doesn't say. */
const PARTYS = { kind: "party" } as const;

/** The height of a row's title, how far under it the rest begins, and the height of each line there. */
const TITLE_LINE = 20;
const LINES_APART = 2;
const WORDS_LINE = 18;

/** How tall a row of every type's list is with its edge, one line each for the title, who sees it with its type, and on a phone when it changed. A longer name takes more. */
export const typesRowHeight = (narrow: boolean) => TITLE_LINE + LINES_APART + (narrow ? 2 : 1) * WORDS_LINE + 2 * space(2) + 2;

/** A Status, with the sign and the color of who sees it where only some do, so the list never says it as if everybody knew. */
function Status({ words, look, heard }: { words: string } & ReturnType<typeof statusSeen>) {
  if (look === null) return <>{words}</>;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: space(1.5), color: audience[look].text }}>
      <Icon name={audience[look].icon} size={12} />
      <Words>{words}</Words>
      <span style={visuallyHidden}>{heard}</span>
    </span>
  );
}
