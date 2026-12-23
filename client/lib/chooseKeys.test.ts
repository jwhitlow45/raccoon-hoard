import assert from "node:assert/strict";
import { test } from "node:test";
import { pickedByKey } from "./chooseKeys.ts";

test("an arrow moves the pick by one and goes around at either end", () => {
  assert.equal(pickedByKey("ArrowRight", 0, 3), 1);
  assert.equal(pickedByKey("ArrowDown", 2, 3), 0);
  assert.equal(pickedByKey("ArrowLeft", 0, 3), 2);
  assert.equal(pickedByKey("ArrowUp", 1, 3), 0);
});

test("any other key is not the group's", () => {
  for (const key of ["Enter", " ", "Tab", "a", "Home"]) assert.equal(pickedByKey(key, 0, 3), null, key);
  assert.equal(pickedByKey("ArrowRight", 0, 0), null);
});
