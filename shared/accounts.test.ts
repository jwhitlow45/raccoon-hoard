import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { EMAIL_MAX, normalizeEmail } from "./accounts.ts";

/** The address rule of docs/design/m1-accounts.md, section 1. */

describe("normalizeEmail", () => {
  test("trims spaces and tabs and lowercases, so case and space variants are one address", () => {
    for (const text of ["bree@example.com", "Bree@Example.COM", "  BREE@example.com\t", "\tbree@EXAMPLE.com "]) {
      assert.equal(normalizeEmail(text), "bree@example.com", JSON.stringify(text));
    }
  });

  test("takes every unquoted character a local part may hold, with single dots between", () => {
    for (const text of ["a.b.c@example.com", "o'brien@example.com", "a+tag@example.com", "!#$%&'*+/=?^_`{|}~-@example.com", "x@sub.example.co.uk", "x@a-b.example", "x@123.example", "x@example.c0m"]) {
      assert.equal(normalizeEmail(text), text, text);
    }
  });

  test("refuses comma lists, line breaks, quotes, comments, angle brackets, spaces and control characters", () => {
    for (const text of [
      "a@example.com,b@example.com",
      "a@example.com, b@example.com",
      "a@example.com\r\nBcc: b@example.com",
      "a@example.com\r\n",
      "\na@example.com",
      '"a b"@example.com',
      '"a"@example.com',
      "a(comment)@example.com",
      "Bree <a@example.com>",
      "<a@example.com>",
      "a b@example.com",
      "a@exa mple.com",
      "a\u0000@example.com",
      "a@example.com\u0007",
      "a @example.com",
    ]) {
      assert.equal(normalizeEmail(text), null, JSON.stringify(text));
    }
  });

  test("refuses a missing or doubled @, and dots at either end of the local part or doubled", () => {
    for (const text of ["", "@", "a", "a@", "@example.com", "a@@example.com", "a@b@example.com", ".a@example.com", "a.@example.com", "a..b@example.com"]) {
      assert.equal(normalizeEmail(text), null, JSON.stringify(text));
    }
  });

  test("refuses a host that is not two or more good labels with a letter in the last", () => {
    for (const text of ["a@example", "a@example.com.", "a@.example.com", "a@example..com", "a@-example.com", "a@example-.com", "a@ex_ample.com", "a@127.0.0.1", "a@[127.0.0.1]", "a@example.123", `a@${"x".repeat(64)}.com`]) {
      assert.equal(normalizeEmail(text), null, JSON.stringify(text));
    }
    assert.equal(normalizeEmail(`a@${"x".repeat(63)}.com`), `a@${"x".repeat(63)}.com`);
  });

  test("refuses anything outside ASCII, even a character that lowercases to ASCII", () => {
    for (const text of ["bré@example.com", "bree@exämple.com", "\u212Aaren@example.com", "bree@example.\u212Aom", "\u0130@example.com", "bree@bücher.de", "\uFF42ree@example.com"]) {
      assert.equal(normalizeEmail(text), null, JSON.stringify(text));
    }
  });

  test("allows 64 characters before the @ and 254 in all, and no more", () => {
    const local = "a".repeat(64);
    assert.equal(normalizeEmail(`${local}@example.com`), `${local}@example.com`);
    assert.equal(normalizeEmail(`${local}b@example.com`), null);
    const host = (length: number) => {
      const labels: string[] = [];
      let left = length;
      while (left > 0) {
        const size = Math.min(63, left === 64 ? 62 : left);
        labels.push("h".repeat(size));
        left -= size + 1;
      }
      return labels.join(".");
    };
    // Written out, so the test keeps SMTP's 254 whatever the constant says.
    const longest = `a@${host(252)}`;
    assert.equal(longest.length, 254);
    assert.equal(EMAIL_MAX, 254);
    assert.equal(normalizeEmail(longest), longest);
    const over = `ab@${host(252)}`;
    assert.equal(normalizeEmail(over), null);
  });

  test("a long run of spaces costs a linear scan", () => {
    const started = performance.now();
    assert.equal(normalizeEmail(`a${" ".repeat(200_000)}b@example.com`), null);
    assert.equal(normalizeEmail(`${" ".repeat(200_000)}a@example.com${" ".repeat(200_000)}`), "a@example.com");
    assert.ok(performance.now() - started < 500);
  });
});
