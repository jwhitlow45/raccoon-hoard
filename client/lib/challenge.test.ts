import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { WORDS } from "./accountWords.ts";
import { ApiError } from "./api.ts";
import { checkRefusal, checkSend } from "./challenge.ts";

/** A form's side of the Turnstile check (docs/design/m1-accounts.md, sections 4.3 and 6, Appendix F). */

test("the check's refusals: asked sends again once solved, refused asks again, and unavailable says so", () => {
  assert.deepEqual(checkRefusal(new ApiError(403, "turnstile_required", null)), { needed: true, error: null, resend: true });
  assert.deepEqual(checkRefusal(new ApiError(403, "turnstile_failed", null)), { needed: true, error: null, resend: false });
  assert.deepEqual(checkRefusal(new ApiError(503, "turnstile_unavailable", null)), { needed: true, error: WORDS.checkUnavailable, resend: false });
  assert.equal(WORDS.checkUnavailable, "The check that keeps out bots isn't answering. Try again in a minute.");
});

test("any other refusal is the form's own", () => {
  for (const err of [new ApiError(401, "wrong_sign_in", null), new ApiError(403, "signup_closed", null), new ApiError(429, "rate_limited", 60), new ApiError(503, undefined, null), new ApiError(0, "network", null), new Error("x"), null]) {
    assert.equal(checkRefusal(err), null, String(err));
  }
});

test("a form that shows no check sends at once, and one that does sends only with a token", () => {
  const turnstile = fc.record({ required: fc.boolean(), token: fc.option(fc.string({ minLength: 1 }), { nil: null }), failed: fc.boolean() });
  fc.assert(
    fc.property(fc.boolean(), turnstile, (shown, t) => {
      const action = checkSend(shown, t);
      if (!shown) return assert.deepEqual(action, { kind: "send" });
      // A token always goes out, and nothing else does: no send without one.
      if (t.token) return assert.deepEqual(action, { kind: "send", turnstileToken: t.token });
      // A wait that could never end becomes the unavailable words.
      assert.deepEqual(action, !t.required || t.failed ? { kind: "unavailable" } : { kind: "wait" });
    }),
    { seed: 20261129, numRuns: 500 },
  );
});
