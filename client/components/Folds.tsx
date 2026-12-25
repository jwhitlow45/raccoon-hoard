import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { drawn, kinds } from "../lib/kinds.ts";
import { cardPadding, color, font, gap, leading, space, weight, wholeLine } from "../lib/theme.ts";
import { card } from "./Form.tsx";
import { OpenArrow } from "./OpenButton.tsx";
import { Words } from "./Words.tsx";

/**
 * A card of lines, each of which opens its own part right under itself
 * (docs/design/ux-pass.md, section 6), for a page that would otherwise show
 * every form at once. A line says what is in it while it is shut.
 */
export function FoldCard({ children }: { children: ReactNode }) {
  // Clipped and not hidden, so nothing in it scrolls by itself when a field takes the focus.
  return <div style={{ ...card(), padding: 0, gap: 0, overflow: "clip" }}>{children}</div>;
}

/**
 * One line of a `FoldCard` and the part it opens. `mark` stands before the
 * `title`, `under` is what the line says in a second row, and `value` what
 * it says at its end, before the arrow, or under the title where that would
 * leave the title little more than a word a line. `holds` is a value that
 * comes while the page is open, whose room the line has from the start, so
 * the title breaks where it did before. A value that `cuts` keeps to one
 * line, for one that can be long and stands whole in the part. A part that
 * was open once stays in the page while its line is shut, so what was typed
 * in it is still there. `whole` is a title that keeps one line wherever the
 * card has the room, with the value under it where both don't fit. `keeps`
 * is a value that changes with what somebody does in the part: the line
 * stays as tall as any value has made it, so nothing under it moves, until
 * the page is opened again. `level` is the heading's. `types` puts the
 * cursor in the part's first field as a tap opens it. A part that shuts with
 * the focus in it gives the focus to its line.
 */
export function Fold({ id, label, title, mark, under, value, holds, cuts = false, keeps = false, open, toggle, types = false, whole = false, level = 3, lineRef, children }: { id: string; label?: string; title: string; mark?: ReactNode; under?: string | undefined; value?: ReactNode; holds?: ReactNode; cuts?: boolean; keeps?: boolean; open: boolean; toggle: () => void; types?: boolean; whole?: boolean; level?: 2 | 3; lineRef?: RefObject<HTMLButtonElement | null>; children: ReactNode }) {
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);
  const ownLine = useRef<HTMLButtonElement>(null);
  const line = lineRef ?? ownLine;
  const part = useRef<HTMLDivElement>(null);
  const tapped = useRef(false);
  useLayoutEffect(() => {
    if (open && tapped.current && types) part.current?.querySelector("input")?.focus();
    if (!open && part.current?.contains(document.activeElement)) line.current?.focus();
    tapped.current = false;
  }, [open, types, line]);
  const [said, setSaid] = useState<readonly string[]>([]);
  if (keeps && typeof value === "string" && !said.includes(value)) setSaid([...said, value]);
  const Heading = `h${level}` as const;
  const says = under === undefined ? null : <span style={{ fontSize: font.small, fontWeight: weight.regular, color: color.textMuted, lineHeight: wholeLine(font.small, leading.body), overflowWrap: "break-word" }}>{under}</span>;
  return (
    <section aria-label={label ?? title} style={{ borderTop: `1px solid ${color.border}`, marginTop: -1, minWidth: 0 }}>
      <Heading style={{ margin: 0, font: "inherit" }}>
        <button
          ref={line}
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => {
            tapped.current = !open;
            toggle();
          }}
          {...drawn(kinds.openLine, "rest", { display: "flex", width: "100%", minHeight: 56, paddingBlock: space(2.5), paddingInline: cardPadding, gap: gap.within + gap.line, outlineOffset: -4, textAlign: "left", whiteSpace: "normal" })}
        >
          {mark}
          <span style={{ flex: "1 1 auto", minWidth: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)" }}>
            <span style={row}>
              <span style={titleOf(whole)}>
                <Words style={titleWords}>{title}</Words>
                {!whole && says}
              </span>
              {(value ?? holds) !== undefined && (
                <Words style={{ ...valueWords, visibility: value === undefined ? "hidden" : undefined, ...(cuts ? { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } : {}) }}>{value ?? holds}</Words>
              )}
              {/* The value stands beside the title alone, so what is said under the two has the whole line. */}
              {whole && says !== null && <span style={{ flex: "1 0 100%", display: "flex", flexDirection: "column", minWidth: 0 }}>{says}</span>}
            </span>
            {said
              .filter((earlier) => earlier !== value)
              .map((earlier) => (
                <span key={earlier} aria-hidden="true" style={{ ...row, visibility: "hidden" }}>
                  <span style={titleOf(whole)}>
                    <Words room={title} style={titleWords} />
                  </span>
                  <Words room={earlier} style={valueWords} />
                </span>
              ))}
          </span>
          <OpenArrow open={open} />
        </button>
      </Heading>
      <div ref={part} id={id} hidden={!open} style={{ padding: `0 ${cardPadding}px ${cardPadding}px` }}>
        {(open || opened) && children}
      </div>
    </section>
  );
}

/** A line's title and its value beside it, or under it where both don't fit. Where a line keeps room for a longer value, the title stays at the top of it, where it was. */
const row: CSSProperties = { gridArea: "1 / 1", minWidth: 0, display: "flex", flexWrap: "wrap", alignItems: "center", alignContent: "flex-start", columnGap: gap.within + gap.line };
const titleOf = (whole: boolean): CSSProperties => ({ flex: whole ? "1 1 auto" : `1 1 ${space(24)}px`, minWidth: "min-content", display: "flex", flexDirection: "column" });
const titleWords: CSSProperties = { fontWeight: weight.bold, lineHeight: wholeLine(font.input, leading.tight) };
const valueWords: CSSProperties = { flex: "0 1 auto", maxWidth: "100%", overflowWrap: "break-word", fontSize: font.small, fontWeight: weight.regular, lineHeight: wholeLine(font.small, leading.tight), color: color.textMuted };
