import { pageWideFields, type Page, type PageAudience } from "#shared/pages.ts";
import type { StatusMark } from "#shared/pageTypes.ts";
import { onlyDms, playersWords } from "./audienceWords.ts";
import { markOf, statusWords } from "./pageWords.ts";
import { itemAudience } from "./revealWords.ts";
import type { Audience } from "./theme.ts";

/**
 * A page's Status as the line under its title says it: its word with the
 * page's mark. A DM's line names more where not everybody who reads the
 * page reads that word (docs/design/m4-audiences.md, section 8): `look` is
 * the color and sign of who does, `heard` the same for a screen reader, and
 * `others` what the rest reads, "the party sees Alive", so no Status only
 * some see is said as if everybody knew it.
 */
export type PageStatus = { words: string; mark: StatusMark | null; others: string | null } & Seen;

/** The color and sign of who reads a Status, null where everybody who reads the page does, and what a screen reader hears of it. */
type Seen = { look: Audience | null; heard: string };

/** How a Status says who sees it, on its page and in a DM's list. */
export function statusSeen(seenBy: PageAudience | null | undefined, dmCount: number): Seen {
  if (seenBy == null || seenBy.kind === "party") return { look: null, heard: "" };
  if (seenBy.kind === "dms") return { look: "only", heard: `, ${onlyDms(dmCount)} see it` };
  return { look: "chosen", heard: `, shared with ${playersWords((seenBy.readers ?? []).map((r) => r.displayName))}` };
}

export function pageStatus(page: Pick<Page, "type" | "fields" | "values" | "secrets" | "audience">, dmCount: number): PageStatus | null {
  const read = page.fields.status;
  const words = statusWords(page.type, typeof read === "string" ? read : null);
  if (words === null) return null;
  const mark = markOf(page.type, read as string);
  const seenBy = itemAudience(page, { kind: "field", key: "status" });
  if (seenBy === null || seenBy.kind === "party") return { words, mark, ...statusSeen(seenBy, dmCount), others: null };
  const wide = pageWideFields(page).status;
  const wideWords = statusWords(page.type, typeof wide === "string" ? wide : null);
  const rest = theRest(page.audience, seenBy);
  return {
    words,
    mark,
    ...statusSeen(seenBy, dmCount),
    others: wideWords === null || rest === null ? null : `${rest} ${wideWords}`,
  };
}

/** Who reads the page and not the Status that `seenBy` does, up to the verb, or null for nobody. */
function theRest(page: PageAudience, seenBy: PageAudience): string | null {
  const some = seenBy.kind === "chosen" ? (seenBy.readers ?? []) : [];
  if (page.kind === "party") return some.length === 0 ? "the party sees" : "everyone else sees";
  if (page.kind !== "chosen") return null;
  const names = (page.readers ?? []).filter((r) => !some.some((s) => s.id === r.id)).map((r) => r.displayName);
  return names.length === 0 ? null : `${playersWords(names)} ${names.length === 1 ? "sees" : "see"}`;
}
