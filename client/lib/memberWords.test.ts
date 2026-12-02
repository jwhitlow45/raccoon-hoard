import assert from "node:assert/strict";
import { test } from "node:test";
import { endSharedWords, keepSharedWords, leftWords, onePersonWords, removedWords, removeWords, roleChangeAction, roleChangeWords, roleDoneWords } from "./memberWords.ts";

/** The words of role changes, Remove and Leave campaign (docs/design/m2-campaigns.md, Appendix F). */

test("a role change's confirm step says what the new role reads and changes, and what a DM who stops loses", () => {
  assert.equal(roleChangeWords("Corin", "player", "dm", false), "Make Corin a DM? A DM reads and changes everything in this campaign, your secrets included, and can remove anyone.");
  assert.equal(roleChangeWords("Corin", "dm", "player", false), "Corin stops being a DM at once, and the invites Corin made stop working.");
  assert.equal(roleChangeWords("Bree", "dm", "viewer", true), "You stop being a DM at once, and the invites you made stop working.");
  assert.equal(roleChangeWords("Corin", "player", "viewer", false), "Make Corin a Viewer? Viewers read what the party reads and write nothing.");
  assert.equal(roleChangeWords("Corin", "viewer", "player", false), "Make Corin a Player? Players read what you share with the party and write their own notes.");
  assert.equal(roleChangeAction("dm"), "Make DM");
  assert.equal(roleChangeAction("viewer"), "Change role");
  assert.equal(roleDoneWords("Corin", "player", false), "Corin is now a Player.");
  assert.equal(roleDoneWords("Bree", "viewer", true), "You're now a Viewer.");
});

test("Remove's box counts the shared invites, one alone and a count not known yet included", () => {
  assert.equal(removeWords("Corin"), "Remove Corin? Corin loses access to this campaign at once.");
  assert.equal(endSharedWords(2), "Also end the 2 shared invites, so the group link stops working. People who haven't joined yet will need a new one.");
  assert.equal(endSharedWords(1), "Also end the shared invite, so the group link stops working. People who haven't joined yet will need a new one.");
  assert.equal(endSharedWords(null), "Also end the shared invites, so the group link stops working. People who haven't joined yet will need a new one.");
  assert.equal(endSharedWords(1200), "Also end the 1,200 shared invites, so the group link stops working. People who haven't joined yet will need a new one.");
  assert.equal(keepSharedWords("Corin"), "Corin can come back through a shared invite that still works.");
  assert.equal(onePersonWords("Corin"), "If Corin holds an invite for one person that still works, such as an unused email invite, it still lets Corin in.");
  assert.equal(removedWords("Corin"), "Corin is removed.");
  assert.equal(leftWords("Lanterns of Vel"), "You left Lanterns of Vel.");
});
