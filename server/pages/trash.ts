import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { WRITES } from "./project.ts";
import { lockWriter, readWriterRole, refusedWrite, requireWriter } from "./writer.ts";

/*
 * The trash (docs/design/m3-pages.md, sections 5.10 and 6, D-261202-16):
 * **Delete page** moves a page there, **Restore** brings it back with every
 * link to and from it, since its rows and the links to it stay meanwhile,
 * and **Delete now** deletes it for good, which sets the target of every
 * link to it to null and leaves the other pages' rows and counted bytes as
 * they were. Each runs in one campaign-scope transaction as the app's role:
 * `requireWriter()`, the campaign's lock in shared mode and the write right
 * read again under it, then the page's row `for no key update`, so these
 * serialize with the page's other writes while a link's foreign key check
 * never waits on them. **Delete now** takes the campaign's lock exclusively
 * instead, before any page, link or image lock: a save holds a link row
 * from `applyLinks()` before it locks its images, while a page's delete
 * locks its images in its before-delete trigger and then waits on that
 * link through `on delete set null`, a cycle no order of image IDs breaks,
 * so no other write of the campaign runs beside it
 * (docs/design/m4b-images.md, section 5.7, M4B-ASTRA-10, OPUS-5). It
 * first reads, with no lock, whether the actor may delete the page, so no
 * writer holds back every write of the campaign with a page that is not
 * theirs to delete (D-261211-11). The purge and every other delete of many
 * pages already lock this way. The write policy decides who may: a DM any
 * DM page,
 * a member their own only-me pages. Nothing here builds an answer: the
 * routes read what they send back through server/pages/project.ts.
 */

type Actor = { account: string; campaign: string };

/**
 * Whether the page is in the trash, under its row's lock. A page the scope
 * cannot write answers before its trash state is read: `403 read_only` for
 * one it reads, `404 not_found` for one missing, unreadable or another
 * campaign's (`refusedWrite()`, docs/design/m4-audiences.md, section 2), so
 * a Player at a shared page's trash, restore or Delete now learns nothing
 * they could not read, and the trash of a page they cannot read stays
 * theirs to never meet (D-261206-32).
 */
async function lockForTrash(tx: Queryable, campaignId: string, pageId: string): Promise<{ trashed: boolean }> {
  const { rows } = await tx.query<{ trashed: boolean }>("select p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2 for no key update", [campaignId, pageId]);
  const row = rows[0];
  if (!row) throw await refusedWrite(tx, campaignId, pageId);
  return row;
}

/**
 * **Delete page** (section 5.10): sets `trashed_at` and `trashed_by`, so the
 * page leaves the counts, the lists, the menu, Linked from and every link
 * map, while its rows, its links and the links to it stay. A page already
 * in the trash changes nothing, as an archive of an archived campaign does.
 * Whether it moved, for the route's log line.
 */
export async function trashPage(tx: Queryable, actor: Actor, pageId: string): Promise<boolean> {
  await requireWriter(tx, actor);
  const page = await lockForTrash(tx, actor.campaign, pageId);
  if (page.trashed) return false;
  const moved = await tx.query("update pages set trashed_at = now(), trashed_by = $3 where campaign_id = $1 and id = $2 and trashed_at is null", [actor.campaign, pageId, actor.account]);
  if (moved.rowCount !== 1) throw new Error("a page held by its write was not moved to the trash");
  return true;
}

/**
 * **Restore** (section 5.10, D-261202-16): clears `trashed_at`, so every
 * link to and from the page works again. A page already out of the trash
 * changes nothing and answers the same, so a second tap on **Undo** does
 * no harm. Whether it moved, for the route's log line.
 */
export async function restorePage(tx: Queryable, actor: Actor, pageId: string): Promise<boolean> {
  await requireWriter(tx, actor);
  const page = await lockForTrash(tx, actor.campaign, pageId);
  if (!page.trashed) return false;
  const back = await tx.query("update pages set trashed_at = null, trashed_by = null where campaign_id = $1 and id = $2 and trashed_at is not null", [actor.campaign, pageId]);
  if (back.rowCount !== 1) throw new Error("a page held by its write was not restored");
  return true;
}

/**
 * Whether the actor may delete the page for good, read with no lock, with
 * the answers and in the order the checks under the lock give them: the
 * role, the archive, then the page under W, and whether it is in the
 * trash (D-261211-11). A writer who passes may still be refused under the
 * lock, by a change that committed meanwhile. Each read sees what had
 * committed when it began, so a page that W misses is classified only
 * after the role and the archive are read again: an archive or a role
 * change that committed between the role's read and the page's is then
 * answered as the checks under the lock would answer it, `409
 * campaign_archived` before `403 read_only` (M4B1-ASTRA-03).
 */
async function checkDeletable(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  const { archived } = await readWriterRole(tx, actor);
  if (archived) throw new HttpError(409, "campaign_archived");
  const { rows } = await tx.query<{ trashed: boolean }>(`select p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2 and ${WRITES}`, [actor.campaign, pageId]);
  const row = rows[0];
  if (!row) {
    if ((await readWriterRole(tx, actor)).archived) throw new HttpError(409, "campaign_archived");
    throw await refusedWrite(tx, actor.campaign, pageId);
  }
  if (!row.trashed) throw new HttpError(409, "not_in_trash");
}

/**
 * **Delete now** (section 5.10): deletes a page in the trash for good, its
 * fields, its links and its images' uses with it, and every link to it
 * keeps its row with no target, a dead link. A page outside the trash
 * answers `409 not_in_trash`. It holds the campaign's lock exclusively,
 * once a read with no lock has found the page the actor's to delete, and
 * reads the role and the archive again under it alone, since that read
 * already stood in for `writerRole()`'s (FABLE-7).
 */
export async function deleteForGood(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  await checkDeletable(tx, actor, pageId);
  await lockWriter(tx, actor, "exclusive");
  const page = await lockForTrash(tx, actor.campaign, pageId);
  if (!page.trashed) throw new HttpError(409, "not_in_trash");
  const gone = await tx.query("delete from pages where campaign_id = $1 and id = $2 and trashed_at is not null", [actor.campaign, pageId]);
  if (gone.rowCount !== 1) throw new Error("a page held by its write was not deleted");
}
