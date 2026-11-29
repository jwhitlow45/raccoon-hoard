// From raccoon-vtt d2768be0258d server/auth/sessions.test.ts, its "tokens" tests.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isToken, randomToken, sha256, tokenMatches } from "./tokens.ts";

describe("tokens", () => {
  test("are 32 random bytes in base64url", () => {
    const token = randomToken();
    assert.equal(Buffer.from(token, "base64url").length, 32);
    assert.ok(isToken(token));
    assert.notEqual(randomToken(), token);
  });

  test("match only their own hash", () => {
    const token = randomToken();
    assert.equal(tokenMatches(token, sha256(token)), true);
    assert.equal(tokenMatches(randomToken(), sha256(token)), false);
    assert.equal(tokenMatches(token, Buffer.alloc(3)), false);
  });

  test("isToken refuses other shapes", () => {
    for (const bad of [undefined, "", "abc", `${randomToken()}x`, "a".repeat(42) + "!"]) assert.equal(isToken(bad), false);
  });
});
