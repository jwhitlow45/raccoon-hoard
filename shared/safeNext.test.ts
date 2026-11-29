import assert from "node:assert/strict";
import { test } from "node:test";
import { safeNext } from "./safeNext.ts";

/** The return path after sign-in (docs/design/m1-accounts.md, section 7). */

test("keeps a path on this origin, with its query and fragment", () => {
  for (const path of ["/", "/people", "/account", "/places?sort=name", "/a/b#c", "/%2F%2Fevil.example", "/@evil.example", "/:x"]) assert.equal(safeNext(path), path);
});

test("refuses another host, a scheme, a backslash, a control character and nothing at all", () => {
  for (const text of [
    null,
    undefined,
    "",
    "people",
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\/evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/people\r",
    " /people",
    "https://evil.example",
    "javascript:alert(1)",
    "data:text/html,x",
    `/${"x".repeat(2_048)}`,
  ]) {
    assert.equal(safeNext(text), "/", JSON.stringify(text));
  }
});
