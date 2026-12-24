import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CampaignMember } from "#shared/campaigns.ts";
import { memberRows, type MemberRow } from "./memberRows.ts";

const member = (accountId: string, role: CampaignMember["role"] = "player"): CampaignMember => ({ accountId, displayName: accountId, role, you: accountId === "wren" });
const said = (rows: readonly MemberRow[]) => rows.map((r) => `${r.accountId} ${r.removed ? "removed" : r.role}`);

describe("the rows of Members after a fresh read", () => {
  const first = memberRows([], [member("wren", "dm"), member("juniper"), member("odo")]);

  test("the first read shows its own order, and a new DM keeps their place though the server lists DMs first", () => {
    assert.deepEqual(said(first), ["wren dm", "juniper player", "odo player"]);
    assert.deepEqual(said(memberRows(first, [member("odo", "dm"), member("wren", "dm"), member("juniper")])), ["wren dm", "juniper player", "odo dm"]);
  });

  test("whoever was removed here keeps the row, and whoever left by themselves goes", () => {
    const removed = first.map((row) => (row.accountId === "juniper" ? { ...row, removed: true } : row));
    assert.deepEqual(said(memberRows(removed, [member("wren", "dm")])), ["wren dm", "juniper removed"]);
  });

  test("somebody who comes back has their old place, and somebody new comes last", () => {
    const removed = first.map((row) => (row.accountId === "juniper" ? { ...row, removed: true } : row));
    assert.deepEqual(said(memberRows(removed, [member("bree", "dm"), member("wren", "dm"), member("juniper", "viewer"), member("odo")])), ["wren dm", "juniper viewer", "odo player", "bree dm"]);
  });
});
