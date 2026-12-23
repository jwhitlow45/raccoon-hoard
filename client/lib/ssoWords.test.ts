import assert from "node:assert/strict";
import { test } from "node:test";
import { SENSITIVE_CHANGES } from "#shared/accounts.ts";
import { ApiError } from "./api.ts";
import { canForgot, hasPasswordInstead, noWayWords, proofFor, signsUpByAddress, takenWords, tripError, type Proof } from "./ssoWords.ts";

/** Which proof a sensitive change asks for, and words that never send a person to a way in that is not there (docs/design/sso.md, sections 3.3 and 9). */

const SSO = { name: "Example ID", newAccounts: false };
const LINK = { label: "bree", linkedAt: "2026-12-23T00:00:00Z" };
const refused = (code: string, detail: Record<string, unknown> = {}) => new ApiError(403, code as ApiError["code"], null, detail);

test("the proof a change asks for follows the server's rule", () => {
  type Case = [hasPassword: boolean, passwordLogin: boolean, linked: boolean, expected: Proof];
  const cases: Case[] = [
    [true, true, true, "password"],
    [true, true, false, "password"],
    [false, true, true, "provider"],
    [false, true, false, "none"],
    [true, false, true, "either"],
    [true, false, false, "password"],
    [false, false, true, "provider"],
    [false, false, false, "none"],
  ];
  for (const [hasPassword, passwordLogin, linked, expected] of cases) {
    const said = JSON.stringify({ hasPassword, passwordLogin, linked });
    const link = linked ? LINK : null;
    assert.equal(proofFor("email", { hasPassword }, { sso: SSO, passwordLogin }, { link, confirmed: null }), expected, said);
    // A fresh sign-in counts for its own change alone, and never where the password is what counts.
    for (const change of SENSITIVE_CHANGES) {
      const counts = change === "email" && !(hasPassword && passwordLogin);
      assert.equal(proofFor(change, { hasPassword }, { sso: SSO, passwordLogin }, { link, confirmed: "email" }), counts ? "confirmed" : expected, `${said}, ${change}`);
    }
  }
  assert.equal(proofFor("email", { hasPassword: false }, { sso: SSO, passwordLogin: true }, null), "unknown", "before the server answered");
  assert.equal(proofFor("email", { hasPassword: true }, { sso: SSO, passwordLogin: false }, null), "password", "the password works meanwhile");
  assert.equal(proofFor("email", { hasPassword: true }, { sso: null, passwordLogin: true }, null), "password", "a server with no provider");
});

test("a failure names the password, Forgot password or the owner only where that works", () => {
  const sign = { kind: "sign_in" } as const;
  const confirm = (change: "email" | "delete") => ({ kind: "confirm", change }) as const;
  const none = { password: false, forgot: false };
  const say = (code: string, what: Parameters<typeof tripError>[1], ways = none) => tripError(refused(code), what, "Example ID", ways);
  assert.equal(say("sso_failed", sign, { password: true, forgot: true }), "Signing in with Example ID didn't work. Try again, or use your password.");
  assert.equal(say("sso_failed", sign), "Signing in with Example ID didn't work. Try again.");
  // A link already took the password, so it is no way around the provider.
  assert.equal(say("sso_unavailable", { kind: "link" }, { password: true, forgot: true }), "Example ID isn't answering. Try again soon.");
  const stale = "Example ID didn't show a new sign-in. Try once more. If that fails too, ";
  assert.equal(say("sso_not_fresh", confirm("email"), { password: true, forgot: true }), `${stale}use your current password.`);
  assert.equal(say("sso_not_fresh", confirm("email"), { password: false, forgot: true }), `${stale}set a password with Forgot password and use that.`);
  assert.equal(say("sso_not_fresh", confirm("email")), `${stale}ask whoever runs this server for a reset link.`);
  assert.equal(say("sso_not_fresh", confirm("delete")), `${stale}ask whoever runs this server to delete your account.`);
  assert.deepEqual([say("sso_cancelled", sign), say("sso_cancelled", { kind: "link" }), say("sso_cancelled", confirm("email"))], ["Signing in with Example ID was cancelled.", "Linking was cancelled.", "Nothing was confirmed."]);
  assert.equal(takenWords("bree@example.com", "Example ID", false), "An account here already uses bree@example.com. Ask whoever runs this server for a reset link.");
  assert.deepEqual([noWayWords(true), noWayWords(false)], ["This account has no password. Set one with Forgot password first.", "This account has no password. Ask whoever runs this server for a reset link."]);
  assert.deepEqual([canForgot({ email: true, passwordLogin: true }), canForgot({ email: true, passwordLogin: false }), canForgot({ email: false, passwordLogin: true })], [true, false, false]);
});

test("a password stands in for the provider on Sign in alone, and signs up only where anybody may and mail works", () => {
  const instead = (passwordLogin: boolean) => ["/signin", "/signin?next=%2Fsignup", "/signup"].map((from) => hasPasswordInstead({ passwordLogin }, from));
  assert.deepEqual([instead(true), instead(false)], [[true, true, false], [false, false, false]]);
  const open = { email: true, passwordLogin: true, signup: "open" } as const;
  const shut = [{ ...open, email: false }, { ...open, passwordLogin: false }, { ...open, signup: "invite" }, { ...open, signup: "closed" }] as const;
  assert.deepEqual([open, ...shut].map(signsUpByAddress), [true, false, false, false, false]);
});

test("a person linked elsewhere is named by the server's label, and an answer without one still reads", () => {
  const say = (detail: Record<string, unknown>) => tripError(refused("sso_taken", detail), { kind: "link" }, "Example ID", { password: true, forgot: true });
  assert.equal(say({ label: "corin" }), "corin is already linked to another account here. Sign in with Example ID to use that one.");
  assert.equal(say({}), "That person is already linked to another account here. Sign in with Example ID to use that one.");
});
