/**
 * The words of the trash (docs/design/m3-pages.md, section 5.10, Appendix
 * G): the trash screen, **Delete page** and its **Undo**, a page in the
 * trash, and the line for a page moved there while it was written, in one
 * place so each screen says a state the same way. Words Appendix G leaves
 * out are marked. A title or a display name is whatever its writer typed,
 * so every sentence here reads with any of them.
 */

export const TRASH_WORDS = {
  title: "Trash",
  intro: "Deleted pages stay here for 30 days, then they're deleted for good.",
  empty: "The trash is empty.",
  restore: "Restore",
  deleteNow: "Delete now",
  deleteForGood: "Delete for good",
  deletePage: "Delete page",
  undo: "Undo",
  restorePage: "Restore page",
  // Words Appendix G leaves out.
  loading: "Loading…",
} as const;

/** "Dec 2", with the year when it is not this year's. */
export function shortDayWords(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const sameYear = at.getFullYear() === now.getFullYear();
  return at.toLocaleDateString("en-US", sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** A row's two lines, one for each day: "Deleted Dec 2 by Bree", or "by a former member" once its deleter left, and "Gone for good on Jan 1". */
export function trashRowWords(row: { trashedAt: string; trashedBy: string | null; purgeAt: string }, now: Date = new Date()): [string, string] {
  return [`Deleted ${shortDayWords(row.trashedAt, now)} by ${row.trashedBy ?? "a former member"}`, `Gone for good on ${shortDayWords(row.purgeAt, now)}`];
}

/** **Delete now**'s step: "Delete Saltmere for good? Links to it become plain text. This can't be undone." */
export function deleteNowWords(title: string): string {
  return `Delete ${title} for good? Links to it become plain text. This can't be undone.`;
}

/** "Saltmere is restored.", once **Restore** in the trash answered. */
export function restoredWords(title: string): string {
  return `${title} is restored.`;
}

/** "Saltmere is deleted for good.", once **Delete now** answered. */
export function deletedForGoodWords(title: string): string {
  return `${title} is deleted for good.`;
}

/** **Delete now** on a page another tab or member restored meanwhile, which Appendix G leaves out: "Saltmere is no longer in the trash." */
export function notInTrashWords(title: string): string {
  return `${title} is no longer in the trash.`;
}

/**
 * "Moving Saltmere to the trash…", on the type's list at once after
 * **Delete page**, while the page's last writes and the move go, which
 * Appendix G leaves out.
 */
export function movingWords(title: string): string {
  return `Moving ${title} to the trash…`;
}

/** "Saltmere is in the trash.", on the type's list after **Delete page**, with **Undo**. */
export function inTrashWords(title: string): string {
  return `${title} is in the trash.`;
}

/** "Saltmere is back.", once **Undo** brought the page out of the trash. */
export function backWords(title: string): string {
  return `${title} is back.`;
}

/** Above a page in the trash: "This page is in the trash. It's deleted for good on Jan 1." */
export function trashedPageWords(purgeAt: string, now: Date = new Date()): string {
  return `This page is in the trash. It's deleted for good on ${shortDayWords(purgeAt, now)}.`;
}

/**
 * Above a page moved to the trash while it was written: "Bree moved this
 * page to the trash while you were writing. Restore it to keep your
 * changes." A deleter who has since left reads as "A former member",
 * which Appendix G leaves out.
 */
export function trashedMeanwhileWords(by: string | null): string {
  return `${by ?? "A former member"} moved this page to the trash while you were writing. Restore it to keep your changes.`;
}
