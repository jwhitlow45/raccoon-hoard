import type { CampaignMember, OnlyDmCampaign, Role } from "#shared/campaigns.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { lockCampaign } from "./scope.ts";

/*
 * Who is in a campaign and as what (docs/design/m2-campaigns.md, sections
 * 2, 5.6 and 5.8): the check every campaign route starts with, and the
 * steps both account deletions take so that no campaign is left without a
 * DM. As the owner, which the admin command is, they read past the
 * policies, and as the app's role they read what its scope allows.
 */

/**
 * The actor's role in the campaign of a campaign-scope transaction, which
 * must be the scope's own (section 2, Requests, D-261201-24). A campaign
 * that does not exist and one the account is not a member of answer one
 * `404 not_found`, so the answer says nothing about which IDs exist, and a
 * member without one of `roles` answers `403 dm_only`. The route reads the
 * membership here once, and every later statement's policies read it
 * again, so nothing caches it. Copied in shape from raccoon-vtt's
 * `requireGrant()` in server/auth/http.ts at commit d2768be0258d, keyed by
 * account rather than by device.
 */
export async function requireMember(tx: Queryable, actor: { account: string; campaign: string }, roles?: readonly Role[]): Promise<Role> {
  const { rows } = await tx.query<{ role: Role }>("select role from campaign_members where campaign_id = $1 and account_id = $2", [actor.campaign, actor.account]);
  const role = rows[0]?.role;
  if (role === undefined) throw new HttpError(404, "not_found");
  if (roles !== undefined && !roles.includes(role)) throw new HttpError(403, "dm_only");
  return role;
}

/**
 * `requireMember()`, then the campaign's lock, then the actor's role read
 * again, as every flow that changes a campaign's state or membership
 * starts (sections 5.1, 5.5 and 5.8, rules 1 and 2). The first read keeps
 * an account that is no member from ever waiting on the lock. The second
 * sees what every earlier holder of the lock committed, so a DM made a
 * Player, or removed, while the request waited is refused as such.
 */
export async function lockAsMember(tx: Queryable, actor: { account: string; campaign: string }, roles?: readonly Role[]): Promise<Role> {
  await requireMember(tx, actor, roles);
  await lockCampaign(tx, actor.campaign);
  return requireMember(tx, actor, roles);
}

/**
 * The campaign's members, DMs first, then by display name, with `you` on
 * the account asking. In campaign scope as a member, whom the policies let
 * read every member of the campaign.
 */
export async function listMembers(q: Queryable, campaignId: string, accountId: string): Promise<CampaignMember[]> {
  const { rows } = await q.query<{ account_id: string; display_name: string; role: Role }>(
    `select m.account_id, u.display_name, m.role from campaign_members m join users u on u.id = m.account_id
      where m.campaign_id = $1 order by m.role <> 'dm', u.display_name, m.account_id`,
    [campaignId],
  );
  return rows.map((r) => ({ accountId: r.account_id, displayName: r.display_name, role: r.role, you: r.account_id === accountId }));
}

/** Every campaign the account is a member of, in any role, in ascending ID order. In account scope as the app's role. */
export async function memberCampaigns(q: Queryable, accountId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>("select campaign_id as id from campaign_members where account_id = $1 order by campaign_id", [accountId]);
  return rows.map((r) => r.id);
}

/**
 * The account's campaigns, each locked in ascending ID order, the order
 * every flow takes campaign locks in (section 5.8, D-261201-97), so no
 * membership of any of them can change until the transaction ends: a
 * promotion, a step-down and the trigger that keeps a DM all wait. Every
 * role counts, since a promotion of a Player could otherwise make the
 * account the only DM it was not when it was read. Returns their IDs.
 */
export async function lockMemberCampaigns(tx: Queryable, accountId: string): Promise<string[]> {
  const ids = await memberCampaigns(tx, accountId);
  for (const id of ids) await lockCampaign(tx, id);
  return ids;
}

/**
 * The campaigns where the account is the only DM, by name, which **Delete
 * account** refuses for (section 5.6, D-261201-18). A campaign the account
 * alone belongs to counts, since a campaign keeps a DM. In account scope as
 * the app's role, where the account reads every member of its campaigns.
 */
export async function onlyDmCampaigns(q: Queryable, accountId: string): Promise<OnlyDmCampaign[]> {
  const { rows } = await q.query<OnlyDmCampaign>(
    `select c.id, c.name from campaigns c
       join campaign_members m on m.campaign_id = c.id and m.account_id = $1 and m.role = 'dm'
      where not exists (select 1 from campaign_members o where o.campaign_id = c.id and o.role = 'dm' and o.account_id <> $1)
      order by c.name, c.id`,
    [accountId],
  );
  return rows;
}

/** The account is the only DM of these campaigns, so it may not be deleted yet. */
export class OnlyDm extends Error {
  readonly campaigns: OnlyDmCampaign[];
  constructor(campaigns: OnlyDmCampaign[]) {
    super("the account is the only DM of a campaign");
    this.name = "OnlyDm";
    this.campaigns = campaigns;
  }
}

/** The account joined a campaign between the deletion's two reads, so the transaction rolls back and the deletion tries again. */
export class MemberSetGrew extends Error {
  constructor() {
    super("the account's campaigns changed during its deletion");
    this.name = "MemberSetGrew";
  }
}

/**
 * What both deletion routes do before `deleteAccount()`, inside its
 * transaction (section 5.6): lock every campaign the account is a member
 * of, then `lockAccount()`, the route's own lock of the account's row
 * (`lockForChange()` or `lockAtAddress()`) with its rechecks, then read the
 * member set again. A campaign joined between the two reads was not
 * locked, so `MemberSetGrew` rolls the transaction back. Under those locks
 * the only-DM rule is read again (`OnlyDm`). The set cannot grow after the
 * row lock: a join's insert waits on its foreign key's `FOR KEY SHARE` of
 * the account's row and fails once the account is gone.
 */
export async function lockForDeletion(tx: Queryable, accountId: string, lockAccount: () => Promise<void>): Promise<void> {
  const locked = new Set(await lockMemberCampaigns(tx, accountId));
  await lockAccount();
  if ((await memberCampaigns(tx, accountId)).some((id) => !locked.has(id))) throw new MemberSetGrew();
  const sole = await onlyDmCampaigns(tx, accountId);
  if (sole.length > 0) throw new OnlyDm(sole);
}

/**
 * Runs a deletion's transaction, and once more when its member set grew
 * (`MemberSetGrew`), which a second growth then throws to the caller,
 * who answers `429 busy`.
 */
export async function retryIfMemberSetGrew<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof MemberSetGrew)) throw err;
    return attempt();
  }
}

/**
 * What a deletion that `campaign_keeps_a_dm` refused answers, from the
 * campaigns the account is the only DM of, read again after the rollback:
 * the only-DM refusal naming them, or, when the race that tripped the
 * trigger has ended and none is left, a try again, since a refusal that
 * names no campaign gives nothing to hand on (section 5.8, rule 5).
 */
export function afterKeepsADm(sole: OnlyDmCampaign[]): { onlyDm: OnlyDmCampaign[] } | { tryAgain: true } {
  return sole.length > 0 ? { onlyDm: sole } : { tryAgain: true };
}

/**
 * Whether a database error is `campaign_keeps_a_dm` refusing a change that
 * would leave a campaign with no DM (section 2, D-261201-5). In a deletion
 * it is the backstop for any race the locks missed, and answers as
 * `only_dm` does (section 5.8, rule 5).
 */
export function keepsADmViolation(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, constraint } = err as { code?: unknown; constraint?: unknown };
  return code === "23514" && constraint === "campaign_keeps_a_dm";
}
