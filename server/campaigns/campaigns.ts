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

/** A campaign as the admin command's `campaigns` lists it. */
export type CampaignRecord = { id: string; name: string; memberCount: number; createdAt: Date; archivedAt: Date | null };

/**
 * Every campaign on the server, oldest first, for the admin command, which
 * reads as the owner past every policy (section 5.6). As the app's role it
 * would read only the scope's own.
 */
export async function everyCampaign(owner: Queryable): Promise<CampaignRecord[]> {
  const { rows } = await owner.query<{ id: string; name: string; member_count: number; created_at: Date; archived_at: Date | null }>(
    `select c.id, c.name, c.created_at, c.archived_at,
            (select count(*)::int from campaign_members m where m.campaign_id = c.id) as member_count
       from campaigns c order by c.created_at, c.id`,
  );
  return rows.map((r) => ({ id: r.id, name: r.name, memberCount: r.member_count, createdAt: r.created_at, archivedAt: r.archived_at }));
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

/*
 * A DM's changes to the campaign itself (section 5.1): rename, archive,
 * reopen and delete. Each runs in a campaign-scope transaction that holds
 * the campaign's lock (`lockAsMember()`), so what the route reads here is
 * what the last holder committed, and the policies let only a DM of the
 * scope's campaign change it.
 */

/** What a change to the campaign decides on, read under its lock, or null when the scope reads no such campaign. */
export async function campaignState(q: Queryable, campaignId: string): Promise<{ id: string; name: string; archived: boolean } | null> {
  const { rows } = await q.query<{ id: string; name: string; archived: boolean }>("select id, name, archived_at is not null as archived from campaigns where id = $1", [campaignId]);
  return rows[0] ?? null;
}

/** Sets the name, already in its stored form. Whether the campaign is open is the caller's check, made under the lock. */
export async function renameCampaign(q: Queryable, campaignId: string, name: string): Promise<void> {
  await q.query("update campaigns set name = $2 where id = $1", [campaignId, name]);
}

/**
 * Archives the campaign, read only for everyone until a DM reopens it, or
 * reopens it (D-261201-17). Archiving an archived campaign keeps the time
 * it was first archived. Whether anything changed, so only a change is
 * logged.
 */
export async function setArchived(q: Queryable, campaignId: string, archived: boolean): Promise<boolean> {
  const { rowCount } = archived
    ? await q.query("update campaigns set archived_at = now() where id = $1 and archived_at is null", [campaignId])
    : await q.query("update campaigns set archived_at = null where id = $1 and archived_at is not null", [campaignId]);
  return rowCount === 1;
}

/**
 * Deletes the campaign, and the foreign keys' cascades delete its members,
 * its invites and the sign-up links that carry them, past row-level
 * security as referential actions always run (section 2, D-261201-18).
 * `campaign_keeps_a_dm` lets the members go, since the campaign's row is
 * gone when the cascade reaches them.
 */
export async function deleteCampaign(q: Queryable, campaignId: string): Promise<void> {
  const { rowCount } = await q.query("delete from campaigns where id = $1", [campaignId]);
  // The caller read the campaign under its lock, as a DM, whom the delete policy lets through.
  if (rowCount !== 1) throw new Error("a campaign read under its lock was not deleted");
}
