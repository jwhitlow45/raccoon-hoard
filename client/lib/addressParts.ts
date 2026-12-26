/**
 * An address as the bar shows it. `before` is for a screen reader alone:
 * `https://`, which nearly every address starts with, and a name before an
 * `@`, which looks like a site and is none. The `host` is never cut, since
 * its end says whose site it is: a long one cut to its beginning could pass
 * for another's. It is at most 253 letters, a closing dot and a port, 260
 * in all, and what is longer is no site and stands in the `rest`, as all of
 * a mail address does.
 */
export function addressParts(href: string): { before: string; host: string; rest: string } {
  const [, before = "", host = "", rest = href] = /^(https:\/\/(?:[^/?#]*@)?)([^/?#]{1,260})((?:[/?#].*)?)$/s.exec(href) ?? [];
  return { before, host, rest };
}
