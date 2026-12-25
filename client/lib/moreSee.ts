import type { AudienceIds, PageAudience, RevealItem } from "#shared/pages.ts";
import { ApiError } from "./api.ts";
import { playersWords, readsNow } from "./audienceWords.ts";

/*
 * A text typed for the DMs alone, or for some players, that more people
 * would see by the time it is saved, since another DM shared its value
 * meanwhile (docs/design/m4-audiences.md, D-261225-15). Each write says
 * whom its value was set for on the screen the typing began on (`saw`), the
 * server refuses one that more people read, and the screen asks.
 */

export const DMS_ALONE: AudienceIds = { kind: "dms", readers: [] };

/** Whom a value is set for `now` who did not see it on the screen its text was typed on, or null for nobody. */
export function moreSee(saw: AudienceIds, now: PageAudience): PageAudience | null {
  if (now.kind === "party") return saw.kind === "party" ? null : { kind: "party" };
  if (now.kind !== "chosen" || saw.kind === "party") return null;
  const more = (now.readers ?? []).filter((r) => !saw.readers.includes(r.id));
  return more.length === 0 ? null : { kind: "chosen", readers: more };
}

/** Whom a value is left for once those a text was not typed for no longer see it: **Hide it from them**. */
export function withoutMore(saw: AudienceIds, now: PageAudience): AudienceIds {
  const readers = now.kind === "party" ? saw.readers : (now.readers ?? []).map((r) => r.id).filter((id) => saw.readers.includes(id));
  return saw.kind !== "chosen" || readers.length === 0 ? DMS_ALONE : { kind: "chosen", readers: [...readers].sort() };
}

/** The question under the field, which names only whom the text was not typed for, and says when none of them can read its `page` yet. */
export function moreSeeWords(more: PageAudience, page: PageAudience): string {
  const names = (more.readers ?? []).map((r) => r.displayName);
  const who = more.kind === "party" ? "The party sees" : `${playersWords(names)} ${names.length === 1 ? "sees" : "see"}`;
  return `${who} this ${readsNow(more, page).kind === "dms" ? "once they see the page" : "now"}. Save it for them too?`;
}

export const MORE_SEE_WORDS = { save: "Save for them too", hide: "Hide it from them", cancel: "Cancel" } as const;

/** The value a write was refused for since more people see it, with whom it is set for now, or null for any other refusal. */
export function refusedForMore(error: unknown): { item: Extract<RevealItem, { kind: "title" | "field" }>; audience: PageAudience } | null {
  if (!(error instanceof ApiError) || error.code !== "audience_changed") return null;
  const { part, audience } = error.detail as { part?: unknown; audience?: unknown };
  if (typeof part !== "string" || typeof audience !== "object" || audience === null) return null;
  return { item: part === "title" ? { kind: "title" } : { kind: "field", key: part }, audience: audience as PageAudience };
}
