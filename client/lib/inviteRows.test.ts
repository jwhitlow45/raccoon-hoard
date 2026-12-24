import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { CampaignInvite } from "#shared/campaigns.ts";
import { inviteRows, type InviteRow } from "./inviteRows.ts";

const invite = (id: string, uses = 0): CampaignInvite => ({ id, role: "player", uses, maxUses: 6, expiresAt: "2026-12-30T00:00:00Z", codeExpiresAt: null, byEmail: false, madeBy: "Wren" });
const said = (rows: readonly InviteRow[]) => rows.map((r) => `${r.id} ${r.ended ?? r.uses}`);

describe("the rows of the invites after a fresh read", () => {
  const first = inviteRows([], [invite("b"), invite("a")]);

  test("a new one comes first, and the others keep their places with what is new of them", () => {
    assert.deepEqual(said(first), ["b 0", "a 0"]);
    assert.deepEqual(said(inviteRows(first, [invite("c"), invite("b"), invite("a", 2)])), ["c 0", "b 0", "a 2"]);
  });

  test("one that ended keeps its row, and says so", () => {
    assert.deepEqual(said(inviteRows(first, [invite("a")])), ["b gone", "a 0"]);
  });

  test("one revoked here stays revoked, also where an older read still names it", () => {
    const revoked = first.map((row): InviteRow => (row.id === "b" ? { ...row, ended: "revoked" } : row));
    assert.deepEqual(said(inviteRows(revoked, [invite("b"), invite("a")])), ["b revoked", "a 0"]);
    assert.deepEqual(said(inviteRows(revoked, [invite("a")])), ["b revoked", "a 0"]);
  });
});
