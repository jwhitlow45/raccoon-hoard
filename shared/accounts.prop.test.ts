import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { EMAIL_MAX, NameBody, hasVisibleCharacter, normalizeEmail } from "./accounts.ts";

/*
 * The address rule over generated text (docs/design/m1-accounts.md,
 * section 11, Addresses): what passes is always one plain address in its
 * one form, and no variant of case or surrounding space makes a second.
 */

const ATOM_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!#$%&'*+/=?^_`{|}~-".split("");
const atom = fc.array(fc.constantFrom(...ATOM_CHARS), { minLength: 1, maxLength: 10 }).map((c) => c.join(""));
const local = fc.array(atom, { minLength: 1, maxLength: 4 }).map((a) => a.join("."));
const label = fc
  .tuple(fc.constantFrom(..."abcxyzABC019".split("")), fc.array(fc.constantFrom(..."abz09-Q".split("")), { maxLength: 8 }), fc.constantFrom(..."abcZ09".split("")))
  .map(([first, middle, last]) => `${first}${middle.join("")}${last}`);
const host = fc.tuple(fc.array(label, { minLength: 1, maxLength: 3 }), fc.constantFrom("com", "Org", "co", "x1", "1x")).map(([labels, top]) => [...labels, top].join("."));
const address = fc.tuple(local, host).map(([l, h]) => `${l}@${h}`);
const padding = fc.array(fc.constantFrom(" ", "\t"), { maxLength: 3 }).map((p) => p.join(""));

/** Characters that a header or a list could be built from, and anything outside printable ASCII. */
const FORBIDDEN = [" ", ",", ";", "<", ">", "(", ")", '"', "\\", "[", "]", ":", "\r", "\n", "\u0000", "\u007f", "\u0085", "\u00a0", "\u2028", "\u202e", "\u212a", "\u00e9", "@"];

test("case and space variants of an address are one address, its lowercase", () => {
  holds(
    fc.property(address, padding, padding, fc.array(fc.boolean(), { minLength: 80, maxLength: 80 }), (a, before, after, flips) => {
      const variant = [...a].map((c, i) => (flips[i % flips.length] ? c.toUpperCase() : c.toLowerCase())).join("");
      assert.equal(normalizeEmail(`${before}${variant}${after}`), a.toLowerCase());
    }),
    500,
  );
});

test("whatever passes is one plain address, at most 254 characters, in its own one form", () => {
  holds(
    fc.property(fc.oneof(address, fc.string({ maxLength: 40 }), fc.string({ unit: "binary", maxLength: 40 }), fc.emailAddress()), (text) => {
      const out = normalizeEmail(text);
      if (out === null) return;
      assert.ok(out.length <= EMAIL_MAX);
      assert.match(out, /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9.-]+$/);
      assert.equal(normalizeEmail(out), out);
    }),
    2_000,
  );
});

test("one forbidden character anywhere in an address makes it no address", () => {
  holds(
    fc.property(address, fc.constantFrom(...FORBIDDEN), fc.nat(), (a, bad, at) => {
      const i = 1 + (at % (a.length - 1));
      // A second @ is only forbidden inside the address, where it splits it in three or makes a part empty.
      assert.equal(normalizeEmail(`${a.slice(0, i)}${bad}${a.slice(i)}`), null);
    }),
    2_000,
  );
});

/*
 * The visible-character rule over generated text (docs/design/m2-campaigns.md,
 * section 1, Names): text of only invisible code points never passes as a
 * display name, one visible code point among them always does, and a lone
 * surrogate never does.
 */

const INVISIBLE = ["\u3164", "\u115f", "\uffa0", "\u2800", "\u200b", "\u200c", "\u200d", "\u2060", "\ufeff", "\u034f", "\u00ad", "\u0301", "\u0302", "\u20dd", "\ufe0f", " "];
const invisibleRun = fc.array(fc.constantFrom(...INVISIBLE), { minLength: 0, maxLength: 12 }).map((c) => c.join(""));
const visible = fc.constantFrom("a", "Z", "\u00e9", "7", "-", "$", "\u5f20", "\u{1F99D}");
const nameOf = (text: string) => NameBody.safeParse({ displayName: text }).success;

test("text of invisible code points is never visible and never a display name", () => {
  holds(
    fc.property(invisibleRun, (text) => {
      assert.equal(hasVisibleCharacter(text), false);
      assert.equal(nameOf(text), false);
    }),
    300,
  );
});

test("one visible code point among invisible ones makes the text visible", () => {
  holds(
    fc.property(invisibleRun, visible, invisibleRun, (before, one, after) => {
      assert.equal(hasVisibleCharacter(`${before}${one}${after}`), true);
      // A zero-width format character fails the older control and format rule, not this one.
      const text = `${before}${one}${after}`;
      assert.equal(nameOf(text), !/\p{Cf}/u.test(text.trim()));
    }),
    300,
  );
});

test("a lone surrogate anywhere makes a display name fail", () => {
  holds(
    fc.property(invisibleRun, fc.constantFrom("\ud800", "\udbff", "\udc00", "\udfff"), fc.constantFrom("Bree", "", "\u{1F99D}"), (before, lone, after) => {
      assert.equal(nameOf(`${before}Bree${lone}${after}`), false);
    }),
    300,
  );
});
