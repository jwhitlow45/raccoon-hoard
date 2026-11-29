/**
 * Where the app goes once a device signs in (docs/design/m1-accounts.md,
 * section 7): the path it came from, only when that is a path on this same
 * origin, and Home otherwise. The path arrives in the sign-in page's
 * address, where anyone who sends a link can write it, so it must never
 * send a person to another site.
 *
 * A browser reads `//host` and `/\host` as another host, and drops tabs
 * and line breaks anywhere in a URL before it reads it, so `/\t/host` is
 * `//host` too. So only a text that starts with one `/` and holds no
 * backslash and no control character passes. Everything such a text can
 * hold stays a path on this origin, percent escapes included, since a
 * browser never decodes them into a host.
 */
export function safeNext(next: string | null | undefined): string {
  if (typeof next !== "string" || !next.startsWith("/") || next.startsWith("//")) return "/";
  if (next.length > 2_048 || /[\\\u0000-\u001f\u007f]/.test(next)) return "/";
  return next;
}
