import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CAMPAIGN_NAME_MAX, campaignName, campaignNameProblem, DeleteCampaignBody, mailSafeName, NewCampaignBody, RenameCampaignBody, typedNameMatches } from "./campaigns.ts";

/** Campaign names and the names an email may carry (docs/design/m2-campaigns.md, sections 1 and 6). */

describe("campaignName", () => {
  test("trims and composes, and takes 1 to 80 code points", () => {
    assert.equal(campaignName("  Lanterns of Vel \t"), "Lanterns of Vel");
    assert.equal(campaignName("Cafe\u0301 Noir"), "Caf\u00e9 Noir");
    assert.equal(campaignName("x".repeat(CAMPAIGN_NAME_MAX)), "x".repeat(80));
    // Code points, not UTF-16 units, so 80 emoji fit.
    assert.equal(campaignName("\u{1F99D}".repeat(80)), "\u{1F99D}".repeat(80));
    assert.equal(campaignNameProblem("x".repeat(81)), "long");
    assert.equal(campaignNameProblem("\u{1F99D}".repeat(81)), "long");
    // Counted once composed, so a decomposed letter counts once.
    assert.equal(campaignName("e\u0301".repeat(80)), "\u00e9".repeat(80));
  });

  test("names what is wrong: empty, long, nothing visible, or a control, format or lone surrogate beside visible ones", () => {
    for (const text of ["", "   ", "\t\n"]) assert.equal(campaignNameProblem(text), "empty", JSON.stringify(text));
    for (const text of ["\u3164", "\u115f", "\uffa0", "\u2800\u2800", "\u200b\u200b", "\u0301", "\u200d", "\u00ad"]) assert.equal(campaignNameProblem(text), "blank", JSON.stringify(text));
    for (const text of ["Vel\u0000", "Vel\u200bNoir", "Vel\u202e", "Vel\u0007", "Vel\ud800", "Vel\udfff x", "\u2066Vel"]) assert.equal(campaignNameProblem(text), "characters", JSON.stringify(text));
    for (const text of ["Lanterns of Vel", "The Long Road", "\u00c9t\u00e9", "\u6625\u306e\u65c5", "Campaign 2026", "(555) 555-0100", "a", "\u{1F409}"]) assert.equal(campaignNameProblem(text), null, text);
  });

  test("the body takes the name in its stored form, and refuses the rest as the name field", () => {
    assert.deepEqual(NewCampaignBody.parse({ name: " Lanterns of Vel " }), { name: "Lanterns of Vel" });
    for (const name of ["", "\u3164", "x".repeat(81), "a\u0000", "a\ud800", "y".repeat(1_025), 7, null]) {
      const parsed = NewCampaignBody.safeParse({ name });
      assert.equal(parsed.success, false, JSON.stringify(name));
      assert.deepEqual(parsed.error?.issues[0]?.path, ["name"]);
    }
    assert.equal(NewCampaignBody.safeParse({}).success, false);
  });

  test("a rename takes the name by the same rule as a new campaign", () => {
    assert.deepEqual(RenameCampaignBody.parse({ name: " Cafe\u0301 of Vel " }), { name: "Caf\u00e9 of Vel" });
    for (const name of ["", "\u3164", "x".repeat(81), "a\u0000", "a\ud800", 7]) assert.deepEqual(RenameCampaignBody.safeParse({ name }).error?.issues[0]?.path, ["name"], JSON.stringify(name));
  });
});

describe("typedNameMatches", () => {
  test("takes the name trimmed and composed, and otherwise exactly as stored", () => {
    const stored = "Caf\u00e9 of Vel";
    for (const typed of [stored, `  ${stored}\t`, "Cafe\u0301 of Vel", " Cafe\u0301 of Vel "]) assert.equal(typedNameMatches(typed, stored), true, JSON.stringify(typed));
    for (const typed of ["caf\u00e9 of vel", "Cafe of Vel", "Caf\u00e9  of Vel", "Caf\u00e9 of Vel.", "Caf\u00e9 of Ve", "", "Caf\u00e9\u200b of Vel", "Caf\u00e9\u00a0of Vel"]) {
      assert.equal(typedNameMatches(typed, stored), false, JSON.stringify(typed));
    }
  });

  test("the deletion's body takes any text up to its cap, which only the match decides on", () => {
    for (const name of ["", " ", "\u3164", "x".repeat(1_024), "a\ud800"]) assert.deepEqual(DeleteCampaignBody.parse({ name }), { name });
    for (const body of [{ name: "y".repeat(1_025) }, { name: 7 }, { name: null }, {}]) assert.deepEqual(DeleteCampaignBody.safeParse(body).error?.issues[0]?.path, ["name"], JSON.stringify(body));
  });
});

describe("mailSafeName", () => {
  test("takes letters, marks, digits, spaces and ' ’ - & , ! ? ( ) only", () => {
    for (const name of ["Bree", "Lanterns of Vel", "Bree's Table", "Bree\u2019s Table", "Rock-and-Roll", "Dungeons & Dragons", "Yes, Really!", "Who? (Me)", "Caf\u00e9", "Cafe\u0301", "\u6625\u306e\u65c5", "Campaign 2026"]) {
      assert.equal(mailSafeName(name), true, name);
    }
    for (const name of ["evil.example", "a/b", "http://x", "bree@example", "50% off", "#1", "a_b", "a\u00a0b", "a\tb", "a\nb", "\u{1F409}", "a:b", "a;b", "<b>", ""]) {
      assert.equal(mailSafeName(name), false, JSON.stringify(name));
    }
  });

  test("allows 4 digits in all and refuses 5, wherever they sit, so a phone number never becomes a link", () => {
    assert.equal(mailSafeName("1234"), true);
    assert.equal(mailSafeName("Year 2026"), true);
    assert.equal(mailSafeName("12345"), false);
    assert.equal(mailSafeName("(555) 555-0100"), false);
    assert.equal(mailSafeName("1 2 3 4 5"), false);
    assert.equal(mailSafeName("Room 12 and 345"), false);
    // Digits of any script count, since a mail client may read them.
    assert.equal(mailSafeName("\u0661\u0662\u0663\u0664\u0665"), false);
    assert.equal(mailSafeName("\u0661\u0662\u0663\u0664"), true);
  });
});
