import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";

/*
 * Syncing a page's image uses with its saved body
 * (docs/design/m4b-images.md, sections 1, 5.7 and 6, D-261208-108,
 * D-261208-110, D-261208-121). A use is a row for each image a body holds,
 * written from the stored body at each save, never from the client's word.
 * The plan reads the body's image IDs, the page's stored uses and each new
 * ID among the images of the page's own budget the writer reads under I,
 * and refuses the save with `400 image_refused` when any new ID is not
 * one, the same answer for a missing image, a deleted one, another
 * budget's and another campaign's. The sync then locks every image it will
 * count, the dropped and the added together, in ID order, before any use
 * changes, so two saves that touch the same images never deadlock, and the
 * use trigger counts each image's uses under its row lock.
 *
 * This file reads image IDs and nothing else of an image: the page's
 * answer reads image facts through server/pages/project.ts alone (section
 * 5.11, server/pages/projectSource.test.ts).
 */

/** Each use counts this many bytes of its page's text, for its row and index entries, as `hoard_page_bytes()` counts it (D-261208-107). */
export const IMAGE_USE_BYTES = 128;

/** What a save does to its page's uses: the images its body holds, the uses it adds, and those it drops. */
export type ImagePlan = { ids: string[]; add: string[]; drop: string[] };

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The distinct image IDs a body holds, in document order. The body passed
 * `checkBody()`, so each is a UUID version 4 in lower case, and the walk
 * keeps its own stack, so no depth reaches the call stack.
 */
export function bodyImages(doc: unknown): string[] {
  const ids = new Set<string>();
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!isPlain(node)) continue;
    if (node.type === "image" && isPlain(node.attrs) && typeof node.attrs.asset === "string") ids.add(node.attrs.asset);
    if (Array.isArray(node.content)) for (let i = node.content.length - 1; i >= 0; i--) stack.push(node.content[i]);
  }
  return [...ids];
}

/** `400 image_refused` with the refused IDs, sorted: only IDs the writer sent, so the answer tells them nothing else. */
export function imagesRefused(ids: readonly string[]): HttpError {
  return new HttpError(400, "image_refused", { extra: { ids: [...ids].sort() } });
}

/**
 * Plans the uses of a body for its page (section 5.7): every image ID the
 * body holds that the page does not already use must be one of the page's
 * own budget the writer reads, `ownerId` null for the DMs' and the only-me
 * page's owner for that member's own, or the save answers `400
 * image_refused` before anything is written. The writer reads every image
 * of the budget they write, so the refusal depends only on images they
 * read (D-261202-29).
 */
export async function planImages(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, doc: unknown): Promise<ImagePlan> {
  const ids = bodyImages(doc);
  const { rows: stored } = await tx.query<{ asset_id: string }>("select u.asset_id from asset_uses u where u.campaign_id = $1 and u.page_id = $2", [campaignId, pageId]);
  const used = new Set(stored.map((r) => r.asset_id));
  const add = ids.filter((id) => !used.has(id));
  if (add.length > 0) {
    const { rows } = await tx.query<{ id: string }>("select a.id from assets a where a.campaign_id = $1 and a.id = any($2::uuid[]) and a.owner_id is not distinct from $3", [campaignId, add, ownerId]);
    const usable = new Set(rows.map((r) => r.id));
    const refused = add.filter((id) => !usable.has(id));
    if (refused.length > 0) throw imagesRefused(refused);
  }
  const kept = new Set(ids);
  return { ids, add, drop: [...used].filter((id) => !kept.has(id)) };
}

/**
 * Applies a plan once the body is updated and its links synced (section
 * 5.7, section 6, rule 1): every image it counts locked in ID order through
 * `hoard_lock_images()`, since the app's role may not lock image rows
 * itself, then the dropped uses deleted and the new ones inserted, whose
 * trigger counts each image's uses. The page's row is locked, so no other
 * write of its uses runs between the plan and this, and the campaign's
 * lock is held shared, so the sweep, which takes it exclusively, cannot
 * delete an image the plan read.
 */
export async function applyImages(tx: Queryable, campaignId: string, pageId: string, plan: ImagePlan): Promise<void> {
  await lockImages(tx, [...plan.drop, ...plan.add]);
  if (plan.drop.length > 0) {
    const { rowCount } = await tx.query("delete from asset_uses where campaign_id = $1 and page_id = $2 and asset_id = any($3::uuid[])", [campaignId, pageId, plan.drop]);
    if (rowCount !== plan.drop.length) throw new Error("a page's image uses changed while its save held the page");
  }
  await insertUses(tx, campaignId, pageId, plan.add);
}

/** Locks the given images, of budgets the caller writes, in ID order (`hoard_lock_images()`), before any use of them changes. */
export async function lockImages(tx: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.query("select hoard_lock_images($1::uuid[])", [[...new Set(ids)]]);
}

/** Inserts a page's uses of the given images in one statement. The images are locked and of the page's own budget. */
export async function insertUses(tx: Queryable, campaignId: string, pageId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { rowCount } = await tx.query("insert into asset_uses (campaign_id, page_id, asset_id) select $1, $2, u.id from unnest($3::uuid[]) as u (id)", [campaignId, pageId, ids]);
  if (rowCount !== ids.length) throw new Error("a page's image uses were not all stored");
}
