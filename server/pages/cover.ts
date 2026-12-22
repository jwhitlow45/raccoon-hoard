import type { CoverInput } from "#shared/pages.ts";
import { COVER_POINT_STEPS } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { planCover, sameCover, storedCover, writeCover, type CoverPart, type CoverWrite } from "./images.ts";
import { lockPage, storeBytes, touch, type PageDeps } from "./pages.ts";
import { contentTime } from "./time.ts";
import { requireWriter } from "./writer.ts";

/*
 * A page's cover (docs/design/m4b-covers.md, sections 1, 5.1 and 6,
 * D-261211-101 to D-261211-110): set, moved, described or removed by one
 * write, in a save's steps for its one image and the properties route's
 * order. Whoever writes the page under W sets it, a Player their own
 * only-me pages' and a Viewer none (D-261211-17). A cover equal to the
 * stored one writes nothing, so the same request sent twice leaves the page
 * as the first did, and the last write wins. Nothing here builds an
 * answer: the route reads it back through server/pages/project.ts.
 */

type Actor = { account: string; campaign: string };

/** A request's cover in the units a use stores: the point in ten-thousandths, which the body's schema already rounded to 4 places. */
export function coverWrite(cover: NonNullable<CoverInput["cover"]>): CoverWrite {
  return { image: cover.image, x: Math.round(cover.x * COVER_POINT_STEPS), y: Math.round(cover.y * COVER_POINT_STEPS), description: cover.description };
}

/**
 * Sets a page's cover, or removes it for null (section 5.1), in this
 * order: `requireWriter()` under the campaign's lock in shared mode, `403
 * read_only` for a Viewer and `409 campaign_archived`, then the page `for
 * no key update` under W, `403 read_only` for a reader who does not write
 * it, `404 not_found` for anyone else and `409 page_in_trash`, then the
 * image planned as one of the page's own budget (`planCover()`, `400
 * image_refused`). A cover equal to the stored one, or null with none
 * stored, writes nothing and keeps `updated_at`. Otherwise both images are
 * locked in ID order, the old row goes and the new one comes, and the page's
 * growth, counted as a save's, meets the free-disk stop (`507
 * storage_full`), then `updated_at` rises and the counted bytes are stored,
 * meeting the page's budget (`409 page_space`). Whether anything changed.
 * A true cover's write raises the real name's time in place of the page's,
 * since only the real name's readers see that face, so a Player who reads
 * the alias sees no change and the page keeps its place in their lists
 * (M4C3-ASTRA-01, M4C3-OPUS-2). `sawAlias`, whether the screen showed an
 * alias, must match whether one stands under the page's lock, else `409
 * alias_changed`, so a write meant for one face never lands on the other
 * (B3-FABLE-17).
 */
export async function setCover(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, cover: CoverWrite | null, sawAlias = false): Promise<boolean> {
  await requireWriter(tx, actor);
  const page = await lockPage(tx, actor.campaign, pageId);
  if (cover !== null) await planCover(tx, actor.campaign, page.ownerId, cover.image);
  const part = await coverPart(tx, actor.campaign, page.id);
  if (sawAlias !== (part === "true_cover")) throw new HttpError(409, "alias_changed");
  const old = await storedCover(tx, actor.campaign, page.id, part);
  if (cover === null ? old === null : await sameCover(tx, actor.campaign, page.id, cover, part)) return false;
  await writeCover(tx, actor.campaign, page.id, old, cover, part);
  if (!(await deps.disk.free()) && (await grew(tx, actor.campaign, page.id))) throw new HttpError(507, "storage_full");
  // The write's one content time, read now that it holds the page (M4C4-SOL-03).
  const at = await contentTime(tx);
  if (part === "true_cover") await touchRealName(tx, actor.campaign, page.id, at);
  else await touch(tx, actor.campaign, page.id, at);
  await storeBytes(tx, deps, actor.campaign, page);
  return true;
}

async function touchRealName(tx: Queryable, campaignId: string, pageId: string, at: string): Promise<void> {
  const touched = await tx.query("update page_true_values set updated_at = $3::timestamptz where campaign_id = $1 and page_id = $2 and part = 'title'", [campaignId, pageId, at]);
  if (touched.rowCount !== 1) throw new Error("a real name held by its page's write was not updated");
}

/**
 * The cover a writer changes: while an alias stands, the true cover, the
 * face that goes with the real name the writer reads, so players who read
 * only the alias never see it (docs/design/m4-audiences.md, section 5.10),
 * and otherwise the page's own. Only a DM writes a page with a real name.
 */
async function coverPart(tx: Queryable, campaignId: string, pageId: string): Promise<CoverPart> {
  const { rowCount } = await tx.query("select 1 from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = 'title'", [campaignId, pageId]);
  return rowCount === 1 ? "true_cover" : "cover";
}

/**
 * Whether the page now counts more bytes than it stored before this write,
 * by `hoard_page_bytes()`'s own rule, which counts the cover's 128 bytes
 * and its description's, so the free-disk stop sees the write's real
 * growth as `grows()` sees a save's (docs/design/m4b-covers.md, section
 * 5.5). Read before the counted bytes are stored again.
 */
async function grew(tx: Queryable, campaignId: string, pageId: string): Promise<boolean> {
  const { rowCount } = await tx.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2 and hoard_page_bytes(p.id) > p.text_bytes", [campaignId, pageId]);
  return rowCount === 1;
}
