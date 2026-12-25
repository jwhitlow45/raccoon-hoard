import type { CampaignMember, HeldSeat, OnlyDmCampaign, Role } from "#shared/campaigns.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { deleteInvitesMadeBy, endSharedInvites } from "./invites.ts";
import { isUuid, lockCampaign } from "./scope.ts";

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

/**
 * Every campaign the account is a member of, holds a departure in, or is
 * named in by a page, a page count, a change of a page's audience or an
 * image of its budget or that it made, in ascending ID order: those whose
 * rows an account's deletion writes. An account reads its own departures
 * in any scope (docs/design/m3-pages.md, section 5.11). A page it made or
 * moved to the trash outlives its departure, in a campaign whose pages the
 * policies no longer show it, and so do a change it made as a DM and an
 * image, so `hoard_named_campaigns()` reads those (M3F-SEC-01, OPUS-34,
 * docs/design/m4b-images.md, section 6, rule 6).
 */
export async function deletionCampaigns(q: Queryable, accountId: string): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>(
    `select campaign_id as id from campaign_members where account_id = $1
      union select campaign_id from page_owner_departures where account_id = $1
      union select hoard_named_campaigns($1)
      order by 1`,
    [accountId],
  );
  return rows.map((r) => r.id);
}

/**
 * The account's campaigns, each locked in ascending ID order, the order
 * every flow takes campaign locks in (section 5.8, D-261201-97), so no
 * membership of any of them can change until the transaction ends: a
 * promotion, a step-down and the trigger that keeps a DM all wait. Every
 * role counts, since a promotion of a Player could otherwise make the
 * account the only DM it was not when it was read. The campaigns where it
 * holds a departure, or whose pages, history or images name it, are
 * locked too, in the same order, so the cascade that deletes its only-me
 * pages and its own images there, or clears it as a page's maker or
 * trasher, a change's DM or an image's maker, and the purge never cross
 * (docs/design/m3-pages.md, section 5.11, OPUS-22, M3F-SEC-01, OPUS-34).
 * Returns their IDs.
 */
export async function lockMemberCampaigns(tx: Queryable, accountId: string): Promise<string[]> {
  const ids = await deletionCampaigns(tx, accountId);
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
 * transaction (section 5.6): lock every campaign whose rows the deletion
 * writes (`lockMemberCampaigns()`), then `lockAccount()`, the route's own lock of the account's row
 * (`lockForChange()` or `lockAtAddress()`) with its rechecks, then read the
 * member set again, and answers the campaigns it locked, whose image
 * files the deletion may queue for the trash
 * (docs/design/m4b-images.md, section 5.10). A campaign joined between
 * the two reads was not locked, so `MemberSetGrew` rolls the transaction
 * back. Under those locks
 * the only-DM rule is read again (`OnlyDm`). The set cannot grow after the
 * row lock: a join's insert waits on its foreign key's `FOR KEY SHARE` of
 * the account's row and fails once the account is gone. A departure, and
 * a page or an image that names the account, can only follow a
 * membership, so the set read again holds their campaigns too, and a join
 * then a leave between the two reads rolls back the same way.
 */
export async function lockForDeletion(tx: Queryable, accountId: string, lockAccount: () => Promise<void>): Promise<string[]> {
  const locked = await lockMemberCampaigns(tx, accountId);
  await lockAccount();
  if ((await deletionCampaigns(tx, accountId)).some((id) => !locked.includes(id))) throw new MemberSetGrew();
  const sole = await onlyDmCampaigns(tx, accountId);
  if (sole.length > 0) throw new OnlyDm(sole);
  return locked;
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

/*
 * Role changes, removal and leaving (section 5.5, D-261201-19, 96 and
 * 101). Each runs in one campaign-scope transaction that takes the
 * campaign's lock, then reads the actor's role again, since a change it
 * waited for may have narrowed it, and reads what it decides on under the
 * lock. Each works in an archived campaign too (D-261201-17). The route
 * logs the change and calls `membershipChanged()` once it commits.
 */

const DM_ONLY: readonly Role[] = ["dm"];

// The column is quoted so server/source.test.ts, which refuses the
// statement that switches a connection's role anywhere in server/, reads
// it as the column it is.
const SET_MEMBER_ROLE = `update campaign_members set "role" = $3 where campaign_id = $1 and account_id = $2`;

/** A member's account ID from a path, or `404 not_found` for one that is no UUID, before any statement casts it. */
function memberIdOf(param: string): string {
  if (!isUuid(param)) throw new HttpError(404, "not_found");
  return param.toLowerCase();
}

/** A member of the campaign as the member list shows them to `asker`, or null when the scope reads no such member. */
async function readMember(q: Queryable, campaignId: string, accountId: string, asker: string): Promise<CampaignMember | null> {
  const { rows } = await q.query<{ display_name: string; role: Role }>(
    "select u.display_name, m.role from campaign_members m join users u on u.id = m.account_id where m.campaign_id = $1 and m.account_id = $2",
    [campaignId, accountId],
  );
  const row = rows[0];
  return row ? { accountId, displayName: row.display_name, role: row.role, you: accountId === asker } : null;
}

/** How many DMs the campaign has besides the account, read under its lock. */
async function otherDms(q: Queryable, campaignId: string, accountId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select count(*)::int as n from campaign_members where campaign_id = $1 and role = 'dm' and account_id <> $2", [campaignId, accountId]);
  return rows[0]?.n ?? 0;
}

/**
 * Runs a write to the campaign's members, answering `409 last_dm` when
 * `campaign_keeps_a_dm` refuses it. The flow's own read under the lock
 * refuses first, so the trigger is the backstop for a race that read
 * missed (section 5.8, rule 5).
 */
async function keepingADm(write: () => Promise<unknown>): Promise<void> {
  try {
    await write();
  } catch (err) {
    if (keepsADmViolation(err)) throw new HttpError(409, "last_dm");
    throw err;
  }
}

/**
 * A DM changes a member's role, another DM's or their own included, since
 * DMs are equals. A target that is no member answers `404 not_found`, and
 * the same role changes nothing. A DM who becomes a Player or Viewer loses
 * the invites they made first, while the actor is still a DM, whom the
 * invites' delete policy needs when the target is the actor (D-261201-96,
 * Appendix A). The last DM stays one (`409 last_dm`). The member as they
 * now are, and the role they had.
 */
export async function changeRole(tx: Queryable, actor: { account: string; campaign: string }, param: string, role: Role): Promise<{ member: CampaignMember; from: Role }> {
  await requireMember(tx, actor, DM_ONLY);
  const targetId = memberIdOf(param);
  await lockCampaign(tx, actor.campaign);
  await requireMember(tx, actor, DM_ONLY);
  const target = await readMember(tx, actor.campaign, targetId, actor.account);
  if (!target) throw new HttpError(404, "not_found");
  if (target.role === role) return { member: target, from: role };
  if (target.role === "dm") {
    if ((await otherDms(tx, actor.campaign, targetId)) === 0) throw new HttpError(409, "last_dm");
    await deleteInvitesMadeBy(tx, actor.campaign, targetId);
  }
  await keepingADm(() => tx.query(SET_MEMBER_ROLE, [actor.campaign, targetId, role]));
  return { member: { ...target, role }, from: target.role };
}

/**
 * A DM removes another member, whose invites in the campaign go with them.
 * With `endShared`, the confirm step's box, every shared invite that still
 * works ends too, before the removed member's own go, so the count is the
 * one the box named (D-261201-101). A DM removes themselves only by
 * leaving (`400 cannot_remove_self`). The removed account and how many
 * shared invites ended.
 */
export async function removeMember(tx: Queryable, actor: { account: string; campaign: string }, param: string, endShared: boolean): Promise<{ accountId: string; sharedInvitesEnded: number }> {
  await requireMember(tx, actor, DM_ONLY);
  const targetId = memberIdOf(param);
  if (targetId === actor.account) throw new HttpError(400, "cannot_remove_self");
  await lockCampaign(tx, actor.campaign);
  await requireMember(tx, actor, DM_ONLY);
  if (!(await readMember(tx, actor.campaign, targetId, actor.account))) throw new HttpError(404, "not_found");
  const sharedInvitesEnded = endShared ? await endSharedInvites(tx, actor.campaign) : 0;
  await deleteInvitesMadeBy(tx, actor.campaign, targetId);
  await keepingADm(() => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [actor.campaign, targetId]));
  return { accountId: targetId, sharedInvitesEnded };
}

/**
 * Any member leaves. A DM's invites go first, while they are still a DM.
 * The last DM leaves only with `handTo`, another member, who becomes a DM
 * before the leaver's row goes (D-261201-19), and without it, as the only
 * member too, answers `409 last_dm`. A `handTo` that is no other member,
 * or from anyone but the last DM, answers `400 invalid_hand_to`. The row's
 * deletion records the leaver's departure (docs/design/m3-pages.md,
 * section 5.11), and with `deletePrivatePages`, Leave's box, the leaver
 * then frees that departure's seat through `hoard_free_seat()`, as the
 * account itself, who reads the row as their own, so the next purge
 * deletes their only-me pages here (D-261202-30). The member the campaign
 * went to, or null, and the departure freed, or null.
 */
export async function leaveCampaign(
  tx: Queryable,
  actor: { account: string; campaign: string },
  handTo: string | undefined,
  deletePrivatePages = false,
): Promise<{ handedTo: string | null; freed: string | null }> {
  const role = await lockAsMember(tx, actor);
  const lastDm = role === "dm" && (await otherDms(tx, actor.campaign, actor.account)) === 0;
  let handedTo: string | null = null;
  if (handTo !== undefined) {
    if (!lastDm || !isUuid(handTo)) throw new HttpError(400, "invalid_hand_to");
    const heir = handTo.toLowerCase();
    if (heir === actor.account || !(await readMember(tx, actor.campaign, heir, actor.account))) throw new HttpError(400, "invalid_hand_to");
    await tx.query(SET_MEMBER_ROLE, [actor.campaign, heir, "dm"]);
    handedTo = heir;
  } else if (lastDm) {
    throw new HttpError(409, "last_dm");
  }
  if (role === "dm") await deleteInvitesMadeBy(tx, actor.campaign, actor.account);
  await keepingADm(() => tx.query("delete from campaign_members where campaign_id = $1 and account_id = $2", [actor.campaign, actor.account]));
  return { handedTo, freed: deletePrivatePages ? await freeOwnSeat(tx, actor) : null };
}

/**
 * Leave's box: frees the departure the leave just recorded, through the
 * same function as a DM's **Delete now** in Members. The departure freed, or
 * null when there was none to free.
 */
async function freeOwnSeat(tx: Queryable, actor: { account: string; campaign: string }): Promise<string | null> {
  const { rows } = await tx.query<{ id: string; freed: string | null }>(
    "select d.id, hoard_free_seat(d.id) as freed from page_owner_departures d where d.campaign_id = $1 and d.account_id = $2",
    [actor.campaign, actor.account],
  );
  const row = rows[0];
  return row?.freed === actor.account ? row.id : null;
}

/**
 * The held seats, from `hoard_held_seats()`, which answers a DM of the
 * scope's campaign alone, oldest departure first, and reads departures,
 * never a page (M3-ASTRA-14). Empty for anyone else.
 */
export async function heldSeats(q: Queryable): Promise<HeldSeat[]> {
  const { rows } = await q.query<{ id: string; display_name: string; until: Date }>("select s.id, s.display_name, s.until from hoard_held_seats() s");
  return rows.map((r) => ({ id: r.id, displayName: r.display_name, until: r.until.toISOString() }));
}

/**
 * Members' **Delete now** (D-261202-30): `hoard_free_seat()` marks the
 * departure freed, under the campaign's lock and only for a DM of the
 * scope's campaign or the account itself, and touches no page, so it takes
 * the same time whatever the account owned (OPUS-31). The account freed,
 * or null when nothing was, which the route answers the same.
 */
export async function freeSeat(tx: Queryable, departureId: string): Promise<string | null> {
  const { rows } = await tx.query<{ freed: string | null }>("select hoard_free_seat($1::uuid) as freed", [departureId]);
  return rows[0]?.freed ?? null;
}

/** Every member's account ID, read under the campaign's lock before a deletion, for `membershipChanged()`. */
export async function memberIds(q: Queryable, campaignId: string): Promise<string[]> {
  const { rows } = await q.query<{ account_id: string }>("select account_id from campaign_members where campaign_id = $1 order by account_id", [campaignId]);
  return rows.map((r) => r.account_id);
}

type MembershipListener = (campaignId: string, accountIds: readonly string[]) => void;
const listeners = new Set<MembershipListener>();

/**
 * Called once a change to a campaign's members commits, with the accounts
 * whose access it changed: a role change's member, a removed member, a
 * leaver and the member a leave handed the campaign to, and every member
 * of a deleted campaign. A removed or narrowed member's next request reads
 * the membership again (D-261201-20). The live socket does not listen
 * here: each such change runs under its campaign's hold, whose recheck
 * reads every seat of the campaign before the route answers
 * (docs/design/m5-coediting.md, section 5.9). The admin command's
 * `delete-campaign` calls it in a process of its own, so an owner's
 * deletion reaches open sockets through the 60-second recheck.
 */
export function membershipChanged(campaignId: string, accountIds: readonly string[]): void {
  for (const listener of listeners) listener(campaignId, accountIds);
}

/** Hears each `membershipChanged()` call until the function it returns is called. */
export function onMembershipChanged(listener: MembershipListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
