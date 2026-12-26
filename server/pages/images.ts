import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { coverToMove } from "./project.ts";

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
 * A page's cover is a use of part `cover` (docs/design/m4b-covers.md,
 * sections 1 and 5.1, D-261211-101), so the body's plan, its sync and
 * everything else here that means the body hold to part `body`, and a save
 * never touches the cover. The cover route plans its one image as a save
 * plans a new one (`planCover()`), and replaces its row whole
 * (`writeCover()`), since the app's role has no update on uses.
 *
 * Since milestone 4c a save writes uses per source (section 11,
 * docs/design/m4-audiences.md, section 5.9): the public body's, and each
 * secret's with `source_secret` set, so an image inside a secret serves to
 * that secret's readers alone. A secret the save keeps without sending
 * keeps its uses, and one `deleted` names takes its uses with it, after
 * this file has locked their images with the others.
 *
 * This file reads image IDs and nothing else of an image, and of a cover
 * the bytes its description counts, never its text: the page's answer
 * reads image facts through server/pages/project.ts alone (section 5.11,
 * server/pages/projectSource.test.ts).
 */

/** Each use counts this many bytes of its page's text, for its row and index entries, as `hoard_page_bytes()` counts it (D-261208-107). */
export const IMAGE_USE_BYTES = 128;

/**
 * What a page's stored cover counts of its text, by `hoard_page_bytes()`'s
 * rule: 128 bytes for its use and its description's UTF-8 bytes, or 0 for
 * a page with none (docs/design/m4b-covers.md, section 1), its true cover's
 * too where an alias stands (docs/design/m4-audiences.md, section 5.10). An expression
 * over `p`, for a save's growth check, whose count leaves the cover as it
 * is and so counts it on both sides (section 5.5).
 */
export const STORED_COVER_BYTES = `coalesce((select sum(${IMAGE_USE_BYTES} + octet_length(u.description)) from asset_uses u
                                     where u.campaign_id = p.campaign_id and u.page_id = p.id and u.part in ('cover', 'true_cover')), 0)`;

/** A use of an image by a page's body or by one of its secrets, by the secret's ID, null for the public body. */
export type SourceUse = { secret: string | null; id: string };

/**
 * What a save does to its page's uses: the uses it adds and those it
 * drops, every image whose use changes, a deleted secret's among them, to
 * lock first, and how many body and secret uses the page holds once applied.
 */
export type ImagePlan = { add: SourceUse[]; drop: SourceUse[]; lock: string[]; count: number };

/** A source of a save's images: the public body, null, or a secret by its ID, and its blocks. */
export type ImageSource = { secret: string | null; doc: unknown };

/** Secrets the save does not send: those it keeps, whose uses stay, and those `deleted` names, whose uses go with them. */
export type HeldUses = { kept: ReadonlySet<string>; removed: ReadonlySet<string> };

const useKey = (u: SourceUse) => `${u.secret ?? ""} ${u.id}`;

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The distinct image IDs a body holds, in document order. The body passed
 * `checkBody()`, so each is a UUID version 4 in lower case, and the walk
 * keeps its own stack, so no depth reaches the call stack. `look` is
 * called at each node, as a room's corrections look at an edit's clock.
 */
export function bodyImages(doc: unknown, look?: () => void): string[] {
  const ids = new Set<string>();
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    look?.();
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
 *
 * The sources are the public body and each secret the save sends, each
 * with uses of its own, so an image moved between the body and a secret is
 * no new image to the page (docs/design/m4-audiences.md, section 5.9). The
 * public body comes as several runs, one between each two secrets, so an
 * image in two runs is one use of the public body, each use once by its
 * source and image, as the uses' key holds it.
 */
export async function planImages(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, sources: readonly ImageSource[], held: HeldUses = { kept: new Set(), removed: new Set() }): Promise<ImagePlan> {
  const each = new Map(sources.flatMap((source) => bodyImages(source.doc).map((id): [string, SourceUse] => [useKey({ secret: source.secret, id }), { secret: source.secret, id }])));
  const want = [...each.values()];
  const { rows } = await tx.query<{ source_secret: string | null; asset_id: string }>(
    "select u.source_secret, u.asset_id from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = 'body'",
    [campaignId, pageId],
  );
  const stored = rows.map((r) => ({ secret: r.source_secret, id: r.asset_id }));
  const used = new Set(stored.map((u) => u.id));
  const fresh = [...new Set(want.map((u) => u.id).filter((id) => !used.has(id)))];
  if (fresh.length > 0) {
    const usable = await budgetImages(tx, campaignId, ownerId, fresh);
    const refused = fresh.filter((id) => !usable.has(id));
    if (refused.length > 0) throw imagesRefused(refused);
  }
  const storedKeys = new Set(stored.map(useKey));
  const wantKeys = new Set(want.map(useKey));
  const heldBy = (u: SourceUse) => u.secret !== null && (held.kept.has(u.secret) || held.removed.has(u.secret));
  const add = want.filter((u) => !storedKeys.has(useKey(u)));
  const drop = stored.filter((u) => !heldBy(u) && !wantKeys.has(useKey(u)));
  const gone = stored.filter((u) => u.secret !== null && held.removed.has(u.secret));
  const kept = stored.filter((u) => u.secret !== null && held.kept.has(u.secret));
  return { add, drop, lock: [...new Set([...drop, ...add, ...gone].map((u) => u.id))], count: want.length + kept.length };
}

/** Which of `ids` are images of the budget of a page owned by `ownerId`, null for the DMs', as the writer reads them under I. */
async function budgetImages(tx: Queryable, campaignId: string, ownerId: string | null, ids: readonly string[]): Promise<Set<string>> {
  const { rows } = await tx.query<{ id: string }>("select a.id from assets a where a.campaign_id = $1 and a.id = any($2::uuid[]) and a.owner_id is not distinct from $3", [campaignId, ids, ownerId]);
  return new Set(rows.map((r) => r.id));
}

/**
 * Which of `ids` a page's body may hold (docs/design/m5-coediting.md,
 * section 5.7): those the page already uses, as a save keeps them, and
 * those of the page's own budget the writer reads, `ownerId` null for the
 * DMs'. A room's corrections remove any other.
 */
export async function usableImages(tx: Queryable, campaignId: string, pageId: string, ownerId: string | null, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await tx.query<{ asset_id: string }>("select u.asset_id from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = 'body' and u.asset_id = any($3::uuid[])", [campaignId, pageId, ids]);
  const usable = new Set(rows.map((r) => r.asset_id));
  const fresh = ids.filter((id) => !usable.has(id));
  if (fresh.length > 0) for (const id of await budgetImages(tx, campaignId, ownerId, fresh)) usable.add(id);
  return usable;
}

/**
 * Applies a plan once the body is updated and its links synced (section
 * 5.7, section 6, rule 1): every image it counts locked in ID order through
 * `hoard_lock_images()`, since the app's role may not lock image rows
 * itself, then `beforeUses`, which deletes the secrets `deleted` names
 * and with them their uses, then the dropped uses deleted and the new ones
 * inserted, whose trigger counts each image's uses. The page's row is
 * locked, so no other write of its uses runs between the plan and this,
 * and the campaign's lock is held shared, so the sweep, which takes it
 * exclusively, cannot delete an image the plan read.
 */
export async function applyImages(tx: Queryable, campaignId: string, pageId: string, plan: ImagePlan, beforeUses: () => Promise<void> = async () => {}): Promise<void> {
  await lockImages(tx, plan.lock);
  await beforeUses();
  if (plan.drop.length > 0) {
    const { rowCount } = await tx.query(
      `delete from asset_uses u using unnest($3::uuid[], $4::uuid[]) as v (k, id)
        where u.campaign_id = $1 and u.page_id = $2 and u.part = 'body' and u.asset_id = v.id and u.source_secret is not distinct from v.k`,
      [campaignId, pageId, plan.drop.map((u) => u.secret), plan.drop.map((u) => u.id)],
    );
    if (rowCount !== plan.drop.length) throw new Error("a page's image uses changed while its save held the page");
  }
  await insertUses(tx, campaignId, pageId, plan.add);
}

/** Locks the given images, of budgets the caller writes, in ID order (`hoard_lock_images()`), before any use of them changes. */
export async function lockImages(tx: Queryable, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await tx.query("select hoard_lock_images($1::uuid[])", [[...new Set(ids)]]);
}

/** Inserts a page's body's and secrets' uses of the given images in one statement. The images are locked and of the page's own budget. */
export async function insertUses(tx: Queryable, campaignId: string, pageId: string, uses: readonly SourceUse[]): Promise<void> {
  if (uses.length === 0) return;
  const { rowCount } = await tx.query(
    "insert into asset_uses (campaign_id, page_id, part, source_secret, asset_id) select $1, $2, 'body', u.k, u.id from unnest($3::uuid[], $4::uuid[]) as u (k, id)",
    [campaignId, pageId, uses.map((u) => u.secret), uses.map((u) => u.id)],
  );
  if (rowCount !== uses.length) throw new Error("a page's image uses were not all stored");
}

/** A cover as a write stores it: its image, its focal point in ten-thousandths, and its description, `''` for a decorative one. */
export type CoverWrite = { image: string; x: number; y: number; description: string };

/**
 * Plans a cover's image as a save plans a new one (docs/design/m4b-covers.md,
 * section 5.1, step 3): it must be an image of the page's own budget the
 * writer reads under I, else `400 image_refused` naming only the ID sent,
 * the same for a missing image, a swept one, another budget's and another
 * campaign's, before anything is written.
 */
export async function planCover(tx: Queryable, campaignId: string, ownerId: string | null, image: string): Promise<void> {
  if (!(await budgetImages(tx, campaignId, ownerId, [image])).has(image)) throw imagesRefused([image]);
}

/**
 * Which of a page's covers a write changes: its page-wide `cover`, or its
 * `true_cover`, the face that goes with its real name while an alias
 * stands (docs/design/m4-audiences.md, section 5.10).
 */
export type CoverPart = "cover" | "true_cover";

/** The image of a page's stored cover, or null for a page with none. The page's row is locked, so it holds until the write ends. */
export async function storedCover(tx: Queryable, campaignId: string, pageId: string, part: CoverPart = "cover"): Promise<string | null> {
  const { rows } = await tx.query<{ asset_id: string }>("select u.asset_id from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = $3", [campaignId, pageId, part]);
  return rows[0]?.asset_id ?? null;
}

/** Whether the stored cover is this one, image, point and description alike, compared in the statement so no description is read. */
export async function sameCover(tx: Queryable, campaignId: string, pageId: string, cover: CoverWrite, part: CoverPart = "cover"): Promise<boolean> {
  const { rowCount } = await tx.query(
    `select u.asset_id from asset_uses u
      where u.campaign_id = $1 and u.page_id = $2 and u.part = $7
        and u.asset_id = $3 and u.focus_x = $4 and u.focus_y = $5 and u.description = $6`,
    [campaignId, pageId, cover.image, cover.x, cover.y, cover.description, part],
  );
  return rowCount === 1;
}

/**
 * Moves a page's cover from one part to the other, its image, point and
 * description as they are, when it has one: the page-wide cover to the
 * true cover when an alias is first set, so the face goes with the real
 * name, and back when the alias is removed (docs/design/m4-audiences.md,
 * section 5.10). The image is locked first, as every write of a use locks
 * it, and the row is replaced, since the app's role updates no use. A
 * cover already at `to` goes first, so the page holds one of each at most.
 */
export async function moveCover(tx: Queryable, campaignId: string, pageId: string, from: CoverPart, to: CoverPart): Promise<void> {
  const moved = await coverToMove(tx, campaignId, pageId, from);
  if (moved === null) return;
  const there = await storedCover(tx, campaignId, pageId, to);
  await lockImages(tx, [moved.image, ...(there === null ? [] : [there])].sort());
  if (there !== null) await tx.query("delete from asset_uses where campaign_id = $1 and page_id = $2 and part = $3", [campaignId, pageId, to]);
  const { rowCount } = await tx.query("delete from asset_uses where campaign_id = $1 and page_id = $2 and part = $3", [campaignId, pageId, from]);
  if (rowCount !== 1) throw new Error("a page's cover changed while its write held the page");
  await insertCover(tx, campaignId, pageId, moved, to);
}

/**
 * Replaces a page's cover (docs/design/m4b-covers.md, section 5.1, step 4,
 * and section 6, rule 1): the old cover's image and the new one locked in
 * ID order through `hoard_lock_images()`, as a save locks its images, then
 * the old row deleted and the new one inserted, whose trigger counts each
 * image's uses. The app's role has no update on uses, so a move or a new
 * description is a new row too. The page's row is locked, so no other
 * write of its cover runs between the read of `old` and this.
 */
export async function writeCover(tx: Queryable, campaignId: string, pageId: string, old: string | null, cover: CoverWrite | null, part: CoverPart = "cover"): Promise<void> {
  await lockImages(tx, [...(old === null ? [] : [old]), ...(cover === null ? [] : [cover.image])]);
  if (old !== null) {
    const { rowCount } = await tx.query("delete from asset_uses where campaign_id = $1 and page_id = $2 and part = $4 and asset_id = $3", [campaignId, pageId, old, part]);
    if (rowCount !== 1) throw new Error("a page's cover changed while its write held the page");
  }
  if (cover !== null) await insertCover(tx, campaignId, pageId, cover, part);
}

/** Inserts a page's cover row, whose image the caller has locked and which is of the page's own budget. */
export async function insertCover(tx: Queryable, campaignId: string, pageId: string, cover: CoverWrite, part: CoverPart = "cover"): Promise<void> {
  const { rowCount } = await tx.query(
    "insert into asset_uses (campaign_id, page_id, part, asset_id, focus_x, focus_y, description) values ($1, $2, $7, $3, $4, $5, $6)",
    [campaignId, pageId, cover.image, cover.x, cover.y, cover.description, part],
  );
  if (rowCount !== 1) throw new Error("a page's cover was not stored");
}
