import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_HASHING_QUEUE, PasswordHasher } from "#core/server/passwords.ts";
import { newPasswordTooShort } from "#shared/accounts.ts";
import { hashPassword, newPasswordProblem, normalizePassword, verifyPassword } from "./passwords.ts";

const context = { email: "bree.underhill@example.com", displayName: "Bree of the Blackwood" };
const check = (password: string) => newPasswordProblem(password, context);

/** `e` and a combining acute accent, which NFC makes one code point. */
const DECOMPOSED_E = "e\u0301";

describe("new password length", () => {
  test("needs 15 code points and allows 128", () => {
    assert.equal(check("otter-lantern-"), "too_short");
    assert.equal(check("otter-lantern-m"), null);
    assert.equal(check("x".repeat(64) + "y".repeat(64)), null);
    assert.equal(check("x".repeat(64) + "y".repeat(65)), "too_long");
  });

  test("counts an emoji as one", () => {
    assert.equal(check("🐉🦝".repeat(7)), "too_short");
    assert.equal(check("🐉🦝🐉🦝🐉🦝🐉🦝🐉🦝🐉🦝🐉🦝🌙"), null);
  });

  test("counts after NFC, so combining accents count with their letter", () => {
    // 7 decomposed letters and a digit: 15 code points as typed, 8 after NFC.
    assert.equal(check(DECOMPOSED_E.repeat(7) + "1"), "too_short");
    // 64 decomposed letters and one more: 129 as typed, 65 after NFC.
    const long = DECOMPOSED_E.repeat(64) + "x";
    assert.equal([...long].length, 129);
    assert.equal(check(long), null);
  });

  test("the pages' early check refuses exactly what too_short refuses", () => {
    const samples = ["", "a", "otter-lantern-", "otter-lantern-m", "🐉🦝".repeat(7), "🐉🦝".repeat(7) + "🌙", DECOMPOSED_E.repeat(7) + "1", DECOMPOSED_E.repeat(15), "aaaa", "x".repeat(200)];
    for (const password of samples) assert.equal(newPasswordTooShort(password), check(password) === "too_short", JSON.stringify(password));
  });
});

describe("the common list", () => {
  test("refuses its one long entry in any case", () => {
    assert.equal(check("films+pic+galeries"), "too_common");
    assert.equal(check("FILMS+PIC+GALERIES"), "too_common");
  });
});

describe("context words", () => {
  test("refuse the address, its part before the @, the display name and the app's name", () => {
    assert.equal(check("bree.underhill@example.com"), "too_personal");
    assert.equal(check("Bree Underhill Example.com"), "too_personal");
    assert.equal(check("Bree.Underhill!!"), "too_personal");
    assert.equal(check("bree-of-the-blackwood"), "too_personal");
    assert.equal(check("BREE OF THE BLACKWOOD"), "too_personal");
    assert.equal(check("Raccoon Hoard!!!"), "too_personal");
    assert.equal(check("raccoon_hoard_2_"), null, "a digit is part of the password");
  });

  test("refuse only the whole word, not a password that holds one", () => {
    assert.equal(check("bree of the blackwood rides at dawn"), null);
    assert.equal(check("my raccoon hoard of gold"), null);
  });

  test("compare in NFC and in any case", () => {
    const named = { email: "jose@example.com", displayName: "Jos\u00e9 Mar\u00eda Fern\u00e1ndez" };
    assert.equal(newPasswordProblem("jos" + DECOMPOSED_E + " mari\u0301a ferna\u0301ndez", named), "too_personal");
    assert.equal(newPasswordProblem("JOSÉ MARÍA FERNÁNDEZ", named), "too_personal");
    const decomposedName = { email: "jose@example.com", displayName: "Jos" + DECOMPOSED_E + " Mari\u0301a Ferna\u0301ndez" };
    assert.equal(newPasswordProblem("Jos\u00e9 Mar\u00eda Fern\u00e1ndez", decomposedName), "too_personal");
  });

  test("keep combining marks, so a mark that composes with nothing still makes a password differ", () => {
    // U+0332, a combining low line, has no precomposed form, so NFC leaves it in place.
    const named = { email: "x@example.com", displayName: "Anastasia Longname" };
    assert.equal(newPasswordProblem("a\u0332nastasia longname", named), null);
    assert.equal(newPasswordProblem("anastasia longname", named), "too_personal");
  });

  test("an empty one matches nothing", () => {
    assert.equal(newPasswordProblem("!@#$%^&*()_+-=[]", { email: "x@example.com", displayName: "!!!" }), null);
  });
});

describe("repeats", () => {
  test("refuse one character or one group of up to 4 repeated", () => {
    for (const password of ["aaaaaaaaaaaaaaa", "abababababababab", "abcabcabcabcabcab", "abcdabcdabcdabcd", "AbAbAbAbAbAbAbAb", "aAaaaaaaaaaaaaaa", "abABabababababab", "🦝".repeat(15), "!!!!!!!!!!!!!!!!", "12 12 12 12 12 12 "]) {
      assert.equal(check(password), "too_common", password);
    }
  });

  test("allow a group of 5", () => {
    assert.equal(check("abcdeabcdeabcde"), null);
  });

  test("come after the length", () => {
    assert.equal(check("aaaa"), "too_short");
    assert.equal(check("a".repeat(129)), "too_long");
  });
});

describe("hashing", () => {
  test("hashes and verifies the NFC form", async () => {
    const hasher = new PasswordHasher(DEFAULT_HASHING_QUEUE);
    const composed = "caf\u00e9 otter lantern";
    const decomposed = "caf" + DECOMPOSED_E + " otter lantern";
    assert.equal(normalizePassword(decomposed), composed);
    const phc = await hashPassword(hasher, decomposed);
    assert.ok(await verifyPassword(hasher, phc, composed));
    assert.ok(await verifyPassword(hasher, phc, decomposed));
    assert.ok(await hasher.verify(phc, composed), "the stored hash is of the NFC form");
    assert.ok(!(await hasher.verify(phc, decomposed)));
    assert.ok(!(await verifyPassword(hasher, phc, "cafe otter lantern")));
  });
});
