import type { AudienceIds, PageAudience } from "#shared/pages.ts";

/** An audience in the form a change compares and sends: its kind and its Players' IDs, sorted. */
export function idsOf(audience: PageAudience): AudienceIds {
  return { kind: audience.kind, readers: (audience.readers ?? []).map((r) => r.id).sort() };
}

/** Whether two audiences name the same readers, `idsOf()`'s own order of them. */
export function sameAudience(a: AudienceIds, b: AudienceIds): boolean {
  return a.kind === b.kind && a.readers.join() === b.readers.join();
}
