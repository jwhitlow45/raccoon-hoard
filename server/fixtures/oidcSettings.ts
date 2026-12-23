/**
 * The provider's settings that the app (server/sso/settings.ts) and the
 * egress proxy's entrypoint (docker/egress-entrypoint.sh) must judge alike,
 * so no value starts one and stops the other (docs/design/sso.md, section 10).
 */

const LABEL_63 = "a".repeat(63);

/** Issuers both take, with the host each names. */
export const GOOD_ISSUERS: readonly (readonly [string, string])[] = [
  ["https://auth.example.com", "auth.example.com"],
  ["https://auth.example.com/", "auth.example.com"],
  ["https://auth.example.com/realms/table", "auth.example.com"],
  ["https://auth.example.com/application/o/hoard/", "auth.example.com"],
  ["https://accounts.google.com", "accounts.google.com"],
  ["https://auth.home.arpa", "auth.home.arpa"],
  [`https://${LABEL_63}.example.com`, `${LABEL_63}.example.com`],
];

/** Issuers both refuse. */
export const BAD_ISSUERS: readonly string[] = [
  "auth.example.com",
  "http://auth.example.com",
  "ftp://auth.example.com",
  "HTTPS://auth.example.com",
  "https://",
  "https:///auth.example.com",
  "https://auth",
  "https://localhost",
  "https://Auth.example.com",
  "https://auth.example.com:443",
  "https://auth.example.com:8443",
  "https://192.168.1.20",
  "https://[::1]",
  "https://.example.com",
  "https://-auth.example.com",
  "https://auth..example.com",
  "https://auth.example.com.",
  `https://a${LABEL_63}.example.com`,
  "https://auth.example.com?x=1",
  "https://auth.example.com/#x",
  "https://j:hunter2@auth.example.com",
  "https://auth.example.com\\@evil.example.com",
  "https://auth.example.com/a b",
  " https://auth.example.com",
  "https://auth.example.com ",
  " ",
  "https://auth.example.com\nevil.example.com",
  "https://auth.example.com/\nevil.example.com",
];

/** Lists of other hosts both take, with the names in each. */
export const GOOD_HOSTS_LISTS: readonly (readonly [string, readonly string[]])[] = [
  ["", []],
  [",", []],
  ["oauth2.googleapis.com", ["oauth2.googleapis.com"]],
  ["oauth2.googleapis.com,www.googleapis.com,openidconnect.googleapis.com", ["oauth2.googleapis.com", "www.googleapis.com", "openidconnect.googleapis.com"]],
  [" a.example.com , b.example.com\n", ["a.example.com", "b.example.com"]],
  ["a.example.com a.example.com", ["a.example.com"]],
  ["a.co,b.co,c.co,d.co,e.co,f.co,g.co,h.co", ["a.co", "b.co", "c.co", "d.co", "e.co", "f.co", "g.co", "h.co"]],
];

/** Lists both refuse. */
export const BAD_HOSTS_LISTS: readonly string[] = [
  "https://oauth2.googleapis.com",
  "googleapis",
  ".googleapis.com",
  "*.googleapis.com",
  "a.example.com,B.example.com",
  "a.example.com;b.example.com",
  "a.example.com:443",
  "a.example.com,192.168.1.20",
  "a.example.com,::1",
  "a.co,b.co,c.co,d.co,e.co,f.co,g.co,h.co,i.co",
  "a.co,a.co,a.co,a.co,a.co,a.co,a.co,a.co,a.co",
  "a.example.com\r",
];

/** Private addresses, with the first and the last of each range. */
export const GOOD_ADDRESSES: readonly string[] = ["192.168.1.20", "10.0.0.0", "10.255.255.255", "172.16.0.0", "172.31.255.255", "192.168.0.0", "192.168.255.255", "100.64.0.0", "100.127.255.255"];

/** What no private address is: a public or reserved one beside each range, and every other text. */
export const BAD_ADDRESSES: readonly string[] = ["9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0", "100.63.255.255", "100.128.0.0", "93.184.215.14", "192.168.1", "192.168.1.256", "192.168.01.20", "0x7f.0.0.1", "3232235796", "::1", "auth.example.com", "192.168.1.20:443", "192.168.1.0/24", "192.168.1.20 evil", "192.168.1.20\n10.0.0.1 b.co", "0.0.0.0", "127.0.0.1", "169.254.169.254", "224.0.0.1", "255.255.255.255"];
