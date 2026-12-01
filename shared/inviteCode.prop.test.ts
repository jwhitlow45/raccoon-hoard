import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { formatInviteCode, INVITE_CODE_ALPHABET, INVITE_CODE_LENGTH, parseInviteCode } from "./inviteCode.ts";

/*
 * The invite code over generated input (docs/design/m2-campaigns.md,
 * section 12, Invite codes): any string reads as nothing or as one
 * canonical code, a code survives being shown and typed back in any of
 * the ways a person types it, and nothing else reads as that code.
 */

const CANONICAL = /^[0-9A-HJKMNP-TV-Z]{10}$/;
const code = fc.array(fc.constantFrom(...INVITE_CODE_ALPHABET), { minLength: INVITE_CODE_LENGTH, maxLength: INVITE_CODE_LENGTH }).map((cs) => cs.join(""));
/** What a person might type around and inside a code. */
const NOISE = [" ", "-", "\t", "I", "L", "O", "i", "l", "o", "U", "_", ".", "\u00a0", "\u200b", "0", "Z", "k"];
const typed = fc.oneof(
  fc.string({ maxLength: 50 }),
  fc.string({ unit: "binary", maxLength: 50 }),
  fc.array(fc.constantFrom(...NOISE, ...INVITE_CODE_ALPHABET), { maxLength: 50 }).map((cs) => cs.join("")),
);

test("any string parses to null or to a canonical code, which parses as itself", () => {
  holds(
    fc.property(typed, (text) => {
      const parsed = parseInviteCode(text);
      if (parsed === null) return;
      assert.match(parsed, CANONICAL);
      assert.equal(parseInviteCode(parsed), parsed);
      assert.ok(text.length <= 40);
    }),
    5_000,
  );
});

test("a code shown in groups, with hyphens or spaces, in either case, parses back to itself", () => {
  holds(
    fc.property(code, fc.constantFrom(" ", "-", "  ", " - "), fc.boolean(), (c, sep, lower) => {
      const shown = formatInviteCode(c);
      assert.match(shown, /^[0-9A-Z]{4} [0-9A-Z]{4} [0-9A-Z]{2}$/);
      assert.equal(parseInviteCode(shown), c);
      const retyped = shown.replaceAll(" ", sep);
      assert.equal(parseInviteCode(lower ? retyped.toLowerCase() : retyped), c);
    }),
    2_000,
  );
});

test("I, L and O typed anywhere read as 1, 1 and 0, and change nothing else", () => {
  holds(
    fc.property(code, fc.array(fc.nat(INVITE_CODE_LENGTH - 1), { maxLength: 5 }), (c, at) => {
      const chars = [...c];
      for (const i of at) {
        if (chars[i] === "1") chars[i] = i % 2 === 0 ? "I" : "l";
        else if (chars[i] === "0") chars[i] = "O";
      }
      assert.equal(parseInviteCode(chars.join("")), c);
    }),
    2_000,
  );
});
