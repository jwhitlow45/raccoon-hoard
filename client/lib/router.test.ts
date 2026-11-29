import assert from "node:assert/strict";
import { test } from "node:test";
import { needsSession, parseRoute, signInPath } from "./router.ts";

/** The app's paths (docs/design/m1-accounts.md, section 7). */

test("Sign in and Sign up have paths of their own, and every other path is the campaign's", () => {
  assert.deepEqual(parseRoute("/signin", ""), { name: "signIn", next: "/" });
  assert.deepEqual(parseRoute("/signin/", "?next=%2Fpeople"), { name: "signIn", next: "/people" });
  assert.deepEqual(parseRoute("/signup", ""), { name: "signUp" });
  assert.deepEqual(parseRoute("/account/", ""), { name: "account" });
  assert.equal(needsSession(parseRoute("/account", "")), true);
  const people = parseRoute("/people", "");
  assert.equal(people.name === "campaign" && people.section.label, "People");
  const unknown = parseRoute("/nowhere", "");
  assert.equal(unknown.name === "campaign" && unknown.section.label, "Home");
  assert.equal(needsSession(people), true);
  assert.equal(needsSession(parseRoute("/signup", "")), false);
  assert.equal(needsSession(parseRoute("/signin", "")), false);
});

test("the path to return to after sign-in stays on this origin", () => {
  assert.deepEqual(parseRoute("/signin", "?next=%2F%2Fevil.example"), { name: "signIn", next: "/" });
  assert.deepEqual(parseRoute("/signin", "?next=https%3A%2F%2Fevil.example"), { name: "signIn", next: "/" });
  assert.equal(signInPath("/"), "/signin");
  assert.equal(signInPath("/people?x=1"), "/signin?next=%2Fpeople%3Fx%3D1");
  assert.equal(signInPath("//evil.example"), "/signin");
});

test("the pages an email link opens, and Forgot password, have paths of their own and show signed out", () => {
  for (const [path, name] of [
    ["/welcome", "welcome"],
    ["/forgot", "forgot"],
    ["/reset/", "reset"],
    ["/confirm", "confirm"],
  ] as const) {
    assert.deepEqual(parseRoute(path, ""), { name });
    assert.equal(needsSession(parseRoute(path, "")), false, path);
  }
});
