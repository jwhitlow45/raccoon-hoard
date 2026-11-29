/**
 * Text people typed, made safe to print on a terminal. Anyone who signs up
 * picks their own display name, and the admin command prints those names in
 * the server's shell, where an escape sequence could retitle the window,
 * clear the screen or rewrite what was printed before. Every control,
 * format, private-use and unassigned character is shown as a `\u{...}`
 * escape instead. That covers C1 controls such as U+009B, which
 * JSON.stringify leaves alone, and bidi controls, so a name cannot reorder
 * the rest of its line either.
 *
 * Copied from raccoon-vtt's server/printable.ts at commit d2768be0258d, where
 * it prints room names.
 */
export function printable(text: string): string {
  return text.replace(/\p{C}/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
}
