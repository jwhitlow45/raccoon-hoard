import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { labelOf, suggestedName } from "./identities.ts";
import type { Profile } from "./oidc.ts";

/** What a person at the provider is called (docs/design/sso.md, section 3.1). */

const nobody: Profile = { name: null, preferredUsername: null, email: null, emailVerified: false };
const all: Profile = { name: "Bree Tealeaf", preferredUsername: "bree", email: "bree@example.com", emailVerified: true };

describe("labelOf()", () => {
  test("is the name the person signs in with there, else the address, the full name, the sub or a question mark", () => {
    assert.equal(labelOf(all, "sub-1"), "bree");
    assert.equal(labelOf({ ...all, preferredUsername: null }, "sub-1"), "bree@example.com");
    assert.equal(labelOf({ ...all, preferredUsername: null, email: null }, "sub-1"), "Bree Tealeaf");
    assert.equal(labelOf(nobody, "sub-1"), "sub-1");
    assert.equal(labelOf(nobody, "\u200b"), "?");
  });

  test("passes over one that draws nothing", () => {
    for (const blank of ["", " ", "\u200b\u202e", "\ud800"]) assert.equal(labelOf({ ...all, preferredUsername: blank }, "sub-1"), "bree@example.com", JSON.stringify(blank));
  });

  test("cuts a name at 200 characters, and passes over an address longer than that, whichever claim holds it", () => {
    const longest = `bree@${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(63)}.com`;
    assert.equal(longest.length, 200);
    for (const claim of ["preferredUsername", "email"] as const) {
      const only = { ...all, preferredUsername: null, email: null };
      assert.equal(labelOf({ ...only, [claim]: longest }, "sub-1"), longest, claim);
      assert.equal(labelOf({ ...only, [claim]: `b${longest}` }, "sub-1"), "Bree Tealeaf", claim);
    }
    assert.equal(labelOf({ ...all, preferredUsername: "x".repeat(201) }, "sub-1"), "x".repeat(200));
  });
});

describe("suggestedName()", () => {
  test("is the full name, else the name the person signs in with there, else nothing", () => {
    assert.equal(suggestedName(all), "Bree Tealeaf");
    assert.equal(suggestedName({ ...all, name: null }), "bree");
    assert.equal(suggestedName({ ...all, name: "x".repeat(300) }), "bree");
    assert.equal(suggestedName({ ...all, name: "bree@example.com" }), "bree", "never an address");
    assert.equal(suggestedName({ ...nobody, preferredUsername: "bree@example.com" }), "");
    assert.equal(suggestedName(nobody), "");
  });
});
