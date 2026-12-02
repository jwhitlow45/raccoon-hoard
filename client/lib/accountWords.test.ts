import assert from "node:assert/strict";
import { test } from "node:test";
import { commonWords, emailChangeSlowed, fullAtSignUpWords, reauthSlowedWords, signUpSlowedWords, signUpToJoinWords, WORDS } from "./accountWords.ts";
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
