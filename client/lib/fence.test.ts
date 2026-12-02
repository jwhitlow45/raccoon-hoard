import assert from "node:assert/strict";
import { test } from "node:test";
import { fenceNow, stands, withHold } from "./fence.ts";
import { Hold } from "./hold.ts";
import { signedOut } from "./session.ts";

/*
 * The fence every late continuation asks before it acts
 * (docs/design/m3-pages.md, section 5.6): its sign-in part and its hold
 * part. Outside a browser the tab keeps no epoch, so the epoch part, a new
 * mark included, is the device store's tests' and the browser tests'.
 */

test("a fence stands while its sign-in and its hold do, and falls for good once its acquisition ended, though the lock is taken again (M3D-ASTRA-23, M3D-SEC-13)", () => {
  const first = new Hold();
  const fence = fenceNow(first);
  assert.equal(stands(fence), true);
  first.end();
  assert.equal(stands(fence), false, "the acquisition ended");
  // The same lock taken again is another acquisition: the fence of the first never stands again.
  const again = new Hold();
  assert.equal(stands(fence), false, "a released acquisition stays ended");
  assert.equal(stands(fenceNow(again)), true);
});

test("a fence taken before its flow asked for the lock holds the run it began in and the acquisition it got, each for good", () => {
  const run = new Hold();
  const acquisition = new Hold();
  const fence = withHold(fenceNow(run), acquisition);
  assert.equal(stands(fence), true);
  run.end();
  assert.equal(stands(fence), false, "the run ended");
  const other = new Hold();
  const second = withHold(fenceNow(other), acquisition);
  acquisition.end();
  assert.equal(stands(second), false, "the acquisition ended");
});

test("a fence falls with a new sign-in here", () => {
  const fence = fenceNow(new Hold());
  signedOut();
  assert.equal(stands(fence), false, "a new sign-in");
  assert.equal(stands(fenceNow()), true, "a fence taken since stands");
});
