import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { z } from "zod";
import { BROKEN_CHARACTER, LONE_SURROGATE, MAX_NAME, MAX_NOTES, MULTI_LINE, NAME_CHARS, SINGLE_LINE, line, name, notes, storable, whole } from "./text.ts";

const ok = (schema: z.ZodType, value: unknown) => assert.equal(schema.safeParse(value).success, true, `takes ${JSON.stringify(value)}`);
const refused = (schema: z.ZodType, value: unknown) => assert.equal(schema.safeParse(value).success, false, `refuses ${JSON.stringify(value)}`);

/** The messages zod gives for `value`, so a test can tell the half-character refusal from the control-character one. */
const messages = (schema: z.ZodType, value: unknown) => schema.safeParse(value).error?.issues.map((issue) => issue.message) ?? [];

const HALVES = ["\ud800", "a\udbffb", "\udc00", "x\udfff", "\udc00\ud800"];

describe("whole and storable", () => {
  test("half a surrogate pair is not whole, a pair is, and U+0000 is whole but not storable", () => {
    for (const s of HALVES) assert.equal(whole(s), false, JSON.stringify(s));
    for (const s of ["", "plain", "😀", "a😀b�"]) assert.equal(whole(s), true, JSON.stringify(s));
    assert.equal(whole("a\u0000b"), true);
    assert.equal(storable("a\u0000b"), false);
    assert.equal(storable("a\ud800"), false);
    assert.equal(storable("tab\tand\u0001"), true, "other control characters are jsonb's to store");
  });

  test("LONE_SURROGATE has no global flag, so test() keeps no state between calls", () => {
    assert.equal(LONE_SURROGATE.global, false);
    assert.equal(whole("\ud800"), false);
    assert.equal(whole("\ud800"), false);
  });
});

describe("line", () => {
  const ten = line(10);
  test("takes up to its bound and refuses one past it", () => {
    ok(ten, "");
    ok(ten, "a".repeat(10));
    refused(ten, "a".repeat(11));
  });

  test("refuses control characters and line or paragraph separators, tabs included", () => {
    for (const c of ["\u0000", "\t", "\n", "\r", "\u001b", "\u007f", "\u0085", "\u009f", "\u2028", "\u2029"]) refused(ten, `a${c}b`);
    assert.equal(SINGLE_LINE.test("a\u202eb"), true, "a direction character is a name's refusal, not a line's");
    ok(ten, "a\u202eb");
  });

  test("refuses half a character with its own words, and takes a whole pair", () => {
    for (const s of HALVES) assert.deepEqual(messages(ten, s), [BROKEN_CHARACTER], JSON.stringify(s));
    ok(ten, "😀");
  });
});

describe("name", () => {
  test("holds 1 to MAX_NAME characters", () => {
    assert.equal(MAX_NAME, 80);
    refused(name, "");
    ok(name, "a");
    ok(name, "a".repeat(MAX_NAME));
    refused(name, "a".repeat(MAX_NAME + 1));
  });

  test("counts an astral character as one, as zod 4.6.7 counts code points", () => {
    ok(name, "\u{1F99D}".repeat(MAX_NAME));
    refused(name, "\u{1F99D}".repeat(MAX_NAME + 1));
  });

  test("refuses control characters, separators and every text direction character", () => {
    for (const c of ["\u0000", "\t", "\n", "\u007f", "\u0085", "\u2028", "\u2029", "\u061c", "\u200e", "\u200f", "\u202a", "\u202e", "\u2066", "\u2069"]) {
      refused(name, `a${c}b`);
      assert.equal(NAME_CHARS.test(`a${c}b`), false, JSON.stringify(c));
    }
    ok(name, "Goblin éclat");
    ok(name, "a\u200db");
  });

  test("refuses half a character with its own words, and takes a whole pair", () => {
    for (const s of HALVES) assert.deepEqual(messages(name, s), [BROKEN_CHARACTER], JSON.stringify(s));
    ok(name, "😀");
  });
});

describe("notes", () => {
  test("holds up to MAX_NOTES characters", () => {
    assert.equal(MAX_NOTES, 4_000);
    ok(notes, "");
    ok(notes, "a".repeat(MAX_NOTES));
    refused(notes, "a".repeat(MAX_NOTES + 1));
  });

  test("keeps tabs and line breaks, and refuses every other control character", () => {
    ok(notes, "one\ttwo\nthree\r\nfour");
    for (const c of ["\u0000", "\u0008", "\u000b", "\u000c", "\u000e", "\u001f", "\u007f", "\u0085", "\u009f"]) {
      refused(notes, `a${c}b`);
      assert.equal(MULTI_LINE.test(`a${c}b`), false, JSON.stringify(c));
    }
  });

  test("refuses half a character with its own words, and takes a whole pair", () => {
    for (const s of HALVES) assert.deepEqual(messages(notes, s), [BROKEN_CHARACTER], JSON.stringify(s));
    ok(notes, "😀");
  });
});
