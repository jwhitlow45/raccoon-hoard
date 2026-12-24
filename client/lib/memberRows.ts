import type { CampaignMember } from "#shared/campaigns.ts";

/** A member in Members' list, `removed` once a DM removed them here. */
export type MemberRow = CampaignMember & { removed: boolean };

/**
 * The rows of Members after a fresh read. Whoever is still in keeps their
 * place, also with another role, and whoever was removed here keeps a row
 * that says so, until the page is opened again, so nobody else's row comes
 * up under the finger. Who joined since comes last. Who left by themselves,
 * or was removed on another screen, goes.
 */
export function memberRows(shown: readonly MemberRow[], fresh: readonly CampaignMember[]): MemberRow[] {
  const still = new Map(fresh.map((m) => [m.accountId, m]));
  const rows = shown.flatMap((row): MemberRow[] => {
    const now = still.get(row.accountId);
    if (now !== undefined) return [{ ...now, removed: false }];
    return row.removed ? [row] : [];
  });
  const known = new Set(shown.map((row) => row.accountId));
  return [...rows, ...fresh.filter((m) => !known.has(m.accountId)).map((m) => ({ ...m, removed: false }))];
}
