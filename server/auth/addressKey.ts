import { createHmac, hkdfSync } from "node:crypto";

/**
 * How a typed email address is counted in `rate_events` without being
 * stored there (docs/design/m1-accounts.md, sections 1 and 6): an
 * HMAC-SHA256 of its normalized form under a key derived from SECRET_KEY.
 * A plain hash would let anyone holding a copy of the table test a list of
 * addresses against it, and the key is never in the database.
 */

/** HKDF's info string, so this key is never one that another use of SECRET_KEY derives. */
const INFO = "raccoon-hoard address key";

/** The address key, from the server's secret key. Derived once at boot. */
export function addressKey(secretKey: Buffer): Buffer {
  return Buffer.from(hkdfSync("sha256", secretKey, Buffer.alloc(0), INFO, 32));
}

/** The address's stand-in in a limit key. The caller passes the form `normalizeEmail()` gives. */
export function addressHmac(key: Buffer, email: string): string {
  return createHmac("sha256", key).update(email, "utf8").digest("base64url");
}
