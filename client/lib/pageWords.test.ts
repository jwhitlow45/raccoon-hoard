import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "./api.ts";
import { bytesWords, changedWords, changeTypeWords, onlyWords, dayOneHint, emptyListWords, fieldGoneWords, markedNameWords, markOf, newOfTypeWords, newPageAudienceWords, pageCountWords, pageReadWords, pageRefusal, statusWords, titleProblemWords } from "./pageWords.ts";

/** The page screens' words (docs/design/m3-pages.md, Appendix G). */

test("a new page's audience: Only you for a DM page, or Only the DMs when there are more, whom the sentences name, and Only me for a Player's", () => {
  assert.deepEqual([onlyWords("dms", 1), onlyWords("dms", 2), onlyWords("author", 2)], ["Only you", "Only the DMs", "Only me"]);
  assert.equal(newPageAudienceWords("dm", 1), "Only you see a new page.");
  assert.equal(newPageAudienceWords("dm", 2), "Only you and the other DMs see a new page.");
  assert.equal(newPageAudienceWords("player", 1), "Only you see a new page. Not even the DM sees it.");
  assert.equal(newPageAudienceWords("player", 2), "Only you see a new page. Not even the DMs see it.");
  assert.equal(dayOneHint(1), "Only you see a new page. Share it from the box under its title when the party should read it.");
  assert.equal(dayOneHint(2), "Only you and the other DMs see a new page. Share it from the box under its title when the party should read it.");
});

test("a title's refusals, a list's words and a marked name", () => {
  assert.deepEqual(
    (["empty", "long", "blank", "characters"] as const).map(titleProblemWords),
    ["Give the page a name.", "Use at most 80 characters.", "Use at least one letter, number or symbol.", "Use letters, numbers, spaces, punctuation and symbols only."],
  );
  assert.deepEqual([newOfTypeWords("person"), newOfTypeWords("creature")], ["New person", "New creature"]);
  assert.deepEqual([pageCountWords(1), pageCountWords(12), pageCountWords(5_000)], ["1 page", "12 pages", "5,000 pages"]);
  assert.deepEqual([statusWords("item", "missing"), statusWords("item", "rare"), statusWords("lore", null)], ["Missing", null, null]);
  assert.deepEqual([markOf("person", "dead"), markOf("place", "destroyed"), markOf("item", "missing"), markOf("person", "alive"), markOf("place", "dead")], ["dead", "destroyed", "missing", null, null]);
  assert.equal(markedNameWords("Mira Vell", "dead"), "Mira Vell, dead");
  assert.equal(markedNameWords("Mira Vell", null), "Mira Vell");
});

test("Change type names the fields it removes in the type's own order", () => {
  assert.equal(changeTypeWords("Saltmere", "place", ["factions", "location", "status"], "person"), "Make Saltmere a Place? Status, Location and Factions don't belong to a Place, so they're removed.");
  assert.equal(changeTypeWords("Saltmere", "item", ["status"], "place"), "Make Saltmere an Item? Status doesn't belong to an Item, so it's removed.");
  assert.equal(fieldGoneWords("Status", "place"), "Status isn't part of a Place any more, so your change to it wasn't saved.");
  assert.equal(changeTypeWords("Saltmere", "lore", ["status"], "place"), "Make Saltmere a Lore page? Status doesn't belong to a Lore page, so it's removed.");
  // A value only some read that was ever shared takes its reveal history with it, as a secret's deletion says (B4-FABLE-4).
  assert.equal(changeTypeWords("Mira", "place", ["status"], "person", ["status"]), "Make Mira a Place? Status doesn't belong to a Place, so it's removed. Its reveal history goes with it.");
  assert.equal(changeTypeWords("Mira", "place", ["factions", "status"], "person", ["status", "factions"]), "Make Mira a Place? Status and Factions don't belong to a Place, so they're removed. Their reveal history goes with them.");
  assert.equal(changeTypeWords("Mira", "place", ["factions", "location", "status"], "person", ["factions"]), "Make Mira a Place? Status, Location and Factions don't belong to a Place, so they're removed. The reveal history of Factions goes with it.");
  assert.equal(changeTypeWords("Mira", "place", ["factions", "location", "status"], "person", ["location", "status"]), "Make Mira a Place? Status, Location and Factions don't belong to a Place, so they're removed. The reveal history of Status and Location goes with them.");
  assert.equal(changeTypeWords("Mira", "place", ["status"], "person", ["location"]), "Make Mira a Place? Status doesn't belong to a Place, so it's removed.", "a value Change type keeps keeps its history");
  assert.equal(fieldGoneWords("Rarity", "lore"), "Rarity isn't part of a Lore page any more, so your change to it wasn't saved.");
});

test("when a page changed, in whole units rounded down", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  assert.equal(changedWords(ago(30_000), now), "Changed just now");
  assert.equal(changedWords(ago(60_000), now), "Changed 1 minute ago");
  assert.equal(changedWords(ago(5 * 3_600_000 + 1), now), "Changed 5 hours ago");
  assert.equal(changedWords(ago(30 * 3_600_000), now), "Changed yesterday");
  assert.equal(changedWords(ago(3 * 86_400_000), now), "Changed 3 days ago");
  assert.equal(changedWords("2026-11-02T12:00:00Z", now), "Changed Nov 2");
  assert.equal(changedWords("2025-11-02T12:00:00Z", now), "Changed Nov 2, 2025");
});

test("the server's refusals carry its numbers into Appendix G's words", () => {
  const refusal = (status: number, code: string, detail: Record<string, unknown>) => new ApiError(status, code as never, null, { error: code, ...detail });
  assert.equal(pageRefusal(refusal(409, "page_limit", { max: 5_000, cap: "campaign" }), { change: false }), "This campaign has 5,000 DM pages, the most this server allows. Delete pages you no longer need, and delete them for good from the trash.");
  assert.equal(pageRefusal(refusal(409, "page_limit", { max: 100, cap: "player" }), { change: false }), "You have 100 pages only you can read in this campaign, the most this server allows. Delete some you no longer need, and delete them for good from the trash.");
  assert.equal(pageRefusal(refusal(429, "rate_limited", { limit: "pages:new", max: 500 }), { change: false }), "You've made 500 pages today, the most this server allows. Try again tomorrow.");
  assert.equal(pageRefusal(refusal(409, "page_space", { max: 268_435_456, cap: "campaign" }), { change: true }), "This campaign's DM pages hold 256 MiB, the most this server allows, so this change isn't saved. Delete pages for good from the trash to make room.");
  assert.equal(pageRefusal(refusal(409, "page_space", { max: 2_097_152, cap: "player" }), { change: false }), "Your pages only you can read here hold 2 MiB, the most this server allows. Delete some for good to make room.");
  assert.equal(pageRefusal(refusal(409, "secret_limit", { max: 50_000 }), { change: false }), "A copy of this page would take the campaign past 50,000 secrets, the most this server allows. Delete secrets you no longer need. Secrets on pages in the trash count until you delete those pages for good.");
  assert.equal(pageRefusal(refusal(409, "secret_limit", { max: 20_000 }), { change: true }), "This change would take the campaign past 20,000 secrets, the most this server allows, so it isn't saved. Delete secrets you no longer need. Secrets on pages in the trash count until you delete those pages for good.");
  assert.equal(pageRefusal(refusal(507, "storage_full", {}), { change: false }), "The server is short of space, so pages can't be made right now. Try again later.");
  const taken = "Another sign-in took over this device, so this page stopped. Reload to carry on.";
  assert.equal(pageRefusal(refusal(409, "session_changed", {}), { change: true }), taken);
  assert.equal(pageReadWords(refusal(409, "session_changed", {})), taken);
  assert.equal(pageReadWords(new ApiError(0, "network", null)), "Can't reach the server. Check your connection and try again.");
  assert.deepEqual([bytesWords(268_435_456), bytesWords(2_097_152), bytesWords(1_572_864), bytesWords(68_719_476_736), bytesWords(1_610_612_736)], ["256 MiB", "2 MiB", "1.5 MiB", "64 GiB", "1.5 GiB"]);
});

test("an empty list tells nobody to add a page who can't, and a Player that nothing is shared with them rather than what a DM puts there (WORDS-FABLE-1, WORDS-OPUS-7)", () => {
  const goesHere = "No people yet. Add who the party meets.";
  assert.equal(emptyListWords(goesHere, "dm", { archived: false, adds: true }), goesHere);
  assert.equal(emptyListWords(goesHere, "dm", { archived: true, adds: false }), "This section has no pages.", "an archived campaign's");
  assert.equal(emptyListWords(goesHere, "player", { archived: false, adds: true }), "Nothing in this section is shared with you yet. A page you add here is yours alone.");
  assert.equal(emptyListWords(goesHere, "player", { archived: false, adds: false }), "Nothing in this section is shared with you yet.", "a preview's");
  assert.equal(emptyListWords(goesHere, "viewer", { archived: false, adds: false }), "Nothing in this section is shared with you yet.");
  for (const role of ["player", "viewer"] as const) assert.equal(emptyListWords(goesHere, role, { archived: true, adds: false }), "Nothing in this section is shared with you.");
});

test("a page that couldn't be made says to connect to the internet only while the browser is offline, and that the server can't be reached while it is online", () => {
  const met = new ApiError(0, "network", null);
  const away = "Can't reach the server. Check your connection and try again.";
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  const said = (onLine: boolean) => {
    Object.defineProperty(globalThis, "navigator", { value: { onLine }, configurable: true });
    return [pageRefusal(met, { change: false }), pageRefusal(met, { change: true })];
  };
  try {
    assert.deepEqual(said(false), ["Connect to the internet to make a page.", away]);
    assert.deepEqual(said(true), [away, away]);
  } finally {
    Object.defineProperty(globalThis, "navigator", before);
  }
});
