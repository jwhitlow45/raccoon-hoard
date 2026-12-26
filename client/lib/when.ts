/*
 * When something happens or happened, in the browser's own form, so the
 * history, an invite's end and its code write the same time alike
 * (D-261223-623).
 */

/** "Dec 8", with the year when it is not this year's. */
export function dayWords(iso: string, now: Date = new Date(), locale?: string): string {
  const at = new Date(iso);
  const sameYear = at.getFullYear() === now.getFullYear();
  return at.toLocaleDateString(locale, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
}

/** "Dec 8, 10:30 PM", with the year when it is not this year's. */
export function dayAndTimeWords(iso: string, now: Date = new Date(), locale?: string): string {
  return `${dayWords(iso, now, locale)}, ${new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })}`;
}

/** "10:30 PM", or the day and the time when it is not today. */
export function timeWords(iso: string, now: Date = new Date(), locale?: string): string {
  const at = new Date(iso);
  return at.toDateString() === now.toDateString() ? at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" }) : dayAndTimeWords(iso, now, locale);
}
