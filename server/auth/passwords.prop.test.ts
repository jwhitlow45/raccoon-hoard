import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { generatePassphrase, type RandomSource } from "#shared/passphrase.ts";
import { NEW_PASSWORD_MIN, newPasswordProblem, PASSWORD_MAX, type PasswordContext } from "./passwords.ts";

/*
 * The new-password rules over generated passwords (docs/design/m1-accounts.md,
 * section 11, Password rules). The alphabet mixes letters that NFC composes
 * with their combining marks, Hangul jamo that compose into syllables, emoji
 * and punctuation, so typings that differ only in normalization meet.
 */

const PIECES = ["a", "e", "o", "Z", "7", " ", "-", "!", "@", "\u00e9", "e\u0301", "\u0301", "\u00c5", "A\u030a", "\u1100", "\u1161", "\u11a8", "\uac00", "\u{1f99d}", "\u{1f409}"];
const piece = fc.constantFrom(...PIECES);
const password = (maxPieces: number) => fc.array(piece, { maxLength: maxPieces }).map((p) => p.join(""));

const contextArb: fc.Arbitrary<PasswordContext> = fc.record({ email: fc.emailAddress(), displayName: fc.string({ minLength: 1, maxLength: 64 }) });
const length = (s: string) => [...s.normalize("NFC")].length;

test("a password typed in another normalization gets the same answer", () => {
  holds(
    fc.property(password(150), contextArb, (p, context) => {
      const answer = newPasswordProblem(p, context);
      assert.equal(newPasswordProblem(p.normalize("NFD"), context), answer);
      assert.equal(newPasswordProblem(p.normalize("NFC"), context), answer);
    }),
    500,
  );
});

test("the length answer follows the NFC count of code points", () => {
  holds(
    fc.property(password(150), contextArb, (p, context) => {
      const answer = newPasswordProblem(p, context);
      const n = length(p);
      assert.equal(answer === "too_short", n < NEW_PASSWORD_MIN);
      assert.equal(answer === "too_long", n >= NEW_PASSWORD_MIN && n > PASSWORD_MAX);
    }),
    500,
  );
});

/** A context word of 15 or more letters and digits, and a password that is that word recased and padded with spaces and punctuation. */
const disguised = fc
  .tuple(fc.stringMatching(/^[a-z0-9]{15,60}$/), fc.array(fc.tuple(fc.boolean(), fc.constantFrom("", "", " ", ".", "-", "_", "+", "!", "@")), { minLength: 60, maxLength: 60 }))
  .map(([word, dress]) => ({
    word,
    password: [...word].map((c, i) => (dress[i]![0] ? c.toUpperCase() : c) + dress[i]![1]).join(""),
  }));

test("a context word recased and padded with punctuation answers too_personal", () => {
  holds(
    fc.property(disguised, fc.constantFrom("address", "local part", "name"), ({ word, password }, where) => {
      const context = where === "name" ? { email: "someone@example.com", displayName: word } : { email: `${word}@x.io`, displayName: "Someone Else" };
      const typed = where === "address" ? `${password}@x.io` : password;
      fc.pre([...typed].length <= PASSWORD_MAX);
      assert.equal(newPasswordProblem(typed, context), "too_personal", JSON.stringify({ typed, context }));
    }),
    300,
  );
});

test("one character or a group of up to 4 repeated answers too_common", () => {
  holds(
    fc.property(fc.array(piece, { minLength: 1, maxLength: 4 }), fc.integer({ min: NEW_PASSWORD_MIN, max: PASSWORD_MAX }), contextArb, (group, n, context) => {
      // Repeat whole code points after NFC, so a combining mark cannot merge across a group's edge.
      const points = [...group.join("").normalize("NFC")];
      fc.pre(points.length <= 4);
      const p = Array.from({ length: n }, (_, i) => points[i % points.length]!).join("");
      fc.pre(length(p) === n);
      const answer = newPasswordProblem(p, context);
      assert.ok(answer === "too_common" || answer === "too_personal", `${JSON.stringify(p)} answered ${answer}`);
    }),
    500,
  );
});

/** A random source that plays the generated values, then falls back to the platform's, so a run always ends. */
function played(values: readonly number[]): RandomSource {
  let i = 0;
  return (buffer) => {
    const value = values[i++];
    if (value === undefined) return crypto.getRandomValues(buffer);
    buffer[0] = value;
    return buffer;
  };
}

const SAMPLE_CONTEXTS: PasswordContext[] = [
  { email: "bree@example.com", displayName: "Bree" },
  { email: "otter.lantern@example.com", displayName: "Otter Lantern" },
  { email: "a@b.co", displayName: "Raccoon Hoard" },
  { email: "dm@hoard.example.com", displayName: "The DM" },
];

test("a five-word suggestion always passes the rules", () => {
  holds(
    fc.property(fc.array(fc.integer({ min: 0, max: 2 ** 32 - 1 }), { minLength: 5, maxLength: 40 }), fc.oneof(contextArb, fc.constantFrom(...SAMPLE_CONTEXTS)), (values, context) => {
      const suggestion = generatePassphrase({ random: played(values) });
      assert.equal(newPasswordProblem(suggestion, context), null, suggestion);
    }),
    1000,
  );
});

test("a suggestion passes even when every draw names one three-letter word", () => {
  // `ant` repeated five times would repeat with a period of 4, which the rules refuse.
  const words = ["ant", "bee", "cat", "dog", "elk", "fox"];
  const suggestion = generatePassphrase({ words, random: played([0, 0, 0, 0, 0, 1, 2, 3, 4]) });
  assert.equal(suggestion, "ant-bee-cat-dog-elk");
  assert.equal(newPasswordProblem(suggestion, SAMPLE_CONTEXTS[0]!), null);
  assert.equal(newPasswordProblem("ant-ant-ant-ant-ant", SAMPLE_CONTEXTS[0]!), "too_common");
});
