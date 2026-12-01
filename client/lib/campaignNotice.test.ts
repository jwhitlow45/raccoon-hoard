import assert from "node:assert/strict";
import { test } from "node:test";
import { campaignDeleted, deletedCampaign, deletedCampaignShown } from "./campaignNotice.ts";
import { sessionGeneration, signedOut } from "./session.ts";

/** What Your campaigns says after a deletion (docs/design/m2-campaigns.md, Appendix F). */

test("names the campaign this tab deleted until Your campaigns has said it, then never again", () => {
  assert.equal(deletedCampaign(), null);
  campaignDeleted("Lanterns of Vel");
  assert.equal(deletedCampaign(), "Lanterns of Vel");
  assert.equal(deletedCampaign(), "Lanterns of Vel", "reading it says it nowhere yet");
  deletedCampaignShown();
  assert.equal(deletedCampaign(), null);
});

test("a sign-out since the deletion drops it, since it was about the account that deleted it", () => {
  campaignDeleted("The Long Road");
  signedOut(sessionGeneration());
  assert.equal(deletedCampaign(), null);
});
