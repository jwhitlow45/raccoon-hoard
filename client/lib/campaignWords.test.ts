import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { campaignLimitWords, createdWords, deletedWords, deleteWarning, emptySectionsWords, initials, joinedWords, memberCountWords, memberHomeWords, nameProblemWords, newCampaignsSpentWords, onlyDmCampaignsOf, roleWord } from "./campaignWords.ts";

/** The campaign screens' words (docs/design/m2-campaigns.md, Appendix F). */

test("under the index a DM reads that empty sections fill in as they add pages, and a Player that a DM's shares fill them too (WORDS-FABLE-10)", () => {
  assert.equal(emptySectionsWords("dm", 2), "Empty sections fill in as you add pages. Nothing to set up first.");
  assert.equal(emptySectionsWords("player", 1), "Empty sections fill in as your DM shares pages or you add your own.");
  assert.equal(emptySectionsWords("player", 2), "Empty sections fill in as your DMs share pages or you add your own.");
});

test("roles, a member's Home and the index's member count say Appendix F's words", () => {
  assert.deepEqual([roleWord("dm"), roleWord("player"), roleWord("viewer")], ["DM", "Player", "Viewer"]);
  const at = { narrow: false, adds: true, dmCount: 1 };
  assert.equal(memberHomeWords("player", at), "You're a Player. What your DM shares with you is in the sections on the left. You can write pages of your own there too, and only you see them.");
  assert.equal(memberHomeWords("player", { ...at, dmCount: 2 }), "You're a Player. What your DMs share with you is in the sections on the left. You can write pages of your own there too, and only you see them.");
  assert.equal(memberHomeWords("player", { narrow: true, adds: false, dmCount: 1 }), "You're a Player. What your DM shares with you is in the sections under Menu.", "nobody writes in an archived campaign or a preview");
  assert.equal(memberHomeWords("viewer", at), "You're a Viewer, so you read what the party reads. It's in the sections on the left.");
  assert.equal(memberHomeWords("viewer", { ...at, narrow: true }), "You're a Viewer, so you read what the party reads. It's in the sections under Menu.");
  assert.equal(memberCountWords(1), "Just you so far");
  assert.equal(memberCountWords(4), "4 members");
  assert.equal(memberCountWords(1200), "1,200 members");
  assert.deepEqual([1, 3, 1200].map(joinedWords), ["1 person has joined", "3 people have joined", "1,200 people have joined"]);
});

test("each refused name, and each limit with the server's own number", () => {
  assert.equal(nameProblemWords("empty"), "Give your campaign a name.");
  assert.equal(nameProblemWords("long"), "Use at most 80 characters.");
  assert.equal(nameProblemWords("blank"), "Use at least one letter, number or symbol.");
  assert.equal(campaignLimitWords(new ApiError(409, "campaign_limit", null, { max: 20 })), "You're a DM of 20 campaigns, the most this server allows. Delete one you no longer need first.");
  assert.equal(campaignLimitWords(new ApiError(409, "campaign_limit", null, { max: 3 })), "You're a DM of 3 campaigns, the most this server allows. Delete one you no longer need first.");
  assert.equal(newCampaignsSpentWords(new ApiError(429, "rate_limited", 3600, { limit: "campaigns:new", max: 5 })), "You've started 5 campaigns today, the most this server allows. Try again tomorrow.");
  // An answer without a number, or with one that is not a count, says the default.
  for (const max of [undefined, "5", -1, 0, 1.5, Number.NaN]) {
    assert.equal(newCampaignsSpentWords(new ApiError(429, "rate_limited", 1, { max })), "You've started 5 campaigns today, the most this server allows. Try again tomorrow.", String(max));
  }
});

test("Settings' delete step and Your campaigns after it name the campaign", () => {
  assert.equal(deleteWarning("Lanterns of Vel"), "This deletes Lanterns of Vel for everyone, with everything in it. This can't be undone.");
  assert.equal(deletedWords("Lanterns of Vel"), "Lanterns of Vel is deleted.");
});

test("Delete account's only_dm refusal names its well formed campaigns, and one that names none is no list", () => {
  const id = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";
  const refusal = (campaigns: unknown) => new ApiError(409, "only_dm", null, { campaigns });
  assert.deepEqual(onlyDmCampaignsOf(refusal([{ id, name: "Lanterns of Vel" }, { id: "../account", name: "Bad" }, { id, name: 7 }, null])), [{ id, name: "Lanterns of Vel" }]);
  for (const campaigns of [[], [{ id: "not-a-campaign", name: "Bad" }], undefined, "Lanterns"]) assert.equal(onlyDmCampaignsOf(refusal(campaigns)), null, JSON.stringify(campaigns));
  assert.equal(onlyDmCampaignsOf(new ApiError(429, "busy", 2)), null);
  assert.equal(onlyDmCampaignsOf(new Error("lost")), null);
});

test("when a campaign was made: today, or the day, with the year when it is another", () => {
  const now = new Date(2026, 11, 1, 18, 30);
  assert.equal(createdWords(new Date(2026, 11, 1, 0, 5).toISOString(), now, "en-US"), "created today");
  assert.equal(createdWords(new Date(2026, 10, 30, 23, 59).toISOString(), now, "en-US"), "created Nov 30");
  assert.equal(createdWords(new Date(2025, 11, 1, 12).toISOString(), now, "en-US"), "created Dec 1, 2025");
  assert.equal(createdWords("not a date", now, "en-US"), "created");
});

test("a crest takes up to two initials, past small words and in any script", () => {
  assert.equal(initials("Lanterns of Vel"), "LV");
  assert.equal(initials("The Long Road"), "LR");
  assert.equal(initials("curse of strahd reloaded"), "CS");
  assert.equal(initials("\u00e9t\u00e9 sombre"), "\u00c9S");
  assert.equal(initials("\u6625\u306e\u65c5"), "\u6625");
  assert.equal(initials("\u{1F409} \u{1F409}"), "\u{1F409}");
  assert.equal(initials("  (Untitled)  "), "(");
});
