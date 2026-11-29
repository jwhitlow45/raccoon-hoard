import assert from "node:assert/strict";
import { test } from "node:test";
import { captureLinkFragment, forgetLinkSecret, linkSecret, parseLinkFragment } from "./linkFragment.ts";

/** A sign-up invite's link and an email link (docs/design/m1-accounts.md, section 4.1). */

/** A stand-in for `window.location` that changes as `history.replaceState` changes it, as the real one does. */
function liveLocation(href: string) {
  const url = new URL(href);
  const loc = {
    get pathname() {
      return url.pathname;
    },
    get search() {
      return url.search;
    },
    get hash() {
      return url.hash;
    },
  };
  const replaced: string[] = [];
  const replace = (to: string) => {
    replaced.push(to);
    const next = new URL(to, url);
    url.hash = next.hash;
    url.pathname = next.pathname;
    url.search = next.search;
  };
  return { loc, replace, replaced };
}

test("takes the invite out of the address and keeps it, read before the address changes", () => {
  // Built from pieces so the secret scan does not read a made-up token as a key.
  const token = "abcDEF123_-".repeat(3) + "abcDEF1234";
  const { loc, replace, replaced } = liveLocation(`https://hoard.example.com/signup?x=1#invite=${token}`);
  captureLinkFragment(loc, replace);
  assert.deepEqual(replaced, ["/signup?x=1"]);
  assert.equal(loc.hash, "");
  assert.deepEqual(linkSecret(), { kind: "invite", token });
  forgetLinkSecret();
  assert.equal(linkSecret(), null);
});

test("leaves an address without an invite alone, and keeps any invite value for the server to judge", () => {
  const plain = liveLocation("https://hoard.example.com/people#section");
  captureLinkFragment(plain.loc, plain.replace);
  assert.deepEqual(plain.replaced, []);
  assert.equal(parseLinkFragment(""), null);
  assert.equal(parseLinkFragment("#invite="), null);
  assert.deepEqual(parseLinkFragment("#other=1&invite=%20short%20"), { kind: "invite", token: "short" });
  assert.equal(parseLinkFragment(`#invite=${"x".repeat(300)}`)?.token.length, 256);
});

test("takes an email link's token out of the address the same way, on every page that takes one", () => {
  const token = "zyx987_-zyx987_-zyx987_-zyx987_-zyx987_-zyx";
  for (const path of ["/welcome", "/reset", "/confirm"]) {
    const { loc, replace, replaced } = liveLocation(`https://hoard.example.com${path}#token=${token}`);
    captureLinkFragment(loc, replace);
    assert.deepEqual(replaced, [path]);
    assert.equal(loc.hash, "");
    assert.deepEqual(linkSecret(), { kind: "token", token });
  }
  forgetLinkSecret();
});

test("an empty token still leaves the address bar, and holds nothing", () => {
  const { loc, replace, replaced } = liveLocation("https://hoard.example.com/reset#token=");
  captureLinkFragment(loc, replace);
  assert.deepEqual(replaced, ["/reset"]);
  assert.equal(linkSecret(), null);
});
