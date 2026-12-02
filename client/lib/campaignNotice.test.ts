import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignDeleted, campaignLeft, campaignNotice, campaignNoticeShown } from "./campaignNotice.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/** What Your campaigns says after a deletion or a leave (docs/design/m2-campaigns.md, Appendix F). */

test("says the campaign this tab deleted until Your campaigns has said it, then never again", () => {
  assert.equal(campaignNotice(), null);
  campaignDeleted("Lanterns of Vel");
  assert.equal(campaignNotice(), "Lanterns of Vel is deleted.");
  assert.equal(campaignNotice(), "Lanterns of Vel is deleted.", "reading it says it nowhere yet");
  campaignNoticeShown();
  assert.equal(campaignNotice(), null);
});

test("says the campaign this tab left in the same way", () => {
  campaignLeft("The Long Road");
  assert.equal(campaignNotice(), "You left The Long Road.");
  campaignNoticeShown();
  assert.equal(campaignNotice(), null);
});

test("a sign-out since the deletion drops it, since it was about the account that deleted it", () => {
  campaignDeleted("The Long Road");
  signedOut(sessionGeneration());
  assert.equal(campaignNotice(), null);
});
