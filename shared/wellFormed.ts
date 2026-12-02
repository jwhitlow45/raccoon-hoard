import { whole } from "#core/rules/text.ts";

/*
 * Text a page sends made fit to check (docs/design/m3-pages.md, section 10
 * and Appendix F): the client runs these on typed and pasted text before
 * its own checks, so a half character becomes U+FFFD rather than a refusal
 * the person cannot see.
 *
 * Copied from raccoon-vtt's shared/storable.ts at commit 282963d130ec:
 * `wellFormed()`, `wellFormedDeep()` and `cutText()` only, since core's
 * rules/text.ts holds `whole()` and `storable()`.
 */

const LONE_SURROGATES = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * `text` with each half character replaced by U+FFFD, as
 * String.prototype.toWellFormed does. Written out, since the phones the
 * app supports include browsers from before toWellFormed.
 */
export function wellFormed(text: string): string {
  return whole(text) ? text : text.replace(LONE_SURROGATES, "�");
}

/** At most `max` UTF-16 units of `text`, never ending inside a surrogate pair. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Every string in a value, keys included, made well formed (wellFormed),
 * for a request a page is about to send. The value itself when nothing
 * changes, which is nearly always.
 */
export function wellFormedDeep<T>(value: T): T {
  if (typeof value === "string") return wellFormed(value) as T;
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    value.forEach((item, i) => {
      const next = wellFormedDeep(item);
      if (next !== item) (out ??= [...value])[i] = next;
    });
    return (out ?? value) as T;
  }
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const entries = Object.entries(value).map(([key, item]) => {
      const k = wellFormed(key);
      const next = wellFormedDeep(item);
      if (k !== key || next !== item) changed = true;
      return [k, next] as const;
    });
    return (changed ? Object.fromEntries(entries) : value) as T;
  }
  return value;
}
