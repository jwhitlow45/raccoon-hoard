import type { Role } from "#shared/campaigns.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { requireMember } from "../campaigns/membership.ts";
import { lockCampaign, lockCampaignShared } from "../campaigns/scope.ts";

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
 * How a page write holds the campaign's lock: shared, beside the other
 * page writes, or exclusive, alone, as **Delete now** holds it
 * (docs/design/m4b-images.md, section 5.7, OPUS-5).
 */
export type CampaignLockMode = "shared" | "exclusive";

/**
 * The campaign's lock, in shared mode unless `mode` says otherwise, then
 * the actor's role and whether the campaign is archived, read again under
 * it (section 6, rule 1): a member who is no longer one answers `404
 * not_found` and one made a Viewer `403 read_only`. Role changes, removals
 * and archives take the same lock exclusively, so what this returns holds
 * until the transaction ends. The body save reads the archive itself,
 * since a retry already applied answers before it (section 5.5).
 */
export async function lockWriterRole(tx: Queryable, actor: { account: string; campaign: string }, mode: CampaignLockMode = "shared"): Promise<{ role: WriterRole; archived: boolean }> {
  if (mode === "exclusive") await lockCampaign(tx, actor.campaign);
  else await lockCampaignShared(tx, actor.campaign);
  return readWriterRole(tx, actor);
}

/**
 * The actor's role and whether the campaign is archived, as
 * `lockWriterRole()` reads them under the lock, read here with none: a
 * member who is no longer one answers `404 not_found` and a Viewer `403
 * read_only`. **Delete now** asks this before it takes the lock
 * exclusively (D-261211-11).
 */
export async function readWriterRole(tx: Queryable, actor: { account: string; campaign: string }): Promise<{ role: WriterRole; archived: boolean }> {
  const { rows } = await tx.query<{ role: Role; archived: boolean }>(
    `select m.role, c.archived_at is not null as archived
       from campaign_members m join campaigns c on c.id = m.campaign_id
      where m.campaign_id = $1 and m.account_id = $2`,
    [actor.campaign, actor.account],
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found");
  if (row.role === "viewer") throw new HttpError(403, "read_only");
  return { role: row.role, archived: row.archived };
}

/** `lockWriterRole()`, with a member of an archived campaign answering `409 campaign_archived`. */
export async function lockWriter(tx: Queryable, actor: { account: string; campaign: string }, mode: CampaignLockMode = "shared"): Promise<WriterRole> {
  const { role, archived } = await lockWriterRole(tx, actor, mode);
  if (archived) throw new HttpError(409, "campaign_archived");
  return role;
}

/**
 * `writerRole()`, then `lockWriter()`: how every page mutation but creation
 * starts (section 2, Requests). With `exclusive`, the lock is taken
 * exclusively in place of the shared one, never after it, since two
 * writes that each held it shared and then asked for it exclusively would
 * wait on each other, and the write right is read again under it, as
 * `lockAsMember()` reads the role (docs/design/m4b-images.md, OPUS-5).
 */
export async function requireWriter(tx: Queryable, actor: { account: string; campaign: string }, mode: CampaignLockMode = "shared"): Promise<WriterRole> {
  await writerRole(tx, actor);
  return lockWriter(tx, actor, mode);
}

/**
 * Why a write's lock missed a page (docs/design/m4-audiences.md, section 2,
 * Requests, OPUS-4): Postgres checks a row-locking read against the update
 * policy, so a page outside W misses there. Read again under R alone, a
 * page the actor reads answers `403 read_only`, and one they cannot read,
 * missing or another campaign's `404 not_found`, so a Player at a shared
 * page's write learns nothing they could not read. Nothing of the page's
 * revision or trash state is read first, and the answer says none of it.
 */
export async function refusedWrite(tx: Queryable, campaignId: string, pageId: string): Promise<HttpError> {
  const { rowCount } = await tx.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  return rowCount === 1 ? new HttpError(403, "read_only") : new HttpError(404, "not_found");
}
