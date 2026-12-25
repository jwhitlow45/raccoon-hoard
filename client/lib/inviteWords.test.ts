import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { codeLine, dayWords, emailHint, emailSent, emailSlowedWords, fullWords, inviteCodeWords, inviteLinkLabel, inviteRefusal, INVITE_WORDS, inviteSummary, joinSlowedWords, madeWords, timeWords } from "./inviteWords.ts";

/** The invite screens' words (docs/design/m2-campaigns.md, Appendix F). */

const SOON = new Date(Date.now() + 7 * 86_400_000).toISOString();

test("a new invite says what its link and code do, and a DM invite names its link alone", () => {
  const until = dayWords(SOON);
  assert.equal(
    madeWords({ role: "player", maxUses: 6, expiresAt: SOON }, true),
    `Anyone with this link can join as a Player until ${until}, up to 6 people, and with the code for the next 24 hours. Copy them now: this is the only time they show.`,
  );
  assert.equal(madeWords({ role: "dm", maxUses: 1, expiresAt: SOON }, false), `Anyone with this link can join as a DM until ${until}, up to 1 person. Copy it now: this is the only time it shows.`);
  assert.equal(madeWords({ role: "viewer", maxUses: 1, expiresAt: SOON }, true).startsWith("Anyone with this link can join as a Viewer until"), true);
});

test("Day one's code line groups the code, and a row says its role, uses and code", () => {
  assert.equal(codeLine("K7QH2MXA4F", "hoard.example.com"), "Or type this code at hoard.example.com/join within 24 hours: K7QH 2MXA 4F");
  assert.equal(inviteSummary({ role: "player", uses: 2, maxUses: 6 }), "Player ·\u00a02 of 6 joined");
  assert.equal(inviteCodeWords({ codeExpiresAt: null, byEmail: false }), "No code");
  assert.equal(inviteCodeWords({ codeExpiresAt: SOON, byEmail: true }), "Sent by email");
  assert.match(inviteCodeWords({ codeExpiresAt: SOON, byEmail: false }), /^Code works until /);
});

test("days carry the year only when it is not this year's, and times the day only when it is not today", () => {
  const now = new Date(2026, 11, 1, 12);
  assert.equal(dayWords(new Date(2026, 11, 8, 9).toISOString(), now, "en-US"), "Dec 8");
  assert.equal(dayWords(new Date(2027, 0, 3, 9).toISOString(), now, "en-US"), "Jan 3, 2027");
  assert.equal(timeWords(new Date(2026, 11, 1, 22, 30).toISOString(), now, "en-US"), "10:30 PM");
  assert.equal(timeWords(new Date(2026, 11, 2, 9, 5).toISOString(), now, "en-US"), "Dec 2, 9:05 AM");
});

test("each limit at Join has its own words, and a full campaign says the server's number", () => {
  assert.equal(joinSlowedWords(new ApiError(429, "rate_limited", 2400, { limit: "invite:site" })), "This server has had too many wrong codes. Try again in 40 minutes, or ask your DM for the link.");
  assert.equal(joinSlowedWords(new ApiError(429, "rate_limited", 60, { limit: "join:ip" })), INVITE_WORDS.joinsSlowed);
  assert.equal(joinSlowedWords(new ApiError(429, "rate_limited", 60, { limit: "join:campaign" })), INVITE_WORDS.campaignBusy);
  assert.equal(joinSlowedWords(new ApiError(429, "rate_limited", 240, { limit: "invite:ip" })), "Too many tries from your network. Try again in 4 minutes.");
  assert.equal(fullWords("Lanterns of Vel", new ApiError(409, "campaign_full", null, { max: 12 })), "Lanterns of Vel has 12 members, the most this server allows.");
  assert.equal(fullWords("Lanterns of Vel", new ApiError(409, "campaign_full", null, {})), "Lanterns of Vel has 50 members, the most this server allows.");
});

test("a refused invite has its words, or leaves the page to the shell, which asks again", () => {
  let asked = 0;
  const retry = () => asked++;
  const realFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = ((input: RequestInfo | URL) => {
    fetched.push(String(input));
    return Promise.reject(new TypeError("offline"));
  }) as typeof fetch;
  try {
    assert.equal(inviteRefusal(new ApiError(409, "too_many_invites", null), 0, retry), INVITE_WORDS.tooMany);
    assert.equal(inviteRefusal(new ApiError(429, "rate_limited", 60, { limit: "invites:new" }), 0, retry), INVITE_WORDS.madeTooMany);
    assert.deepEqual(fetched, []);
    assert.equal(inviteRefusal(new ApiError(403, "email_unconfirmed", null), 0, retry), INVITE_WORDS.unconfirmed);
    assert.deepEqual(fetched, ["/api/account"], "an unconfirmed address asks again who the device is, so the banner catches up");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(asked, 0);
  for (const code of ["campaign_archived", "dm_only", "not_found"] as const) assert.equal(inviteRefusal(new ApiError(409, code, null), 0, retry), null, code);
  assert.equal(asked, 3);
});

test("Day one's link says what is left of it, in whole days, hours or minutes, a whole day for the hour before it", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const left = (ms: number) => inviteLinkLabel(new Date(now + ms).toISOString(), now);
  const MINUTE = 60_000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  assert.equal(left(7 * DAY - 300), "Invite link, good for 7 days", "made a moment ago");
  // D-261201-114: a new 7-day link says 7 days for its first hour, on a client clock a few minutes fast too, then counts down.
  assert.equal(left(7 * DAY - 2 * MINUTE), "Invite link, good for 7 days");
  assert.equal(left(7 * DAY - 59 * MINUTE), "Invite link, good for 7 days");
  assert.equal(left(7 * DAY - HOUR), "Invite link, good for 6 days");
  assert.equal(left(7 * DAY - 61 * MINUTE), "Invite link, good for 6 days");
  assert.equal(left(6 * DAY + 23 * HOUR), "Invite link, good for 6 days");
  assert.equal(left(DAY), "Invite link, good for 1 day");
  assert.equal(left(DAY + 20 * HOUR), "Invite link, good for 1 day");
  assert.equal(left(DAY - MINUTE), "Invite link, good for 1 day");
  assert.equal(left(DAY - HOUR), "Invite link, good for 23 hours");
  assert.equal(left(HOUR + 59 * MINUTE), "Invite link, good for 1 hour");
  assert.equal(left(59 * MINUTE), "Invite link, good for 59 minutes");
  assert.equal(left(MINUTE), "Invite link, good for 1 minute");
  assert.equal(left(10_000), "Invite link, good for 1 minute");
});

test("Send by email names the role the panel shows, the address it went to, and each of its limits", () => {
  assert.equal(emailHint("player", 7), "Sends an invite for one person, as a Player, good for 7 days.");
  assert.equal(emailHint("viewer", 7), "Sends an invite for one person, as a Viewer, good for 7 days.");
  assert.equal(emailHint("dm", 7), "Sends an invite for one person, as a DM, good for 7 days.");
  assert.equal(emailSent("dana@example.com"), "Invite sent to dana@example.com.");
  assert.deepEqual(emailSlowedWords(new ApiError(429, "rate_limited", 3600, { limit: "mail:inviter" })), {
    text: "You've sent 20 invites by email today, the most this server allows. Try again tomorrow.",
    field: false,
  });
  assert.deepEqual(emailSlowedWords(new ApiError(429, "rate_limited", 3600, { limit: "mail:invitee" })), { text: "That address has had 3 invites from this server today. Try again tomorrow.", field: true });
  assert.deepEqual(emailSlowedWords(new ApiError(429, "rate_limited", 2400, { limit: "mail:campaign-invites" })), {
    text: "This server has sent all the invite emails it can for now. Try again in 40 minutes.",
    field: false,
  });
  assert.equal(emailSlowedWords(new ApiError(429, "rate_limited", 60, { limit: "invites:new" })), null);
  assert.equal(emailSlowedWords(new ApiError(409, "too_many_invites", null)), null);
});
