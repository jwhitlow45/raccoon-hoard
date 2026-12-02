import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { cleanTitle, isRealDate, matchKey, NAME_KEYS_MAX, nameKeys, pageTitle } from "./pages.ts";

/*
 * Names and keys over generated text (docs/design/m3-pages.md, section 1
 * and section 12's Titles and keys row): a key holds only letters and
 * digits, and case, accents, apostrophes and spacing never change it, a
 * name's keys are at most 16 distinct keys of its word starts, and a
 * cleaned title is always one line.
 */

const LETTERS = ["a", "B", "\u00e9", "e\u0301", "\u00df", "\u0130", "\ufb01", "\u216b", "\u6771", "\u00c5", "7", "\u0663", "\u03a3", "\u03c3", "\u03c2"];
const BETWEEN = [" ", "  ", "'", "\u2019", "-", ".", "\t", "\u00a0", "\u0301"];
const word = fc.array(fc.constantFrom(...LETTERS), { minLength: 1, maxLength: 6 }).map((parts) => parts.join(""));
const words = fc.array(word, { minLength: 1, maxLength: 24 });
const text = fc.oneof(fc.string({ maxLength: 90 }), fc.string({ unit: "binary", maxLength: 90 }), words.map((w) => w.join(" ")));

test("a key holds only letters and digits with no marks, and is its own key", () => {
  holds(
    fc.property(text, (name) => {
      const key = matchKey(name);
      assert.match(key, /^[\p{L}\p{N}]*$/u);
      assert.doesNotMatch(key, /\p{M}/u);
      assert.equal(matchKey(key), key);
    }),
    2_000,
  );
});

test("case, accents written either way, apostrophes and spacing between words never change a key", () => {
  holds(
    fc.property(words, fc.array(fc.constantFrom(...BETWEEN), { minLength: 24, maxLength: 24 }), (parts, gaps) => {
      const plain = matchKey(parts.join(""));
      const spaced = parts.map((p, i) => (i === 0 ? p : `${gaps[i] ?? " "}${p}`)).join("");
      assert.equal(matchKey(spaced), plain);
      assert.equal(matchKey(parts.join("").toUpperCase()), plain);
      assert.equal(matchKey(parts.join("").normalize("NFD")), plain);
      assert.equal(matchKey(parts.join("").normalize("NFC")), plain);
    }),
    1_000,
  );
});

test("a name keeps at most 16 distinct keys, the whole name's first, each the key of what follows a word start", () => {
  holds(
    fc.property(text, (name) => {
      const keys = nameKeys(name);
      assert.ok(keys.length <= NAME_KEYS_MAX);
      assert.equal(new Set(keys).size, keys.length);
      assert.ok(keys.every((k) => k !== ""));
      if (matchKey(name) !== "") assert.equal(keys[0], matchKey(name));
      const suffixes = new Set([matchKey(name), ...[...name.matchAll(/[\p{L}\p{N}'\u2019]+/gu)].map((m) => matchKey(name.slice(m.index)))]);
      assert.ok(keys.every((k) => suffixes.has(k)));
    }),
    2_000,
  );
});

test("a cleaned title is one line, trimmed, with no text direction mark, and a title that passes the rule is its own stored form", () => {
  holds(
    fc.property(text, (typed) => {
      const cleaned = cleanTitle(typed);
      assert.doesNotMatch(cleaned, /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u);
      assert.equal(cleaned, cleaned.trim());
      const title = pageTitle(cleaned);
      if (title !== null) assert.equal(pageTitle(title), title);
    }),
    2_000,
  );
});

test("a date is real exactly when the calendar has it", () => {
  holds(
    fc.property(fc.integer({ min: 0, max: 9_999 }), fc.integer({ min: 0, max: 13 }), fc.integer({ min: 0, max: 32 }), (year, month, day) => {
      const text = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      const date = new Date(Date.UTC(2000, month - 1, day));
      date.setUTCFullYear(year);
      const real = year >= 1 && month >= 1 && month <= 12 && day >= 1 && date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
      assert.equal(isRealDate(text), real, text);
    }),
    3_000,
  );
});
