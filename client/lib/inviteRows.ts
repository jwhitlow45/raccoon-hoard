import type { CampaignInvite } from "#shared/campaigns.ts";

/** An invite in Members' list, and how it ended while the page was open: by **Revoke** here, or some other way. */
export type InviteRow = CampaignInvite & { ended: "revoked" | "gone" | null };

/**
 * The rows of "Invites that still work" after a fresh read. An invite that
 * ended keeps its row and its place until the page is opened again, so the
 * next one's buttons never come up under the finger. New ones come first,
 * as the server lists them. A read that was on its way as an invite was
 * revoked can still name it, which brings nothing back.
 */
export function inviteRows(shown: readonly InviteRow[], fresh: readonly CampaignInvite[]): InviteRow[] {
  const still = new Map(fresh.map((invite) => [invite.id, invite]));
  const known = new Set(shown.map((row) => row.id));
  return [
    ...fresh.filter((invite) => !known.has(invite.id)).map((invite): InviteRow => ({ ...invite, ended: null })),
    ...shown.map((row): InviteRow => {
      const now = still.get(row.id);
      if (row.ended === "revoked") return row;
      return now === undefined ? { ...row, ended: "gone" } : { ...now, ended: null };
    }),
  ];
}
