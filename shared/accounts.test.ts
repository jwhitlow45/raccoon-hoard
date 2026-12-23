import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { carriesCampaignInvite, DEFAULT_LOOK, EMAIL_MAX, EmailChangeBody, hasVisibleCharacter, InviteSignUpBody, LOOK_SCALES, LookBody, normalizeEmail, SignInBody, SignUpBody } from "./accounts.ts";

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

/** The request bodies of section 3, as the server and the client both check them. */
describe("the bodies", () => {
  const field = (result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) => (result.success ? null : (result.error?.issues[0]?.path.join(".") ?? ""));

  test("an address takes its one form, and anything that is not one fails as the email field", () => {
    const parsed = SignInBody.parse({ email: "  Bree@Example.COM ", password: "x" });
    assert.equal(parsed.email, "bree@example.com");
    for (const email of ["a@example.com,b@example.com", "a@example.com\r\n", '"a"@example.com', "a@example.com.", "x".repeat(1_025)]) {
      assert.equal(field(SignInBody.safeParse({ email, password: "x" })), "email", JSON.stringify(email).slice(0, 40));
    }
  });

  test("a password typed to sign in is 1 to 128 code points once composed, within 4,096 bytes as sent", () => {
    const ok = (password: string) => SignInBody.safeParse({ email: "a@example.com", password }).success;
    assert.equal(ok("x"), true);
    assert.equal(ok("x".repeat(128)), true);
    assert.equal(ok("\u{1F99D}".repeat(128)), true, "an emoji counts as one");
    assert.equal(ok("e\u0301".repeat(128)), true, "256 as typed, 128 once composed");
    assert.equal(ok(""), false);
    assert.equal(ok("x".repeat(129)), false);
    assert.equal(ok("e\u0301".repeat(129)), false);
    // One e and 2,048 accents: 4,097 bytes as sent, refused before it is ever normalized.
    assert.equal(ok(`e${"\u0301".repeat(2_048)}`), false);
  });

  test("a new password is held only to the byte cap here, so its rules can answer with their reason", () => {
    const body = (password: string) => InviteSignUpBody.safeParse({ invite: "x", email: "a@example.com", displayName: "Bree", password });
    assert.equal(body("").success, true);
    assert.equal(body("x".repeat(4_096)).success, true);
    assert.equal(field(body("x".repeat(4_097))), "password");
    assert.equal(field(body("\u00e9".repeat(2_049))), "password", "4,098 bytes of 2,049 characters");
  });

  test("an email change takes the new address in its one form and the current password as sign-in does", () => {
    const parsed = EmailChangeBody.parse({ password: "x", email: " New@Example.COM\t" });
    assert.equal(parsed.email, "new@example.com");
    assert.equal(field(EmailChangeBody.safeParse({ password: "x", email: "a@example.com,b@example.com" })), "email");
    assert.equal(field(EmailChangeBody.safeParse({ password: "", email: "a@example.com" })), "password");
    assert.equal(field(EmailChangeBody.safeParse({ password: "x".repeat(129), email: "a@example.com" })), "password");
  });

  test("a display name is trimmed and composed, then 1 to 40 code points with no control or format character", () => {
    const body = (displayName: string) => InviteSignUpBody.safeParse({ invite: "x", email: "a@example.com", displayName, password: "x" });
    const parsed = body("  Bre\u0065\u0301 \t");
    assert.equal(parsed.success && parsed.data.displayName, "Bre\u00e9");
    assert.equal(body("x".repeat(40)).success, true);
    assert.equal(body("\u{1F99D}".repeat(40)).success, true);
    for (const name of ["", " \t ", "x".repeat(41), "Bree\u0000", "Bree\u001b[31m", "Bree\u200b", "Bree\u202e", "Bree\nVale"]) {
      assert.equal(field(body(name)), "displayName", JSON.stringify(name));
    }
  });

  test("a display name needs a code point others can see and must be well formed", () => {
    const body = (displayName: string) => InviteSignUpBody.safeParse({ invite: "x", email: "a@example.com", displayName, password: "x" });
    const blank = ["\u3164", "\u115f", "\uffa0", "\u2800", "\u3164\u2800\uffa0", "\u034f", "\u00ad", "\u0301", "\u0301\u0302", "\ud800", "Bree\udc00", "\ud83e"];
    for (const name of blank) assert.equal(field(body(name)), "displayName", JSON.stringify(name));
    for (const name of ["Bree", "\u3164Bree\u2800", "\u00e9", "\u5f20\u4f1f", "42", "!", "\u2603", "\u0301e", "\u{1F99D}"]) {
      assert.equal(body(name).success, true, JSON.stringify(name));
    }
  });

  test("hasVisibleCharacter() is true for a letter, number, punctuation or symbol that is not ignorable or a braille blank", () => {
    for (const text of ["a", "\u00e9", "7", "-", "$", "\u{1F99D}", "\u3164a", "\u2800\u2801", "\u0301x"]) assert.equal(hasVisibleCharacter(text), true, JSON.stringify(text));
    for (const text of ["", " ", "\u3164", "\u115f", "\uffa0", "\u2800", "\u200b\u200c\u200d\u2060\ufeff", "\u0301", "\u0301\u0302\u0303", "\u034f", "\u00ad", "\ufe0f"]) {
      assert.equal(hasVisibleCharacter(text), false, JSON.stringify(text));
    }
  });
});

describe("the invites a sign-up body carries", () => {
  const issue = (result: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) => (result.success ? null : (result.error?.issues[0]?.path.join(".") ?? ""));
  const person = { email: "a@example.com", displayName: "Bree", password: "x" };

  test("sign-up by email takes a sign-up invite, a campaign invite by link or by code, or none, and never two", () => {
    for (const body of [{}, { invite: "x" }, { campaignInvite: "x" }, { campaignCode: "K7QH2MXA4F" }]) {
      assert.equal(SignUpBody.safeParse({ email: "a@example.com", ...body }).success, true, JSON.stringify(body));
    }
    for (const body of [{ invite: "x", campaignInvite: "y" }, { invite: "x", campaignCode: "y" }, { campaignInvite: "x", campaignCode: "y" }]) {
      assert.equal(issue(SignUpBody.safeParse({ email: "a@example.com", ...body })), "invite", JSON.stringify(body));
    }
  });

  test("sign-up without email takes exactly one invite, and the campaign its preview showed only with a campaign invite", () => {
    for (const body of [{ invite: "x" }, { campaignInvite: "x", campaignId: "c" }, { campaignCode: "x", campaignId: "c" }]) {
      assert.equal(InviteSignUpBody.safeParse({ ...person, ...body }).success, true, JSON.stringify(body));
    }
    for (const body of [{}, { invite: "x", campaignInvite: "y", campaignId: "c" }, { campaignInvite: "x", campaignCode: "y", campaignId: "c" }]) {
      assert.equal(issue(InviteSignUpBody.safeParse({ ...person, ...body })), "invite", JSON.stringify(body));
    }
    for (const body of [{ campaignInvite: "x" }, { campaignCode: "x" }, { invite: "x", campaignId: "c" }]) {
      assert.equal(issue(InviteSignUpBody.safeParse({ ...person, ...body })), "campaignId", JSON.stringify(body));
    }
    assert.equal(carriesCampaignInvite({ campaignCode: "" }), true);
    assert.equal(carriesCampaignInvite({}), false);
  });
});

describe("the look", () => {
  test("is one of the four sizes and a font that is on or off, and nothing near them", () => {
    for (const scale of LOOK_SCALES) for (const easyFont of [true, false]) assert.deepEqual(LookBody.parse({ scale, easyFont }), { scale, easyFont });
    for (const scale of [84, 90, 99, 101, 131, 0, -100, 1.15, 100.5, "100", null, undefined, NaN]) assert.equal(LookBody.safeParse({ scale, easyFont: false }).success, false, String(scale));
    for (const easyFont of ["true", 1, 0, null, undefined]) assert.equal(LookBody.safeParse({ scale: 100, easyFont }).success, false, String(easyFont));
  });

  test("starts at a size and a font the table's defaults have", () => {
    const schema = readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8");
    assert.ok(schema.includes(`ui_scale smallint not null default ${DEFAULT_LOOK.scale} check (ui_scale in (${LOOK_SCALES.join(", ")}))`));
    assert.ok(schema.includes(`easy_font boolean not null default ${DEFAULT_LOOK.easyFont}`));
  });
});
