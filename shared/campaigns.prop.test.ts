import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { DISPLAY_NAME_MAX, hasVisibleCharacter, NameBody } from "./accounts.ts";
import { CAMPAIGN_NAME_MAX, campaignName, mailSafeName } from "./campaigns.ts";

/*
 * The name rules over generated text (docs/design/m2-campaigns.md, section
 * 12, Names): a campaign name that passes is always in its one stored form
 * and visible, display names and campaign names take and refuse the same
 * names within a display name's length, and a name an email may carry
 * holds nothing a mail client turns into a link.
 */

/** Characters a name rule must decide on: fillers, blanks, marks, controls, format characters, lone surrogates, spaces and plain letters. */
const TRICKY = ["a", "Z", "\u00e9", "e\u0301", "\u0301", "\u3164", "\u115f", "\uffa0", "\u2800", "\u2801", "\u200b", "\u200d", "\u00ad", "\u202e", "\u0000", "\u0007", "\ud800", "\udfff", " ", "\t", "\u00a0", "7", "-", "$", "\u{1F99D}", "\u6625"];
const name = fc.oneof(
  fc.array(fc.constantFrom(...TRICKY), { maxLength: 90 }).map((parts) => parts.join("")),
  fc.string({ maxLength: 90 }),
  fc.string({ unit: "binary", maxLength: 90 }),
);

test("a campaign name that passes is trimmed, composed, 1 to 80 code points, well formed and visible, and passes again as itself", () => {
  holds(
    fc.property(name, (text) => {
      const out = campaignName(text);
      if (out === null) return;
      assert.equal(out, out.normalize("NFC").trim());
      const n = [...out].length;
      assert.ok(n >= 1 && n <= CAMPAIGN_NAME_MAX, `${n} code points`);
      assert.ok(out.isWellFormed());
      assert.ok(!/[\p{Cc}\p{Cf}]/u.test(out));
      assert.ok(hasVisibleCharacter(out));
      assert.equal(campaignName(out), out);
    }),
    2_000,
  );
});

test("within a display name's length, display names and campaign names take and refuse the same names", () => {
  holds(
    fc.property(name, (text) => {
      if ([...text.normalize("NFC").trim()].length > DISPLAY_NAME_MAX) return;
      assert.equal(NameBody.safeParse({ displayName: text }).success, campaignName(text) !== null, JSON.stringify(text));
    }),
    2_000,
  );
});

test("a name an email may carry holds no character of a link or an address, and at most 4 digits", () => {
  const mailish = fc.array(fc.constantFrom("a", "B", "\u00e9", "\u0301", "1", "9", "\u0661", " ", "'", "\u2019", "-", "&", ",", "!", "?", "(", ")", ".", "/", ":", "@", "#", "%", "+", "_", "\u00a0"), { minLength: 1, maxLength: 20 }).map((p) => p.join(""));
  holds(
    fc.property(fc.oneof(mailish, fc.string({ maxLength: 20 })), (text) => {
      if (!mailSafeName(text)) return;
      assert.ok(!/[./:@#%+_\u00a0<>]/.test(text), JSON.stringify(text));
      assert.ok((text.match(/\p{Nd}/gu)?.length ?? 0) <= 4, JSON.stringify(text));
    }),
    2_000,
  );
});
