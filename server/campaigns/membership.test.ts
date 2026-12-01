import assert from "node:assert/strict";
import { test } from "node:test";
import { afterKeepsADm } from "./membership.ts";

/** What a deletion the trigger refused answers (docs/design/m2-campaigns.md, section 5.8, rule 5). */

test("names the campaigns the account is still the only DM of, and asks to try again when none is left", () => {
  const sole = [{ id: "0f8e6b8a-3c1d-4e5f-9a7b-1c2d3e4f5a6b", name: "Lanterns of Vel" }];
  assert.deepEqual(afterKeepsADm(sole), { onlyDm: sole });
  assert.deepEqual(afterKeepsADm([]), { tryAgain: true });
});
