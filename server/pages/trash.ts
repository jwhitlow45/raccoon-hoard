import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { requireWriter } from "./writer.ts";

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
 * never waits on them. The write policy decides who may: a DM any DM page,
 * a member their own only-me pages. Nothing here builds an answer: the
 * routes read what they send back through server/pages/project.ts.
 */

type Actor = { account: string; campaign: string };

/** Whether the page is in the trash, under its row's lock, or null when the scope cannot write it: missing, unreadable, another campaign's or one W refuses alike. */
async function lockForTrash(tx: Queryable, campaignId: string, pageId: string): Promise<{ trashed: boolean } | null> {
  const { rows } = await tx.query<{ trashed: boolean }>("select p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2 for no key update", [campaignId, pageId]);
  return rows[0] ?? null;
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
  if (!page) throw new HttpError(404, "not_found");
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
  if (!page) throw new HttpError(404, "not_found");
  if (!page.trashed) return false;
  const back = await tx.query("update pages set trashed_at = null, trashed_by = null where campaign_id = $1 and id = $2 and trashed_at is not null", [actor.campaign, pageId]);
  if (back.rowCount !== 1) throw new Error("a page held by its write was not restored");
  return true;
}

/**
 * **Delete now** (section 5.10): deletes a page in the trash for good, its
 * fields and its links with it, and every link to it keeps its row with no
 * target, a dead link. A page outside the trash answers `409 not_in_trash`.
 */
export async function deleteForGood(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  await requireWriter(tx, actor);
  const page = await lockForTrash(tx, actor.campaign, pageId);
  if (!page) throw new HttpError(404, "not_found");
  if (!page.trashed) throw new HttpError(409, "not_in_trash");
  const gone = await tx.query("delete from pages where campaign_id = $1 and id = $2 and trashed_at is not null", [actor.campaign, pageId]);
  if (gone.rowCount !== 1) throw new Error("a page held by its write was not deleted");
}
