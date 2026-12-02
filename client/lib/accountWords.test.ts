import assert from "node:assert/strict";
import { test } from "node:test";
import { commonWords, emailChangeSlowed, fullAtSignUpWords, onlyDmWords, reauthSlowedWords, signUpSlowedWords, signUpToJoinWords, splitLastCharacter, WORDS } from "./accountWords.ts";
import { ApiError } from "./api.ts";

/** The words a screen shows for a failure it has none of its own for (docs/design/m1-accounts.md, Appendix F). */

test("only a request that got no answer reads as an unreachable server", () => {
  assert.equal(commonWords(new ApiError(0, "network", null)), WORDS.network);
  assert.equal(commonWords(new ApiError(429, "busy", 2)), WORDS.busy);
  assert.equal(commonWords(new ApiError(429, "rate_limited", 240)), "Too many tries from your network. Try again in 4 minutes.");
  assert.equal(commonWords(new ApiError(429, undefined, null)), "Too many tries from your network. Try again in 1 minute.");
  for (const err of [new ApiError(500, "internal", null), new ApiError(503, undefined, null), new ApiError(404, "not_found", null), new TypeError("not JSON"), "thrown text"]) {
    assert.equal(commonWords(err), WORDS.failed, String(err));
  }
});

test("a sensitive change's slowed words offer Forgot password only on a server with email", () => {
  assert.equal(reauthSlowedWords(true), "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or use Forgot password.");
  assert.equal(reauthSlowedWords(false), "Too many tries. If you don't recognize a device, sign it out from Signed-in devices, or ask the person who runs this server to reset your password.");
});

test("a sign-up's 429 says which budget refused it, an invite's own included", () => {
  assert.equal(signUpSlowedWords("signup:ip", 60), WORDS.signupsSlowed);
  assert.equal(signUpSlowedWords("signup:site", 60), WORDS.serverFull);
  assert.equal(signUpSlowedWords("mail:ip", 60), WORDS.mailSlowed);
  assert.equal(signUpSlowedWords("mail:invite", 60), "This invite has sent all the sign-up links it can today. Try again tomorrow, or ask the person who sent it.");
  assert.equal(signUpSlowedWords(undefined, 240), "Too many tries from your network. Try again in 4 minutes.");
});

test("an email change's 429 says which mail budget refused it, and puts the new address's under its field", () => {
  assert.deepEqual(emailChangeSlowed("mail:account", 3600), { field: null, text: WORDS.linksSlowed });
  assert.deepEqual(emailChangeSlowed("mail:dest", 2400), { field: "newEmail", text: "That address has had a lot of email from this server lately. Try again in 40 minutes." });
  assert.deepEqual(emailChangeSlowed("mail:changes", 60), { field: null, text: "This server has sent all the email change links it can for now. Try again in 1 minute." });
  for (const limit of [undefined, "reauth:try", "mail:to"]) assert.equal(emailChangeSlowed(limit, 60), null, String(limit));
});

test("sign-up from a campaign invite names the campaign, and a full one gives the server's number and says no account was made", () => {
  assert.equal(signUpToJoinWords("Lanterns of Vel"), "Sign up to join Lanterns of Vel.");
  assert.equal(fullAtSignUpWords("Lanterns of Vel", new ApiError(409, "campaign_full", null, { max: 3 })), "Lanterns of Vel has 3 members, the most this server allows, so no account was made. Ask your DM.");
  for (const max of [undefined, 0, -1, 2.5, "3"]) {
    assert.equal(fullAtSignUpWords("X", new ApiError(409, "campaign_full", null, { max })), "X has 50 members, the most this server allows, so no account was made. Ask your DM.", String(max));
  }
});

test("Delete account's only_dm words name each campaign in order, as given, and say each or it by their number", () => {
  const sentence = (names: string[]) => onlyDmWords(names.map((name) => ({ name }))).map((part) => (typeof part === "string" ? part : part.name)).join("");
  assert.equal(sentence(["Lanterns of Vel"]), "You're the only DM of Lanterns of Vel. Make another member a DM of it, or delete it, before you delete your account.");
  assert.equal(sentence(["Lanterns of Vel", "The Long Road"]), "You're the only DM of Lanterns of Vel and The Long Road. Make another member a DM of each, or delete it, before you delete your account.");
  assert.equal(sentence(["A", "B", "C", "D"]), "You're the only DM of A, B, C and D. Make another member a DM of each, or delete it, before you delete your account.");
  // Each campaign comes back as the same object, so the page links it by its ID.
  const campaigns = [{ id: "1" }, { id: "2" }];
  assert.deepEqual(onlyDmWords(campaigns).filter((part) => typeof part !== "string"), campaigns);
  assert.ok(onlyDmWords(campaigns).every((part) => typeof part === "string" || campaigns.includes(part)));
});

test("a name splits before its last character as a person sees one, an emoji or an accented letter whole", () => {
  assert.deepEqual(splitLastCharacter("Oz"), ["O", "z"]);
  assert.deepEqual(splitLastCharacter("A"), ["", "A"]);
  assert.deepEqual(splitLastCharacter(""), ["", ""]);
  // A family emoji of 5 code points, and an e with its accent as a second code point.
  assert.deepEqual(splitLastCharacter("Hearth \u{1f469}\u200d\u{1f469}\u200d\u{1f467}"), ["Hearth ", "\u{1f469}\u200d\u{1f469}\u200d\u{1f467}"]);
  assert.deepEqual(splitLastCharacter("Cafe\u0301"), ["Caf", "e\u0301"]);
});
