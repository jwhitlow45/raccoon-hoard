import { Fragment, useState, type CSSProperties, type ReactNode } from "react";
import type { Page } from "#shared/pages.ts";
import { OTHER_NAMES, PAGE_TYPES } from "#shared/pageTypes.ts";
import type { LinkCalls } from "../lib/linkCalls.ts";
import { pagesEntries } from "../lib/pageState.ts";
import { PAGE_WORDS, shownValue } from "../lib/pageWords.ts";
import { color, font, gap, leading } from "../lib/theme.ts";
import { linkTargetPull } from "./Form.tsx";
import { OpenButton } from "./OpenButton.tsx";
import { PageNames } from "./PagesField.tsx";

/** How many facts stand before a page's text. More would push down what the page says. */
const SHOWN = 4;

type Fact = { key: string; label: string; links: boolean; value: ReactNode };

/** What a page says of itself in its fields, for a reader: each filled field and its Other names. Its Status stands under the title, so it isn't said again. */
function factsOf(page: Page, calls: LinkCalls): Fact[] {
  return PAGE_TYPES[page.type].fields.flatMap((field): Fact[] => {
    const value = page.fields[field.key];
    if (field.key === "status" || value === undefined) return [];
    const fact = { key: field.key, label: field.label };
    if (field.kind === "pages") {
      const named = pagesEntries(value, field.key, page.links, page.labels);
      if (named.length === 0) return [];
      // Pages that the reader can't open are words, as Other names are.
      if (named.every((n) => n.target === null)) return [{ ...fact, links: false, value: named.map((n) => n.text).join(" · ") }];
      return [{ ...fact, links: true, value: <PageNames named={named} campaignId={calls.campaignId} /> }];
    }
    if (field.key === OTHER_NAMES) return Array.isArray(value) && value.length > 0 ? [{ ...fact, links: false, value: value.join(" · ") }] : [];
    return [{ ...fact, links: false, value: shownValue(field, value) }];
  });
}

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
          <dt style={{ fontSize: font.small, color: color.textMuted, lineHeight: leading.body, whiteSpace: "nowrap" }}>{fact.label}</dt>
          {/* A link takes a finger's height, which reaches over a neighbor's words but never over its links. */}
          <dd style={{ ...said, margin: fact.links ? `${facts[i - 1]?.links ? 0 : linkTargetPull}px 0 ${facts[i + 1]?.links ? 0 : linkTargetPull}px` : 0 }}>{fact.value}</dd>
        </Fragment>
      ))}
    </dl>
  );
}

const said: CSSProperties = { minWidth: 0, lineHeight: leading.body, overflowWrap: "anywhere" };
