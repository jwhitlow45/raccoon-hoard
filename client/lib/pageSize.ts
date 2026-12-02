import { BODY_MAX_BYTES } from "#shared/editor/check.ts";

/*
 * The size note above a page's body (docs/design/m3-pages.md, sections
 * 5.5 and 7, Appendix G): it shows from 75 percent of the 256 KiB a body
 * may hold, and over it says how much to move out.
 *
 * `kib()` and the words and rounding of `sizeNote()` copied from
 * raccoon-vtt's client/features/journal/draft.ts at commit 282963d130ec,
 * measured here on a body's JSON against 256 KiB instead of a journal
 * page's 32 KiB.
 */

/**
 * KiB to one decimal, rounded away from the limit: up when over it, down
 * when under, so a page just past 256 KiB never reads "256.0 KiB, over
 * the 256 KiB" and one just under never reads as full.
 */
export function kib(bytes: number, round: "up" | "down"): string {
  const tenths = (bytes / 1024) * 10;
  return ((round === "up" ? Math.ceil(tenths) : Math.floor(tenths)) / 10).toFixed(1);
}

/** "This page is 260.4 KiB, over the 256 KiB a page may hold. Move some of it to a page of its own." */
export function pageTooBig(bytes: number): string {
  return `This page is ${kib(bytes, "up")} KiB, over the ${BODY_MAX_BYTES / 1024} KiB a page may hold. Move some of it to a page of its own.`;
}

/** A note on the body's size once it nears its limit, or null well below it. `bytes` is its JSON's size as the check measures it. */
export function sizeNote(bytes: number): { text: string; over: boolean } | null {
  if (bytes <= BODY_MAX_BYTES * 0.75) return null;
  const over = bytes > BODY_MAX_BYTES;
  return { text: over ? pageTooBig(bytes) : `This page is ${kib(bytes, "down")} KiB of the ${BODY_MAX_BYTES / 1024} KiB a page may hold.`, over };
}
