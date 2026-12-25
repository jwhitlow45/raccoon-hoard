import type { AudienceIds, PageAudience } from "#shared/pages.ts";
import { ApiError } from "./api.ts";

/*
 * A text typed over something its DM has not seen by the time it is saved
 * (docs/design/m4-audiences.md, D-261225-15, D-261225-21): another DM
 * showed the value to more people meanwhile, or, for a text that waited,
 * wrote another. Each write says what the screen its typing began on
 * showed, the server refuses one that would go to anybody that screen did
 * not name, or over a value it did not show, and the field asks.
 */

export const DMS_ALONE: AudienceIds = { kind: "dms", readers: [] };

/** Whom a value is set for `now` who did not see it on the screen its text was typed on, or null for nobody. */
export function moreSee(saw: AudienceIds, now: PageAudience): PageAudience | null {
  if (now.kind === "party") return saw.kind === "party" ? null : { kind: "party" };
  if (now.kind !== "chosen" || saw.kind === "party") return null;
  const more = (now.readers ?? []).filter((r) => !saw.readers.includes(r.id));
  return more.length === 0 ? null : { kind: "chosen", readers: more };
}

/** Whom a value is left for once those a text was not typed for no longer see it: **Hide it and save**. */
export function withoutMore(saw: AudienceIds, now: PageAudience): AudienceIds {
  const readers = now.kind === "party" ? saw.readers : (now.readers ?? []).map((r) => r.id).filter((id) => saw.readers.includes(id));
  return saw.kind !== "chosen" || readers.length === 0 ? DMS_ALONE : { kind: "chosen", readers: [...readers].sort() };
}

/** What a refusal says the page holds in `part`, "title" for the real name, that the text refused was not typed over. */
export type NotSeen = { part: string; audience: PageAudience; value: string | number | null };

/** What a write was refused for, or null for any other refusal. */
export function refusedUnseen(error: unknown): NotSeen | null {
  if (!(error instanceof ApiError) || error.code !== "audience_changed") return null;
  const { part, audience, value } = error.detail as { part?: unknown; audience?: unknown; value?: unknown };
  if (typeof part !== "string" || typeof audience !== "object" || audience === null) return null;
  return { part, audience: audience as PageAudience, value: typeof value === "string" || typeof value === "number" ? value : null };
}
