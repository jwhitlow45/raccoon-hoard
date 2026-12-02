import type { BodyJson } from "#shared/editor/check.ts";
import type { Audience } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { storeBytes, type PageDeps } from "./pages.ts";
import { lockWriterRole, writerRole } from "./writer.ts";

/*
 * The body save (docs/design/m3-pages.md, sections 5.5, 6 and 7): a
 * compare-and-set on `body_rev`, with a save ID so a retry whose answer
 * was lost reads as done. The route has checked the body with
 * `checkBody()` before this runs, outside the transaction, and answers
 * from server/pages/project.ts once this returns.
 *
 * Links come with commit 5: until then the schema holds no mention or page
 * link, so a body holds no handle, `newLinks` names none the body holds,
 * and there is nothing to sync.
 */

type Actor = { account: string; campaign: string };

/** A save as the route passes it: the revision it starts from, its ID, and the body in its canonical form. */
export type BodySave = { baseRev: number; saveId: string; doc: BodyJson };

/** What the save reads of its page before it writes. Never its text: answers come from project.ts. */
type SavedPage = { bodyRev: number; bodySave: string | null; trashed: boolean; audience: Audience; ownerId: string | null; textBytes: number };

/** The page under the policies, or null when the scope reads no such page: missing, unreadable or another campaign's alike. */
async function readPage(tx: Queryable, campaignId: string, pageId: string): Promise<SavedPage | null> {
  const { rows } = await tx.query<{ body_rev: number; body_save: string | null; trashed: boolean; audience: Audience; owner_id: string | null; text_bytes: number }>(
    `select p.body_rev, p.body_save, p.trashed_at is not null as trashed, p.audience, p.owner_id, p.text_bytes
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  return row ? { bodyRev: row.body_rev, bodySave: row.body_save, trashed: row.trashed, audience: row.audience, ownerId: row.owner_id, textBytes: row.text_bytes } : null;
}

/** Whether the page's body is this save's: its save ID at the revision after its base, so a retry answers as the first try did. */
function applied(page: SavedPage, save: BodySave): boolean {
  return page.bodySave === save.saveId && page.bodyRev === save.baseRev + 1;
}

/**
 * Saves a page's body (section 5.5), in this order: the write right, the
 * campaign's lock in shared mode and the role read again under it, the
 * page under the policies, then a save already applied, which answers its
 * revision before the archive, the trash or any target is read, so a lost
 * answer stays a success whatever happened since (OPUS-2, SEC-09). Then
 * the archive, the trash, the free disk, the update from `baseRev`, and
 * the page's counted bytes with its audience's budget. Returns the
 * revision the body now has.
 *
 * Each statement checks that it touched the row it expected. When the
 * update did not, it reads why in the same order, and any other revision
 * answers `409 page_changed` with the page's current one. Nothing has been
 * written by then, so a refusal rolls back nothing of this save.
 */
export async function saveBody(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, save: BodySave): Promise<number> {
  await writerRole(tx, actor);
  const { archived } = await lockWriterRole(tx, actor);
  const page = await readPage(tx, actor.campaign, pageId);
  if (!page) throw new HttpError(404, "not_found");
  if (applied(page, save)) return page.bodyRev;
  if (archived) throw new HttpError(409, "campaign_archived");
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  const doc = JSON.stringify(save.doc);
  if (!(await deps.disk.free()) && (await grows(tx, actor.campaign, pageId, doc))) throw new HttpError(507, "storage_full");
  const saved = await tx.query<{ body_rev: number; text_bytes: number }>(
    `update pages set body = $3::jsonb, body_rev = body_rev + 1, body_save = $4, updated_at = now()
      where campaign_id = $1 and id = $2 and body_rev = $5 and trashed_at is null
      returning body_rev, text_bytes`,
    [actor.campaign, pageId, doc, save.saveId, save.baseRev],
  );
  const row = saved.rows[0];
  if (saved.rowCount !== 1 || !row) return whyNotSaved(tx, actor.campaign, pageId, save);
  await storeBytes(tx, deps, actor.campaign, { id: pageId, audience: page.audience, ownerId: page.ownerId, textBytes: row.text_bytes });
  return row.body_rev;
}

/**
 * Whether storing `doc` would make the page count more bytes, by
 * `hoard_page_bytes()`'s rule, in one read (section 7, M3-ASTRA-13). A
 * save changes only the body until links come with commit 5, so the page
 * grows exactly when the new body's text is longer than the stored one's.
 */
async function grows(tx: Queryable, campaignId: string, pageId: string, doc: string): Promise<boolean> {
  const { rowCount } = await tx.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2 and octet_length($3::jsonb::text) > octet_length(p.body::text)", [campaignId, pageId, doc]);
  return rowCount === 1;
}

/**
 * Why the update touched no row, read in the route's order: the page
 * gone or unreadable, this same save applied meanwhile by a retry that
 * raced it, which answers as a success since the body is this save's,
 * the page in the trash, then another revision. A role change or an
 * archive cannot land meanwhile, since each waits for the shared lock this
 * save holds.
 */
async function whyNotSaved(tx: Queryable, campaignId: string, pageId: string, save: BodySave): Promise<number> {
  const page = await readPage(tx, campaignId, pageId);
  if (!page) throw new HttpError(404, "not_found");
  if (applied(page, save)) return page.bodyRev;
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  if (page.bodyRev !== save.baseRev) throw new HttpError(409, "page_changed", { extra: { bodyRev: page.bodyRev } });
  throw new Error("a body save touched no row of a page it can read at its base revision");
}

/** Whether an error is a data error (SQLSTATE class 22), which the save answers as a refusal and never as a failure worth trying again (D-261201-99). */
export function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("22");
}
