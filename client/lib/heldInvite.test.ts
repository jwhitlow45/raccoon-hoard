import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { InvitePreview } from "#shared/campaigns.ts";
import { dropHeldInvite, heldCode, heldInvite, holdCode, inviteFields, rememberPreview, stillHeld } from "./heldInvite.ts";
import type { JoinSource } from "./joinFlow.ts";
import { captureLinkFragment, forgetLinkSecret, linkSecret } from "./linkFragment.ts";

/** The campaign invite Join keeps for Sign in and Sign up (docs/design/m2-campaigns.md, section 5.3). */

const PREVIEW: InvitePreview = { campaign: { id: "c1", name: "Lanterns of Vel" }, role: "player", invitedBy: "Bree", expiresAt: "2026-12-08T00:00:00.000Z", member: null };
const OTHER: InvitePreview = { ...PREVIEW, campaign: { id: "c2", name: "Salt and Ash" } };

/** Opens a link in the tab, as main.tsx captures one before the app renders. */
function openLink(href: string): void {
  const url = new URL(href);
  captureLinkFragment({ href: url.href, hash: url.hash }, () => undefined);
}

/** A code's preview as Join shows it: the flow holds the code, then the page notes the preview. */
function showCode(code: string, preview: InvitePreview = PREVIEW): JoinSource {
  const source: JoinSource = { kind: "code", code };
  holdCode(code);
  rememberPreview(source, preview);
  return source;
}

/** A link's preview as Join shows it, for the link the tab holds. */
function showLink(preview: InvitePreview = PREVIEW): JoinSource {
  const source: JoinSource = { kind: "link", link: linkSecret()! };
  holdCode(null);
  rememberPreview(source, preview);
  return source;
}

beforeEach(() => {
  holdCode(null);
  forgetLinkSecret();
});

test("nothing is held until Join shows a preview, and a link that reaches Sign up unchecked is not one", () => {
  assert.equal(heldInvite(), null);
  openLink("https://hoard.example.com/join#invite=first");
  assert.equal(linkSecret()?.kind, "campaign_invite");
  assert.equal(heldInvite(), null, "Join has not shown this link's preview");
  holdCode("K7QH2MXA4F");
  assert.equal(heldInvite(), null, "a held code with no preview is not shown either");
});

test("a link's invite is held while its link is the one open, and goes once it is forgotten or the link opens again", () => {
  openLink("https://hoard.example.com/join#invite=first");
  showLink();
  const held = heldInvite();
  assert.equal(held?.source.kind, "link");
  assert.equal(held?.preview, PREVIEW);
  assert.equal(stillHeld(held!), true);
  openLink("https://hoard.example.com/join#invite=first");
  assert.equal(heldInvite(), null, "the same link opened again is a new opening, which Join checks again");
  assert.equal(stillHeld(held!), false);

  openLink("https://hoard.example.com/join#invite=second");
  showLink();
  forgetLinkSecret();
  assert.equal(heldInvite(), null);
});

test("a campaign invite link the tab holds comes before a code, as Join's start puts them", () => {
  openLink("https://hoard.example.com/join#invite=first");
  showCode("K7QH2MXA4F", OTHER);
  assert.equal(heldInvite(), null, "the link is the invite, and Join has not shown its preview");
  forgetLinkSecret();
  assert.equal(heldInvite()?.preview, OTHER);
});

test("a link's preview names its own campaign, never one an earlier code showed", () => {
  showCode("K7QH2MXA4F", OTHER);
  openLink("https://hoard.example.com/join#invite=first");
  assert.equal(heldInvite(), null, "the link Join has not checked yet");
  showLink();
  assert.equal(heldInvite()?.preview, PREVIEW);
});

test("a code's invite is held while no link opens after it, whatever happens to a link open before", () => {
  openLink("https://hoard.example.com/welcome#token=abc");
  showCode("K7QH2MXA4F");
  const held = heldInvite();
  assert.equal(held?.source.kind, "code", "a link open before the code does not replace it");
  forgetLinkSecret();
  assert.equal(heldInvite()?.key, held?.key, "a link open before the code, now forgotten, changes nothing");
  openLink("https://hoard.example.com/signup#invite=owner");
  assert.equal(heldInvite(), null, "a link opened after the code is the newer ask");
  assert.equal(heldCode(), "K7QH2MXA4F", "only Join's rules retire the code");
});

test("the code Join retires, or a new one it shows, replaces the invite held", () => {
  showCode("K7QH2MXA4F");
  const first = heldInvite()!;
  showCode("ABCDEFGHJK", OTHER);
  assert.equal(stillHeld(first), false);
  assert.equal(heldInvite()?.preview, OTHER);
  holdCode(null);
  assert.equal(heldInvite(), null);
});

test("a drop forgets the invite used, its link or its code, and leaves one that replaced it", () => {
  showCode("K7QH2MXA4F");
  const code = heldInvite()!;
  dropHeldInvite(code);
  assert.equal(heldCode(), null);
  assert.equal(heldInvite(), null);

  openLink("https://hoard.example.com/join#invite=first");
  showLink();
  const link = heldInvite()!;
  dropHeldInvite(link);
  assert.equal(linkSecret(), null);

  openLink("https://hoard.example.com/join#invite=second");
  showLink();
  const second = heldInvite()!;
  showCode("ABCDEFGHJK");
  forgetLinkSecret();
  dropHeldInvite(second);
  assert.equal(heldCode(), "ABCDEFGHJK", "an answer for an invite no longer held drops nothing");
  assert.equal(heldInvite()?.source.kind, "code");
});

test("a sign-up body carries a link's token as campaignInvite and a code as campaignCode", () => {
  openLink("https://hoard.example.com/join#invite=tok");
  assert.deepEqual(inviteFields({ kind: "link", link: linkSecret()! }), { campaignInvite: "tok" });
  assert.deepEqual(inviteFields({ kind: "code", code: "K7QH2MXA4F" }), { campaignCode: "K7QH2MXA4F" });
});
