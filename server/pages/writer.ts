import type { Role } from "#shared/campaigns.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { lockCampaignShared } from "../campaigns/scope.ts";

/*
 * Who may write pages (docs/design/m3-pages.md, sections 2 and 6, D-261202-24):
 * a DM or Player of an open campaign. Every page mutation starts here, as
 * every campaign route starts with `requireMember()`.
 */

/** A role that writes pages, which decides a new page's audience (section 5.1). */
export type WriterRole = Exclude<Role, "viewer">;

/**
 * The actor's role before the campaign's lock: a member who is no Viewer,
 * or `404 not_found` for an account that is no member, as `requireMember()`
 * answers, and `403 read_only` for a Viewer, whose role writes nothing,
 * where `requireMember()` would say `dm_only` (D-261202-24). This read
 * keeps an account that is no member from ever waiting on the lock.
 */
export async function writerRole(tx: Queryable, actor: { account: string; campaign: string }): Promise<WriterRole> {
  const role = await requireMember(tx, actor);
  if (role === "viewer") throw new HttpError(403, "read_only");
  return role;
}

/**
 * The campaign's lock in shared mode, then the write right read again
 * under it (section 6, rule 1): a member who is no longer one answers
 * `404 not_found`, one made a Viewer `403 read_only`, and a member of an
 * archived campaign `409 campaign_archived`. Role changes, removals and
 * archives take the same lock exclusively, so the role this returns holds
 * until the transaction ends.
 */
export async function lockWriter(tx: Queryable, actor: { account: string; campaign: string }): Promise<WriterRole> {
  await lockCampaignShared(tx, actor.campaign);
  const { rows } = await tx.query<{ role: Role; archived: boolean }>(
    `select m.role, c.archived_at is not null as archived
       from campaign_members m join campaigns c on c.id = m.campaign_id
      where m.campaign_id = $1 and m.account_id = $2`,
    [actor.campaign, actor.account],
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found");
  if (row.role === "viewer") throw new HttpError(403, "read_only");
  if (row.archived) throw new HttpError(409, "campaign_archived");
  return row.role;
}

/** `writerRole()`, then `lockWriter()`: how every page mutation but creation starts (section 2, Requests). */
export async function requireWriter(tx: Queryable, actor: { account: string; campaign: string }): Promise<WriterRole> {
  await writerRole(tx, actor);
  return lockWriter(tx, actor);
}
