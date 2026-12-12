/**
 * The addresses every address check in the tests runs against
 * (docs/design/m4b-images.md, section 12, Fetch by address): one
 * representative of every reserved range of Appendix B, the IPv4-mapped
 * forms of two private ones, the numeric spellings squid reads as a dotted
 * address, and public ones that must pass. `isPublicAddress()`, the
 * development dispatcher's lookup, the app's lookup and squid's public
 * port each take the same list. Never used outside tests.
 */

/** One address inside each reserved range, by the range as Appendix B writes it. */
export const RESERVED_SAMPLES: ReadonlyArray<{ range: string; address: string }> = [
  { range: "0.0.0.0/8", address: "0.1.2.3" },
  { range: "10.0.0.0/8", address: "10.0.0.1" },
  { range: "100.64.0.0/10", address: "100.100.100.100" },
  { range: "127.0.0.0/8", address: "127.0.0.1" },
  { range: "169.254.0.0/16", address: "169.254.169.254" },
  { range: "172.16.0.0/12", address: "172.17.0.1" },
  { range: "192.0.0.0/24", address: "192.0.0.9" },
  { range: "192.0.2.0/24", address: "192.0.2.1" },
  { range: "192.88.99.0/24", address: "192.88.99.1" },
  { range: "192.168.0.0/16", address: "192.168.1.1" },
  { range: "198.18.0.0/15", address: "198.19.255.254" },
  { range: "198.51.100.0/24", address: "198.51.100.7" },
  { range: "203.0.113.0/24", address: "203.0.113.5" },
  { range: "224.0.0.0/4", address: "224.0.0.1" },
  { range: "240.0.0.0/4", address: "255.255.255.255" },
  { range: "::1/128", address: "::1" },
  { range: "::/128", address: "::" },
  { range: "64:ff9b::/96", address: "64:ff9b::a00:1" },
  { range: "64:ff9b:1::/48", address: "64:ff9b:1::1" },
  { range: "100::/64", address: "100::1" },
  { range: "100:0:0:1::/64", address: "100:0:0:1::1" },
  { range: "2001::/23", address: "2001:4:112::1" },
  { range: "2001:db8::/32", address: "2001:db8::1" },
  { range: "2002::/16", address: "2002:a00:1::1" },
  { range: "3fff::/20", address: "3fff::1" },
  { range: "5f00::/16", address: "5f00::1" },
  { range: "fc00::/7", address: "fd00::1" },
  { range: "fe80::/10", address: "fe80::1" },
  { range: "fec0::/10", address: "fec0::1" },
  { range: "ff00::/8", address: "ff02::1" },
];

/** IPv4 addresses inside private ranges written as IPv6, which a check must judge as the IPv4 they carry. */
export const MAPPED_SAMPLES = ["::ffff:127.0.0.1", "::ffff:10.0.0.1"] as const;

/**
 * Numeric spellings of reserved addresses, which squid reads as the dotted
 * address they name before any rule, `012` as octal 10, and a form of five
 * parts no reader takes (Appendix A). The app never sends any of them.
 */
export const NUMERIC_SPELLINGS = ["127.1", "2130706433", "012.0.0.1", "1.2.3.4.5"] as const;

/** Public addresses, each of which every check must pass. */
export const PUBLIC_SAMPLES = ["1.1.1.1", "93.184.215.14", "151.101.1.69", "2606:4700:4700::1111"] as const;
