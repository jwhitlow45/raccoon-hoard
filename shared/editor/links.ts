/*
 * Outside links (docs/design/m3-pages.md, section 5.4, Appendix C): a link
 * opens only an `https:` address with a host or a `mailto:` address, at
 * most 2,000 characters, and is stored as the `URL` parser's `href`, so one
 * address has one stored form. The editor checks it as it is typed or
 * pasted, the client again before it saves, and the server in
 * `checkBody()`.
 */

/** The longest outside link, in UTF-16 units of its stored form. */
export const LINK_MAX = 2_000;

/**
 * An address in the form a link stores it, or null when a link may not
 * open it: `https:` with a host, or `mailto:`, at most 2,000 characters as
 * typed and as stored. Surrounding spaces go, as a pasted address often
 * has them.
 */
export function outsideHref(raw: string): string | null {
  const text = raw.trim();
  if (text === "" || text.length > LINK_MAX) return null;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  const allowed = (url.protocol === "https:" && url.hostname !== "") || url.protocol === "mailto:";
  if (!allowed || url.href.length > LINK_MAX) return null;
  return url.href;
}

/** Whether an address is already in the one form a link stores, as the server's check asks of every link mark. */
export function isStoredHref(href: string): boolean {
  return outsideHref(href) === href;
}

/**
 * Whether typed text may become a link by itself (TipTap's
 * `shouldAutoLink`): only when it starts with `https://` or `mailto:`, so
 * "readme.md" and "example.com" stay text.
 */
export function autoLinks(text: string): boolean {
  return /^(?:https:\/\/|mailto:)/i.test(text);
}

/** Why an address typed into the link popover is refused, so it can say which (Appendix G). */
export type LinkProblem = "empty" | "long" | "scheme";

/** What is wrong with an address typed into the link popover, or null when a link may open it. */
export function linkProblem(raw: string): LinkProblem | null {
  const text = raw.trim();
  if (text === "") return "empty";
  if (text.length > LINK_MAX) return "long";
  if (outsideHref(text) !== null) return null;
  // An address of an allowed kind that only its encoding takes past the bound reads as too long, not as the wrong kind.
  try {
    const url = new URL(text);
    if ((url.protocol === "https:" && url.hostname !== "") || url.protocol === "mailto:") return "long";
  } catch {
    // Not an address at all.
  }
  return "scheme";
}
