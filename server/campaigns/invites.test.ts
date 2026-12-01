import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sha256 } from "#core/server/tokens.ts";
import { INVITE_CODE_ALPHABET, parseInviteCode } from "#shared/inviteCode.ts";
import { inviteIdOf, inviteLink, inviteSecret, newInviteCode } from "./invites.ts";

/** The invite code's generator and the secrets a request carries (docs/design/m2-campaigns.md, sections 1 and 5.7, and section 12's Invite codes row). */

/** A code's 50 bits, the inverse of the generator's packing. */
function bitsOf(code: string): bigint {
  let bits = 0n;
  for (let i = 0; i < code.length; i++) bits |= BigInt(INVITE_CODE_ALPHABET.indexOf(code[i]!)) << BigInt(i * 5);
  return bits;
}

describe("newInviteCode", () => {
  test("makes canonical codes of 50 random bits each: every bit set about half the time, and no two codes alike", () => {
    const n = 4_000;
    const ones = Array.from({ length: 50 }, () => 0);
    const seen = new Set<string>();
    for (let k = 0; k < n; k++) {
      const code = newInviteCode();
      assert.equal(parseInviteCode(code), code);
      seen.add(code);
      const bits = bitsOf(code);
      assert.ok(bits < 1n << 50n);
      for (let b = 0; b < 50; b++) if ((bits >> BigInt(b)) & 1n) ones[b]!++;
    }
    assert.equal(seen.size, n);
    // A fair bit over 4,000 codes lands within 5 standard deviations (about 158) of 2,000 all but never.
    for (const [b, count] of ones.entries()) assert.ok(Math.abs(count - n / 2) < 160, `bit ${b} was set in ${count} of ${n}`);
  });
});

describe("inviteSecret", () => {
  test("hashes a link's token as it is, and a code in its canonical form, so any typing of one code is one hash", () => {
    const token = "a".repeat(43);
    assert.deepEqual(inviteSecret({ invite: token }), { kind: "link", hash: sha256(token) });
    const code = newInviteCode();
    const canonical = inviteSecret({ code });
    assert.deepEqual(canonical, { kind: "code", hash: sha256(code) });
    const shown = `${code.slice(0, 4)} ${code.slice(4, 8)}-${code.slice(8)}`.toLowerCase();
    assert.deepEqual(inviteSecret({ code: shown }), canonical);
  });

  test("a secret of the wrong shape has no hash, so it reads as an invite that does not exist", () => {
    for (const invite of ["", "short", "a".repeat(42), "a".repeat(44), `${"a".repeat(42)}!`]) assert.deepEqual(inviteSecret({ invite }), { kind: "link", hash: null }, invite);
    for (const code of ["", "K7QH2MXA4", "K7QH2MXA4U", "x".repeat(41), "K7QH2MXA4F".padEnd(41, " ")]) assert.deepEqual(inviteSecret({ code }), { kind: "code", hash: null }, code);
  });
});

describe("the rest", () => {
  test("the link carries the token in its fragment, on /join", () => {
    assert.equal(inviteLink("https://hoard.example.com", "t0k3n"), "https://hoard.example.com/join#invite=t0k3n");
  });

  test("an invite ID from a path is a UUID, in lowercase, or a 404 before any statement", () => {
    assert.equal(inviteIdOf("0F8FAD5B-D9CB-469F-A165-70867728950E"), "0f8fad5b-d9cb-469f-a165-70867728950e");
    for (const bad of ["", "new", "0f8fad5b-d9cb-469f-a165-70867728950", "0f8fad5b-d9cb-469f-a165-70867728950e0", "x".repeat(36)]) {
      assert.throws(() => inviteIdOf(bad), (err: { status?: number; code?: string }) => err.status === 404 && err.code === "not_found", bad);
    }
  });
});
