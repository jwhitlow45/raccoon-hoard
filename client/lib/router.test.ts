import assert from "node:assert/strict";
import { test } from "node:test";
import { needsSession, newPagePath, pagePath, parseRoute, signInPath } from "./router.ts";
import { HOME, MEMBERS, PAGE_TYPES, SETTINGS, sectionOfType, sectionPath, TRASH, WHO_KNOWS } from "./sections.ts";

/** The app's paths (docs/design/m1-accounts.md, section 7, and docs/design/m2-campaigns.md, section 5.1). */

const ID = "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b";

test("Sign in, Sign up, Account and the campaign pages have paths of their own, and any other path is unknown", () => {
  assert.deepEqual(parseRoute("/signin", ""), { name: "signIn", next: "/" });
  assert.deepEqual(parseRoute("/signin/", "?next=%2Fcampaigns%2Fnew"), { name: "signIn", next: "/campaigns/new" });
  assert.deepEqual(parseRoute("/signup", ""), { name: "signUp" });
  assert.deepEqual(parseRoute("/account/", ""), { name: "account" });
  assert.deepEqual(parseRoute("/", ""), { name: "home" });
  assert.deepEqual(parseRoute("/campaigns", ""), { name: "campaigns" });
  assert.deepEqual(parseRoute("/campaigns/new/", ""), { name: "newCampaign" });
  for (const path of ["/nowhere", "/people", "/c", "/c/", `/c/${ID}/people/more`, "/campaigns/other"]) assert.deepEqual(parseRoute(path, ""), { name: "unknown" }, path);
  for (const path of ["/", "/account", "/campaigns", "/campaigns/new", `/c/${ID}`, "/nowhere"]) assert.equal(needsSession(parseRoute(path, "")), true, path);
  assert.equal(needsSession(parseRoute("/signup", "")), false);
  assert.equal(needsSession(parseRoute("/signin", "")), false);
});

test("a campaign's paths carry its ID, Home at /c/<id> and each section at /c/<id>/<section>", () => {
  const home = parseRoute(`/c/${ID}`, "");
  assert.equal(home.name === "campaign" && `${home.id} ${home.section.label}`, `${ID} Home`);
  const people = parseRoute(`/c/${ID}/people/`, "");
  assert.equal(people.name === "campaign" && `${people.id} ${people.section.label}`, `${ID} People`);
  const settings = parseRoute(`/c/${ID}/settings`, "");
  assert.equal(settings.name === "campaign" && settings.section, SETTINGS);
  const members = parseRoute(`/c/${ID}/members`, "");
  assert.equal(members.name === "campaign" && members.section, MEMBERS);
  // The trash is a section of its own (docs/design/m3-pages.md, section 5.9).
  const trash = parseRoute(`/c/${ID}/trash`, "");
  assert.equal(trash.name === "campaign" && trash.section, TRASH);
  assert.equal(sectionPath(ID, TRASH), `/c/${ID}/trash`);
  // Who knows what is a section of its own too, which App shows a DM alone (docs/design/m4-audiences.md, section 5.5).
  const knows = parseRoute(`/c/${ID}/who-knows-what`, "");
  assert.equal(knows.name === "campaign" && knows.section, WHO_KNOWS);
  assert.equal(sectionPath(ID, WHO_KNOWS), `/c/${ID}/who-knows-what`);
  // A section this build does not have, such as one a later build adds, shows Home.
  const later = parseRoute(`/c/${ID}/journal`, "");
  assert.equal(later.name === "campaign" && later.section, HOME);
  for (const section of [HOME, ...PAGE_TYPES, MEMBERS, WHO_KNOWS, SETTINGS, TRASH]) {
    const route = parseRoute(sectionPath(ID, section), "");
    assert.equal(route.name === "campaign" && route.id === ID && route.section, section, section.label);
  }
  // An ID is passed on as written, and the server answers one that is not a campaign's.
  const odd = parseRoute("/c/not%20an%20id", "");
  assert.equal(odd.name === "campaign" && odd.id, "not an id");
  const broken = parseRoute("/c/%E0%A4%A", "");
  assert.equal(broken.name === "campaign" && broken.id, "%E0%A4%A");
});

test("a page lives at /c/<id>/pages/<pageId>, and New page at /c/<id>/pages/new with the type it starts at", () => {
  const PAGE = "8f8a3c1e-2b4d-4e6f-9a0b-1c2d3e4f5a6b";
  assert.deepEqual(parseRoute(pagePath(ID, PAGE), ""), { name: "campaign", id: ID, section: HOME, page: { kind: "page", id: PAGE } });
  assert.deepEqual(parseRoute(newPagePath(ID), ""), { name: "campaign", id: ID, section: HOME, page: { kind: "new", type: null } });
  assert.deepEqual(parseRoute(...(newPagePath(ID, "place").split(/(?=\?)/) as [string, string])), { name: "campaign", id: ID, section: sectionOfType("place"), page: { kind: "new", type: "place" } });
  assert.deepEqual(parseRoute(`/c/${ID}/pages/new`, "?type=note"), { name: "campaign", id: ID, section: HOME, page: { kind: "new", type: null } });
  assert.deepEqual(parseRoute(`/c/${ID}/people`, ""), { name: "campaign", id: ID, section: sectionOfType("person"), page: null });
  assert.deepEqual(parseRoute(`/c/${ID}/pages/${PAGE}/more`, ""), { name: "unknown" });
  // Characters and Lore join the index, in section 5.9's order.
  assert.deepEqual(
    PAGE_TYPES.map((s) => s.label),
    ["Sessions", "Quests", "Characters", "People", "Places", "Factions", "Items", "Lore", "Bestiary", "Maps", "Handouts"],
  );
  assert.deepEqual([sectionOfType("character").mark, sectionOfType("lore").mark], ["#e38cf2", "#c3e66b"]);
});

test("the path to return to after sign-in stays on this origin", () => {
  assert.deepEqual(parseRoute("/signin", "?next=%2F%2Fevil.example"), { name: "signIn", next: "/" });
  assert.deepEqual(parseRoute("/signin", "?next=https%3A%2F%2Fevil.example"), { name: "signIn", next: "/" });
  assert.equal(signInPath("/"), "/signin");
  assert.equal(signInPath("/people?x=1"), "/signin?next=%2Fpeople%3Fx%3D1");
  assert.equal(signInPath("//evil.example"), "/signin");
});

test("the pages an email link opens, Forgot password and Join have paths of their own and show signed out", () => {
  for (const [path, name] of [
    ["/welcome", "welcome"],
    ["/forgot", "forgot"],
    ["/reset/", "reset"],
    ["/confirm", "confirm"],
    ["/join", "join"],
    ["/join/", "join"],
  ] as const) {
    assert.deepEqual(parseRoute(path, ""), { name });
    assert.equal(needsSession(parseRoute(path, "")), false, path);
  }
});
