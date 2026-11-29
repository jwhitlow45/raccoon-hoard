import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { holds } from "#core/testing/property.ts";
import { safeNext } from "./safeNext.ts";

/*
 * The return path after sign-in (docs/design/m1-accounts.md, section 11,
 * Same-origin return): whatever text arrives, the path safeNext() gives
 * resolves to the app's own origin, as a browser's URL parser reads it.
 * Node's URL follows the same WHATWG standard browsers do.
 */

const ORIGIN = "https://hoard.example.com";

/** The pieces an attacker builds a redirect from, so generated text hits them often. */
const TRICKS = ["/", "//", "\\", "/\\", "\t", "\n", "\r", " ", "\u0000", "\u001f", "\u007f", "\u00a0", "\u3000", "\u3002", "%2f", "%5c", "@", ":", "?", "#", "..", ".", "evil.example", "javascript:", "https:", "data:", "http://", "//evil.example", "/\t/evil.example", "\\\\evil.example"];
const tricky = fc.array(fc.oneof(fc.constantFrom(...TRICKS), fc.string({ maxLength: 4 }), fc.string({ unit: "binary", maxLength: 4 })), { maxLength: 8 }).map((parts) => parts.join(""));

test("any text gives a path that resolves to the app's own origin", () => {
  holds(
    fc.property(fc.oneof(tricky, fc.string(), fc.string({ unit: "binary" }), fc.webUrl(), fc.webPath()), (text) => {
      const next = safeNext(text);
      const url = new URL(next, ORIGIN);
      assert.equal(url.origin, ORIGIN, `${JSON.stringify(text)} gave ${JSON.stringify(next)}`);
      assert.ok(next.startsWith("/") && !next.startsWith("//"));
    }),
    5_000,
  );
});

test("a plain path on this origin comes back as it was", () => {
  holds(
    fc.property(fc.webPath(), fc.webQueryParameters(), (path, query) => {
      const text = `/${path.replace(/^\/+/, "")}${query ? `?${query}` : ""}`;
      fc.pre(!text.startsWith("//") && !/[\\\u0000-\u001f\u007f]/.test(text));
      assert.equal(safeNext(text), text);
    }),
    1_000,
  );
});
