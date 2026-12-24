import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionInfo } from "#shared/accounts.ts";
import { deviceRows } from "./deviceRows.ts";

const device = (id: string, lastUsedAt = "2026-12-06T21:41:00.000Z") => ({ id, device: `Device ${id}`, current: id === "here", lastUsedAt }) as SessionInfo;

test("a signed out device keeps its row and its place, and a new one comes last", () => {
  const first = deviceRows([], [device("here"), device("a"), device("b")]);
  assert.deepEqual(first.map((d) => [d.id, d.ended]), [["here", false], ["a", false], ["b", false]]);
  const later = "2026-12-07T08:00:00.000Z";
  const next = deviceRows(first, [device("here"), device("c"), device("b", later)]);
  assert.deepEqual(next.map((d) => [d.id, d.ended]), [["here", false], ["a", true], ["b", false], ["c", false]]);
  assert.equal(next[2]!.lastUsedAt, later);
});
