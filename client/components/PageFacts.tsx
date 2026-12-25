import { Fragment, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { pageWideFields, type Page } from "#shared/pages.ts";
import { OTHER_NAMES, PAGE_TYPES } from "#shared/pageTypes.ts";
import { DOT } from "../lib/dot.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { pagesEntries } from "../lib/pageState.ts";
import { PAGE_WORDS, shownValue } from "../lib/pageWords.ts";
import { color, font, gap, leading, weight, wholeLine } from "../lib/theme.ts";
import { linkTargetPull } from "./Form.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { PageNames } from "./PagesField.tsx";

/** How many facts stand before a page's text. More would push down what the page says. */
const SHOWN = 4;

/** `text` is its value as words alone. */
type Fact = { key: string; label: string; links: boolean; value: ReactNode; text: string };

/** What a page says of itself in its fields, for a reader: each filled field and its Other names. Its Status stands under the title, so it isn't said again. */
function factsOf(page: Pick<Page, "type" | "fields" | "links" | "labels">, calls: LinkCalls): Fact[] {
  return PAGE_TYPES[page.type].fields.flatMap((field): Fact[] => {
    const value = page.fields[field.key];
    if (field.key === "status" || value === undefined) return [];
    const fact = { key: field.key, label: field.label };
    if (field.kind === "pages") {
      const named = pagesEntries(value, field.key, page.links, page.labels);
      if (named.length === 0) return [];
      // A page that the reader can open goes by its title now, which its link shows too, and the rest are words, as Other names are.
      const text = named.map((n) => n.target?.title ?? n.text).join(DOT);
      if (named.every((n) => n.target === null)) return [{ ...fact, links: false, value: text, text }];
      return [{ ...fact, links: true, value: <PageNames named={named} campaignId={calls.campaignId} />, text }];
    }
    if (field.key === OTHER_NAMES) return Array.isArray(value) && value.length > 0 ? [{ ...fact, links: false, value: value.join(DOT), text: value.join(DOT) }] : [];
    const said = shownValue(field, value);
    // A number says nothing without what it counts.
    return [{ ...fact, links: false, value: said, text: field.kind === "number" ? `${field.label} ${said}` : said }];
  });
}

/**
 * A page's details for somebody who writes it, where the window has no room
 * for the panel beside the text (docs/design/ux-pass.md, section 5): one
 * line between the title and the text that says the page's first facts and
 * opens the panel under itself. They are the facts that every reader of the
 * page reads, since the line has no room to say who sees another. `refused`
 * is why a field was not saved, which the line says while the field is out
 * of sight. The screen holds `open`, since the page goes from it for a
 * moment as somebody's role changes, and a text typed there and not saved
 * yet would come back out of sight.
 */
export function DetailsFold({ page, calls, refused, open, setOpen, children }: { page: Page; calls: LinkCalls; refused: string | null; open: boolean; setOpen: (open: boolean) => void; children: ReactNode }) {
  // Once open its fields stay, so a text that wasn't saved is still there the next time.
  const [opened, setOpened] = useState(open);
  const fields = useRef<HTMLDivElement>(null);
  const facts = factsOf({ ...page, fields: pageWideFields(page) }, calls).map((fact) => fact.text).join(", ");
  return (
    <section aria-label={PAGE_WORDS.details}>
      <OpenButton
        open={open}
        controls={FIELDS}
        onClick={() => {
          // A field saves as the focus leaves it, which a tap in Safari doesn't take away.
          const typing = document.activeElement;
          if (open && typing instanceof HTMLElement && fields.current?.contains(typing)) typing.blur();
          setOpened(true);
          setOpen(!open);
        }}
        end
        style={{ width: "100%" }}
      >
        {PAGE_WORDS.details}{" "}
        {!open && refused !== null ? <span style={{ ...first, color: color.dangerText }}>{refused}</span> : facts !== "" && <span style={first}>{facts}</span>}
      </OpenButton>
      {opened && (
        <div ref={fields} id={FIELDS} hidden={!open} style={{ paddingBlock: `${gap.between}px ${gap.section}px`, borderBottom: `1px solid ${color.border}` }}>
          {children}
        </div>
      )}
    </section>
  );
}

const FIELDS = "page-details";
/** After the word **Details** and the space that a screen reader needs between them, one step back. */
const first: CSSProperties = { marginLeft: gap.line, color: color.textMuted, fontWeight: weight.regular };

/**
 * A page's facts between its title and its text, for somebody who only
 * reads and whose window has no room for the panel beside the text
 * (docs/design/ux-pass.md, section 5). Where a person is, is what a player
 * looks up most, and below the text it stood two screens down. Four facts
 * stand there, and **Show all details** opens the rest under itself.
 */
export function PageFacts({ page, calls }: { page: Page; calls: LinkCalls }) {
  const [all, setAll] = useState(false);
  const facts = factsOf(page, calls);
  if (facts.length === 0) return null;
  const more = facts.slice(SHOWN);
  return (
    <section aria-label="Details" style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: gap.within, paddingBlock: gap.between - gap.line, borderBlock: `1px solid ${color.border}` }}>
      <Facts facts={facts.slice(0, SHOWN)} />
      {more.length > 0 && (
        <OpenButton open={all} words controls="more-details" onClick={() => setAll(!all)}>
          {PAGE_WORDS.allDetails}
        </OpenButton>
      )}
      {all && more.length > 0 && <Facts id="more-details" facts={more} />}
    </section>
  );
}

function Facts({ id, facts }: { id?: string | undefined; facts: readonly Fact[] }) {
  return (
    <dl id={id} style={{ margin: 0, width: "100%", display: "grid", gridTemplateColumns: "minmax(min-content, max-content) minmax(0, 1fr)", alignItems: "baseline", gap: `${gap.line}px ${gap.between}px` }}>
      {facts.map((fact, i) => (
        <Fragment key={fact.key}>
          <dt style={{ fontSize: font.small, color: color.textMuted, lineHeight: wholeLine(font.small, leading.body), whiteSpace: "nowrap" }}>{fact.label}</dt>
          {/* A link takes a finger's height, which reaches over a neighbor's words but never over its links. */}
          <dd style={{ ...said, margin: fact.links ? `${facts[i - 1]?.links ? 0 : linkTargetPull}px 0 ${facts[i + 1]?.links ? 0 : linkTargetPull}px` : 0 }}>{fact.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

const said: CSSProperties = { minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" };
