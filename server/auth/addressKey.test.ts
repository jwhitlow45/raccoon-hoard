import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { addressHmac, addressKey } from "./addressKey.ts";

/** The typed address's stand-in in `rate_events` (docs/design/m1-accounts.md, section 6). */

const secret = createHash("sha256").update("a test secret key").digest();

test("one address under one key always gives one value, and another key another", () => {
  const key = addressKey(secret);
  assert.equal(addressHmac(key, "bree@example.com"), addressHmac(addressKey(secret), "bree@example.com"));
  assert.notEqual(addressHmac(key, "bree@example.com"), addressHmac(key, "brea@example.com"));
  const other = createHash("sha256").update("another secret key").digest();
  assert.notEqual(addressHmac(addressKey(other), "bree@example.com"), addressHmac(key, "bree@example.com"));
});

test("the key is derived from the secret key, never the secret key itself, and the value holds no part of the address", () => {
  const key = addressKey(secret);
  assert.equal(key.length, 32);
  assert.notDeepEqual(key, secret);
  const value = addressHmac(key, "bree@example.com");
  assert.notEqual(value, createHmac("sha256", secret).update("bree@example.com").digest("base64url"));
  assert.match(value, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!value.includes("bree"));
});

test("the derivation is pinned, since a change would reset every count kept under the old key", () => {
  assert.equal(addressHmac(addressKey(secret), "bree@example.com"), "-vgSsBXpG3SDJ_sE0YkajiUiTc6o1-flqc5VQLiCDsM");
});
