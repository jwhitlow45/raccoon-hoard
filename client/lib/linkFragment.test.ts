import assert from "node:assert/strict";
import { test } from "node:test";
import { captureLinkFragment, forgetLinkSecret, linkSecret, linkStillOpen, parseLinkFragment } from "./linkFragment.ts";

/** A sign-up invite's link, a campaign invite's and an email link (docs/design/m1-accounts.md, section 4.1, and docs/design/m2-campaigns.md, section 5.3). */

/** A stand-in for `window.location` that changes as `history.replaceState` changes it, as the real one does. */
function liveLocation(href: string) {
  const url = new URL(href);
  const loc = {
    get href() {
      return url.href;
    },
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
    // As history.replaceState does, refuse a URL of another origin.
    if (next.origin !== url.origin) throw new Error(`SecurityError: ${next.origin} is another origin`);
    url.hash = next.hash;
    url.pathname = next.pathname;
    url.search = next.search;
  };
  return { loc, replace, replaced };
}

/** The held secret's kind and token, without the opening's number. */
function held() {
  const secret = linkSecret();
  return secret && { kind: secret.kind, token: secret.token };
}

test("takes the invite out of the address and keeps it, read before the address changes", () => {
  // Built from pieces so the secret scan does not read a made-up token as a key.
  const token = "abcDEF123_-".repeat(3) + "abcDEF1234";
  const { loc, replace, replaced } = liveLocation(`https://hoard.example.com/signup?x=1#invite=${token}`);
  captureLinkFragment(loc, replace);
  assert.deepEqual(replaced, ["https://hoard.example.com/signup?x=1"]);
  assert.equal(loc.hash, "");
  assert.deepEqual(held(), { kind: "invite", token });
  forgetLinkSecret();
  assert.equal(linkSecret(), null);
});

test("an invite opened on /join is a campaign invite, kept as its own kind, so Sign up never reads it as a sign-up invite", () => {
  const token = "abcDEF123_-".repeat(3) + "abcDEF1234";
  for (const path of ["/join", "/join/"]) {
    const { loc, replace, replaced } = liveLocation(`https://hoard.example.com${path}#invite=${token}`);
    captureLinkFragment(loc, replace);
    assert.deepEqual(replaced, [`https://hoard.example.com${path}`]);
    assert.deepEqual(held(), { kind: "campaign_invite", token }, path);
  }
  // Only the invite of /join: another path's invite, and /join's other links, keep their own kinds.
  assert.deepEqual(parseLinkFragment(`#invite=${token}`, "/signup"), { kind: "invite", token });
  assert.deepEqual(parseLinkFragment(`#invite=${token}`, "/joined"), { kind: "invite", token });
  assert.deepEqual(parseLinkFragment(`#token=${token}`, "/join"), { kind: "token", token });
  forgetLinkSecret();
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
    assert.deepEqual(replaced, [`https://hoard.example.com${path}`]);
    assert.equal(loc.hash, "");
    assert.deepEqual(held(), { kind: "token", token });
  }
  forgetLinkSecret();
});

test("takes an email change link's token out of the address, keeping its kind for Confirm email", () => {
  const token = "zyx987_-zyx987_-zyx987_-zyx987_-zyx987_-zyx";
  const { loc, replace, replaced } = liveLocation(`https://hoard.example.com/confirm#change=${token}`);
  captureLinkFragment(loc, replace);
  assert.deepEqual(replaced, ["https://hoard.example.com/confirm"]);
  assert.equal(loc.hash, "");
  assert.deepEqual(held(), { kind: "change", token });
  const empty = liveLocation("https://hoard.example.com/confirm#change=");
  captureLinkFragment(empty.loc, empty.replace);
  assert.deepEqual(empty.replaced, ["https://hoard.example.com/confirm"], "an empty one leaves the address bar too");
  forgetLinkSecret();
});

test("an empty token still leaves the address bar, and holds nothing", () => {
  const { loc, replace, replaced } = liveLocation("https://hoard.example.com/reset#token=");
  captureLinkFragment(loc, replace);
  assert.deepEqual(replaced, ["https://hoard.example.com/reset"]);
  assert.equal(linkSecret(), null);
});

test("a path that starts with // stays on this origin, so the app still starts, for an invite and an email link alike", () => {
  for (const fragment of ["#invite=abc", "#token=abc", "#change=abc"]) {
    for (const path of ["//evil.example/x", "/\\evil.example/x", "//evil.example"]) {
      const { loc, replace, replaced } = liveLocation(`https://hoard.example.com${path}?y=2${fragment}`);
      captureLinkFragment(loc, replace);
      assert.equal(replaced.length, 1, path);
      assert.equal(new URL(replaced[0]!).origin, "https://hoard.example.com", path);
      assert.equal(loc.hash, "");
      assert.ok(replaced[0]!.endsWith("?y=2"), replaced[0]);
      assert.deepEqual(held(), { kind: fragment.slice(1, fragment.indexOf("=")), token: "abc" });
      forgetLinkSecret();
    }
  }
});

test("a request's link is still open only until another link opens, even one with the same token, or the page drops it", () => {
  const token = "zyx987_-zyx987_-zyx987_-zyx987_-zyx987_-zyx";
  const first = liveLocation(`https://hoard.example.com/confirm#token=${token}`);
  captureLinkFragment(first.loc, first.replace);
  const asked = linkSecret();
  assert.equal(linkStillOpen(asked), true);
  const again = liveLocation(`https://hoard.example.com/confirm#token=${token}`);
  captureLinkFragment(again.loc, again.replace);
  assert.equal(linkStillOpen(asked), false, "the same link opened again is a new one");
  const current = linkSecret();
  assert.equal(current?.token, asked?.token);
  assert.ok(current && asked && current.opened > asked.opened, "and its opening has a number of its own, which keys its check and its form");
  forgetLinkSecret();
  assert.equal(linkStillOpen(current), false);
  assert.equal(linkStillOpen(null), true, "with no link, a request made without one still holds");
});
