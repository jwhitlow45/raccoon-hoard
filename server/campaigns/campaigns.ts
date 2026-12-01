import { randomUUID } from "node:crypto";
import type { Campaign, CampaignListing, Role } from "#shared/campaigns.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { setScope } from "./scope.ts";

/** Campaigns (docs/design/m2-campaigns.md, sections 1, 4 and 5.1). */

/** The account's daily budget of new campaigns, taken under its key's lock, which also serializes the account's creations (section 7). */
export function newCampaignsKey(accountId: string): string {
  return `campaigns:new:${accountId}`;
}

/** The account's campaigns, by name with archived ones last. In account scope. */
export async function listCampaigns(q: Queryable, accountId: string): Promise<CampaignListing[]> {
  const { rows } = await q.query<CampaignListing>(
    `select c.id, c.name, m.role, c.archived_at is not null as archived
       from campaigns c join campaign_members m on m.campaign_id = c.id and m.account_id = $1
      order by c.archived_at is not null, c.name, c.id`,
    [accountId],
  );
  return rows;
}

type CampaignRow = { id: string; name: string; created_at: Date; archived: boolean; member_count: number };

/** The columns a campaign is read with, from `campaigns c`. */
const CAMPAIGN_COLUMNS = `c.id, c.name, c.created_at, c.archived_at is not null as archived,
            (select count(*)::int from campaign_members o where o.campaign_id = c.id) as member_count`;

function campaignOf(row: CampaignRow): Campaign {
  return { id: row.id, name: row.name, createdAt: row.created_at.toISOString(), archived: row.archived, memberCount: row.member_count };
}

/** The campaign as its members see it, or null when the scope reads no such campaign. */
export async function readCampaign(q: Queryable, campaignId: string): Promise<Campaign | null> {
  const { rows } = await q.query<CampaignRow>(`select ${CAMPAIGN_COLUMNS} from campaigns c where c.id = $1`, [campaignId]);
  const row = rows[0];
  return row ? campaignOf(row) : null;
}

/**
 * The campaign and the account's role in it, or null when the account is
 * no member or the campaign is gone. One statement reads both, so both
 * come from one snapshot: two reads under read committed would let a
 * deletion that commits between them leave a member with no campaign.
 */
export async function readMembership(q: Queryable, campaignId: string, accountId: string): Promise<{ campaign: Campaign; role: Role } | null> {
  const { rows } = await q.query<CampaignRow & { role: Role }>(
    `select m.role, ${CAMPAIGN_COLUMNS}
       from campaign_members m join campaigns c on c.id = m.campaign_id
      where m.campaign_id = $1 and m.account_id = $2`,
    [campaignId, accountId],
  );
  const row = rows[0];
  return row ? { campaign: campaignOf(row), role: row.role } : null;
}

/** How many campaigns the account is a DM of, which only account scope can count: a campaign scope hides the others (Appendix A). */
export async function dmCampaignCount(q: Queryable, accountId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select count(*)::int as n from campaign_members where account_id = $1 and role = 'dm'", [accountId]);
  return rows[0]?.n ?? 0;
}

/** The SQLSTATE of a foreign key that names a row that is gone. */
const FOREIGN_KEY = "23503";

/**
 * Makes a campaign with the account as its only DM, in a transaction in
 * the account's scope, and moves the transaction to the new campaign's
 * scope (section 5.1). Both inserts go without `RETURNING`, since a
 * returned row must pass the read policy, which sees nothing until the
 * member row exists, and the campaign is then read back. An account
 * deleted since its session was read fails the inserts' foreign key, and
 * answers as its ended session does.
 */
export async function createCampaign(tx: Queryable, accountId: string, name: string): Promise<Campaign> {
  const id = randomUUID();
  await setScope(tx, { account: accountId, campaign: id });
  try {
    await tx.query("insert into campaigns (id, name, created_by) values ($1, $2, $3)", [id, name, accountId]);
    await tx.query("insert into campaign_members (campaign_id, account_id, role) values ($1, $2, 'dm')", [id, accountId]);
  } catch (err) {
    if ((err as { code?: unknown }).code === FOREIGN_KEY) throw new HttpError(401, "no_session");
    throw err;
  }
  const campaign = await readCampaign(tx, id);
  // The member row just made lets the scope read it.
  if (!campaign) throw new Error("a campaign just made was not readable");
  return campaign;
}
