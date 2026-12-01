import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { formatInviteCode, INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH, parseInviteCode } from "./inviteCode.ts";

/** The invite code a person types (docs/design/m2-campaigns.md, section 1, and section 12's Invite codes row). */

describe("parseInviteCode", () => {
  test("takes the code as shown, in groups, with hyphens, in any case, and reads I and L as 1 and O as 0", () => {
    assert.equal(parseInviteCode("K7QH2MXA4F"), "K7QH2MXA4F");
    assert.equal(parseInviteCode("K7QH 2MXA 4F"), "K7QH2MXA4F");
    assert.equal(parseInviteCode("  k7qh-2mxa-4f \t"), "K7QH2MXA4F");
    assert.equal(parseInviteCode("K7QH\n2MXA\u00a04F"), "K7QH2MXA4F");
    assert.equal(parseInviteCode("iLoo 1234 56"), "1100123456");
    assert.equal(parseInviteCode("ILOO-ILOO-IL"), "1100110011");
  });

  test("refuses what cannot be a code: the wrong length, a U, another character, or over 40 characters as typed", () => {
    for (const text of ["", "K7QH2MXA4", "K7QH2MXA4FF", "K7QH2MXA4U", "K7QH2MXA4_", "K7QH2MXA4\u00c9", "K7QH 2MXA 4F!", "\u0000K7QH2MXA4F", "K7QH2MXA4F".padEnd(41, " ")]) {
      assert.equal(parseInviteCode(text), null, JSON.stringify(text));
    }
    // 40 characters as typed is still read.
    assert.equal(parseInviteCode("K7QH2MXA4F".padEnd(40, " ")), "K7QH2MXA4F");
  });

  test("the alphabet is Crockford's 32 characters, which parse as themselves", () => {
    assert.equal(INVITE_CODE_ALPHABET.length, 32);
    assert.equal(new Set(INVITE_CODE_ALPHABET).size, 32);
    for (const c of INVITE_CODE_ALPHABET) assert.equal(parseInviteCode(c.repeat(INVITE_CODE_LENGTH)), c.repeat(10));
    for (const c of "ILOU") assert.ok(!INVITE_CODE_ALPHABET.includes(c));
  });
});

describe("formatInviteCode", () => {
  test("shows a code in groups of four", () => {
    assert.equal(formatInviteCode("K7QH2MXA4F"), "K7QH 2MXA 4F");
    assert.equal(formatInviteCode("12345678"), "1234 5678");
  });
});
