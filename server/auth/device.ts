/**
 * A short, readable label for a device ("Safari on iPhone"), from its user
 * agent, for the **Signed-in devices** list. A session keeps this label and
 * never the user agent itself (docs/design/m1-accounts.md, section 1), so a
 * rough guess is enough and an unknown agent just reads "Unknown device".
 *
 * Copied from raccoon-vtt's server/auth/device.ts at commit d2768be0258d.
 */
export function deviceLabel(userAgent: string | null | undefined): string {
  if (!userAgent) return "Unknown device";
  const ua = userAgent;
  // iPadOS 13 and later report a Mac user agent, so an iPad usually reads
  // as a Mac here. Nothing in the agent string can tell them apart.
  const platform = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android"
        : /Macintosh|Mac OS X/.test(ua)
          ? "Mac"
          : /Windows/.test(ua)
            ? "Windows"
            : /CrOS/.test(ua)
              ? "ChromeOS"
              : /Linux/.test(ua)
                ? "Linux"
                : null;
  // Order matters: Edge and Opera also say Chrome, Chrome also says Safari,
  // and Chrome and Firefox on iOS say Safari too.
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : null;
  if (browser && platform) return `${browser} on ${platform}`;
  return browser ?? platform ?? "Unknown device";
}
