import type { BodyJson } from "#shared/editor/check.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { applyImages, IMAGE_USE_BYTES, planImages, STORED_COVER_BYTES, type ImagePlan } from "./images.ts";
import { applyLinks, linksRefused, planLinks, refusedTargets, type LinkPlan } from "./links.ts";
import { WRITES_BY_ROLE } from "./project.ts";
import { storeBytes, type PageDeps } from "./pages.ts";
import { lockWriterRole, writerRole } from "./writer.ts";

/*
 * The body save (docs/design/m3-pages.md, sections 5.5, 6 and 7): a
 * compare-and-set on `body_rev`, with a save ID so a retry whose answer
 * was lost reads as done. The route has checked the body with
 * `checkBody()` before this runs, outside the transaction, and answers
 * from server/pages/project.ts once this returns. The body's links are
 * synced with its page's link rows in the same transaction
 * (server/pages/links.ts), and its images with its page's uses
 * (server/pages/images.ts, docs/design/m4b-images.md, section 5.7), so no
 * body commits beside stale links or uses.
 */

type Actor = { account: string; campaign: string };

/** A save as the route passes it: the revision it starts from, its ID, the body in its canonical form, and each new link's target by its handle. */
export type BodySave = { baseRev: number; saveId: string; doc: BodyJson; newLinks: Readonly<Record<string, string>> };

/**
 * What the save reads of its page before it writes. Never its text:
 * answers come from project.ts. `writes` is O, whether the actor writes the
 * page by role whatever the archive (docs/design/m4-audiences.md, section
 * 2), which decides before anything else of it is used.
 */
type SavedPage = { writes: boolean; bodyRev: number; bodySave: string | null; trashed: boolean; ownerId: string | null; textBytes: number };

/** The page under the policies, or null when the scope reads no such page: missing, unreadable or another campaign's alike. */
async function readPage(tx: Queryable, campaignId: string, pageId: string): Promise<SavedPage | null> {
  const { rows } = await tx.query<{ writes: boolean; body_rev: number; body_save: string | null; trashed: boolean; owner_id: string | null; text_bytes: number }>(
    `select ${WRITES_BY_ROLE} as writes, p.body_rev, p.body_save, p.trashed_at is not null as trashed, p.owner_id, p.text_bytes
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  return row ? { writes: row.writes, bodyRev: row.body_rev, bodySave: row.body_save, trashed: row.trashed, ownerId: row.owner_id, textBytes: row.text_bytes } : null;
}

/**
 * The page under the policies, for the save to decide on: `404 not_found`
 * when the scope reads no such page, and `403 read_only` for a page it
 * reads but does not write by role, before its revision, its save ID or
 * its trash state is used, so a Player's save on a page shared with them
 * answers the same whatever its base and says nothing of the page's
 * revision (docs/design/m4-audiences.md, section 2, OPUS-26).
 */
async function writablePage(tx: Queryable, campaignId: string, pageId: string): Promise<SavedPage> {
  const page = await readPage(tx, campaignId, pageId);
  if (!page) throw new HttpError(404, "not_found");
  if (!page.writes) throw new HttpError(403, "read_only");
  return page;
}

/** Whether the page's body is this save's: its save ID at the revision after its base, so a retry answers as the first try did. */
function applied(page: SavedPage, save: BodySave): boolean {
  return page.bodySave === save.saveId && page.bodyRev === save.baseRev + 1;
}

/**
 * Saves a page's body (section 5.5), in this order: the write right, the
 * campaign's lock in shared mode and the role read again under it, the
 * page under the policies with O, so a reader who does not write it meets
 * `403 read_only` (docs/design/m4-audiences.md, OPUS-26), then a save
 * already applied, which answers its
 * revision before the archive, the trash or any target is read, so a lost
 * answer stays a success whatever happened since (OPUS-2, SEC-09). Then
 * the archive, the trash, the page's row locked, its link rows planned,
 * each new link's target read under the policies, its image uses planned,
 * each new image read under I as one of the page's own budget, the free
 * disk, the update from `baseRev`, the link sync, the use sync, and the
 * page's counted bytes with its writers' budget. Returns the revision the
 * body now has.
 *
 * The page's row is locked `for no key update` once the archive and the
 * trash are read, so the properties route, which changes its field rows
 * under the same lock, cannot change them between the plan and the sync,
 * while a link's foreign key check, which takes `for key share`, never
 * waits on it. The lock comes after the archive's read, since in an
 * archived campaign the write policy, which a locking read meets, admits
 * no row, and a save already applied must still answer there.
 *
 * Each statement checks that it touched the row it expected. When the
 * update did not, it reads why in the same order, and any other revision
 * answers `409 page_changed` with the page's current one. Nothing has been
 * written by then, so a refusal rolls back nothing of this save.
 */
export async function saveBody(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, save: BodySave): Promise<number> {
  await writerRole(tx, actor);
  const { archived } = await lockWriterRole(tx, actor);
  const page = await writablePage(tx, actor.campaign, pageId);
  if (applied(page, save)) return page.bodyRev;
  if (archived) throw new HttpError(409, "campaign_archived");
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  const locked = await tx.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2 for no key update", [actor.campaign, pageId]);
  if (locked.rowCount !== 1) return whyNotSaved(tx, actor.campaign, pageId, save);
  const plan = await planLinks(tx, actor.campaign, pageId, save.doc, save.newLinks);
  const refused = await refusedTargets(tx, actor.campaign, plan);
  if (refused.length > 0) throw linksRefused(refused);
  const images = await planImages(tx, actor.campaign, pageId, page.ownerId, save.doc);
  const doc = JSON.stringify(save.doc);
  if (!(await deps.disk.free()) && (await grows(tx, actor.campaign, pageId, doc, plan, images))) throw new HttpError(507, "storage_full");
  const saved = await tx.query<{ body_rev: number; text_bytes: number }>(
    `update pages set body = $3::jsonb, body_rev = body_rev + 1, body_save = $4, updated_at = now()
      where campaign_id = $1 and id = $2 and body_rev = $5 and trashed_at is null
      returning body_rev, text_bytes`,
    [actor.campaign, pageId, doc, save.saveId, save.baseRev],
  );
  const row = saved.rows[0];
  if (saved.rowCount !== 1 || !row) return whyNotSaved(tx, actor.campaign, pageId, save);
  await applyLinks(tx, actor.campaign, pageId, plan);
  await applyImages(tx, actor.campaign, pageId, images);
  await storeBytes(tx, deps, actor.campaign, { id: pageId, ownerId: page.ownerId, textBytes: row.text_bytes });
  return row.body_rev;
}

/**
 * Whether storing `doc` with its planned link rows and uses would make the
 * page count more bytes, by `hoard_page_bytes()`'s rule, in one read
 * (section 7, M3-ASTRA-13): the new body's text, the fields' values as
 * they are, the link rows as the plan leaves them, 128 bytes for each
 * image the body holds, so a save that only adds images meets the free-disk
 * stop as added text does (docs/design/m4b-images.md, section 5.7), and the
 * stored cover as it is, which `text_bytes` holds too, so only the save's
 * own change decides (docs/design/m4b-covers.md, section 5.5).
 */
async function grows(tx: Queryable, campaignId: string, pageId: string, doc: string, plan: LinkPlan, images: ImagePlan): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select 1 from pages p where p.campaign_id = $1 and p.id = $2
        and octet_length($3::jsonb::text)
            + coalesce((select sum(octet_length(f.value::text)) from page_fields f where f.campaign_id = $1 and f.page_id = $2), 0)
            + ${STORED_COVER_BYTES}
            + $4::bigint > p.text_bytes`,
    [campaignId, pageId, doc, plan.bytes + images.ids.length * IMAGE_USE_BYTES],
  );
  return rowCount === 1;
}

/**
 * Why the lock or the update touched no row, read in the route's order:
 * the page gone or unreadable, one the actor reads but does not write,
 * this same save applied meanwhile by a retry that raced it, which answers
 * as a success since the body is this save's, the page in the trash, then
 * another revision. A role change or an archive cannot land meanwhile,
 * since each waits for the shared lock this save holds.
 */
async function whyNotSaved(tx: Queryable, campaignId: string, pageId: string, save: BodySave): Promise<number> {
  const page = await writablePage(tx, campaignId, pageId);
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
