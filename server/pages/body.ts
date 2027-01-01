import { randomUUID } from "node:crypto";
import type { BodyJson, CheckedSecret } from "#shared/editor/check.ts";
import { deletionStamps, writeDeletionStamps } from "../audiences/audiences.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { applyImages, IMAGE_USE_BYTES, planImages, STORED_COVER_BYTES, type ImagePlan } from "./images.ts";
import { relabelDoc } from "./labels.ts";
import { applyLinks, linkRowsOf, linksRefused, planLabels, planLinks, refusedTargets, renameHandles, sharedWithKept, type LinkPlan, type LinkRow, type LinkSource } from "./links.ts";
import { bodyRowTargets, projectConflict, projectKeptBodyState, WRITES_BY_ROLE } from "./project.ts";
import { storeBytes, type PageDeps } from "./pages.ts";
import { anchorsInState, buildAnchors, checkState, DELETED_SECRET_BYTES, deleteSecrets, documentSources, holdSecretsCap, ORDER_CHANGE_BYTES, planSecrets, STAMP_BYTES, storedAnchors, storedSecrets, writeOrderChanges, writeSecrets, type RoomSecrets, type SecretPlan } from "./secrets.ts";
import { contentTime } from "./time.ts";
import { lockWriterRole, writerRole } from "./writer.ts";

/*
 * The body save (docs/design/m3-pages.md, sections 5.5, 6 and 7): a
 * compare-and-set on `body_rev`, with a save ID so a retry whose answer
 * was lost reads as done. The route has checked the document with
 * `checkDocument()` before this runs, outside the transaction, and answers
 * from server/pages/project.ts once this returns. The body's links are
 * synced with its page's link rows in the same transaction
 * (server/pages/links.ts), and its images with its page's uses
 * (server/pages/images.ts, docs/design/m4b-images.md, section 5.7), so no
 * body commits beside stale links or uses.
 *
 * A DM's page saves with its secrets in one document
 * (docs/design/m4-audiences.md, section 5.9, D-261206-20), so one
 * compare-and-set covers the body and every secret, and `body_rev` counts
 * both. The route has split it, and the save stores the public body, each
 * secret by server/pages/secrets.ts with its anchor, and the links and uses
 * of each source. It stores no Yjs state: each document whose stored JSON
 * it changes loses its state and counts and takes a new history, which
 * names its new text to every tab that holds the old, and each it leaves
 * equal keeps them (docs/design/m5-coediting.md, section 1, D-261225-6).
 */

type Actor = { account: string; campaign: string };

/**
 * A save as the route passes it: the revision it starts from, its ID, the
 * public body and each secret as `checkDocument()` split the document in
 * its canonical form, each new link's target by its handle, and the
 * secrets **Delete secret** deleted.
 */
export type BodySave = { baseRev: number; saveId: string; body: BodyJson; secrets: readonly CheckedSecret[]; newLinks: Readonly<Record<string, string>>; deleted: readonly string[] };

/**
 * A room's store as `storePage()` takes it beside its save
 * (docs/design/m5-coediting.md, sections 1 and 5.8). The save is the
 * room's: its base the revision the room loaded or last stored, its body
 * and the secrets it writes converted from the room's documents after the
 * store's corrections, a body it does not write as last stored, and the
 * secrets the room deleted. Beside it, each document it writes with its
 * state, the time each moves to, every secret's anchor and place as the
 * room holds them, the history of each secret the room adds, the
 * documents a secret action in the store took blocks from, and the handles
 * its corrections renewed.
 */
export type RoomWrite = RoomSecrets & {
  /** The newest of `times` and an edit stored first's own time, which the store's deletion stamps take. */
  at: string;
  places: ReadonlyMap<string, { anchor: Uint8Array; at: number; place: number }>;
  took: ReadonlySet<string>;
  /**
   * Each handle the room's corrections renewed that no store has written,
   * with its old row's target, null for a page that is gone, and for a
   * mention its label, which its new row takes (LIVE-ASTRA-10). A save
   * cannot name a null target, and the room renewed it before the store,
   * so the store's own renewal finds nothing to do.
   */
  renewed: ReadonlyMap<string, { target: string | null; label: string | null }>;
  /**
   * The label the room keeps for each new mention handle no store has
   * written, which the mention takes as from a row: the room labeled it
   * under the scope of the editor whose edit added it, so who stores never
   * decides whether a mention stays (section 5.7).
   */
  labels: ReadonlyMap<string, string>;
  /**
   * For each row of a secret the store deletes whose handle another
   * document of the room holds and no document the store writes does, the
   * document its row moves to, detached, by its secret, null for the public
   * body (STORE-OPUS-4). The deletion would take it, and the room's handles
   * end with the room, so that document's next store would find no row and
   * drop the mention, while a row outlives the room and that store attaches
   * it again as any detached row.
   */
  moved: ReadonlyMap<string, string | null>;
};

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

/**
 * The save's own refusals of a caller who may not write the page, `403 read_only` for a Viewer or a page it reads and
 * does not write and `404 not_found` for one its scope does not read, in the save's order, so the route can answer them
 * before it asks whether anything holds the page (ROOMS-OPUS-5, ROOMS-FABLE-3).
 */
export async function mayWritePage(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  await writerRole(tx, actor);
  await writablePage(tx, actor.campaign, pageId);
}

/**
 * Whether a save is already applied, for the save route to ask in its hold before the page's room stores first, whose
 * store would raise the revision and replace the save ID, so a save sent again after a lost answer would meet
 * `409 page_changed` for text that is stored (STORE-OPUS-8, STORE-FABLE-7). It decides only whether the room stores
 * first, and the save's own write gives the answer, so a page the scope does not read or write reads as not applied.
 */
export async function saveApplied(tx: Queryable, campaignId: string, pageId: string, save: Pick<BodySave, "saveId" | "baseRev">): Promise<boolean> {
  const page = await readPage(tx, campaignId, pageId);
  return page !== null && page.writes && applied(page, save);
}

/** Whether the page's body is this save's: its save ID at the revision after its base, so a retry answers as the first try did. */
function applied(page: SavedPage, save: Pick<BodySave, "saveId" | "baseRev">): boolean {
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
 * answers `409 page_changed` with the page's current one and the IDs of
 * the secrets stored at it. Nothing has been written by then, so a
 * refusal rolls back nothing of this save.
 *
 * Where a refusal stands says what it proves of a save sent again after a
 * lost answer (docs/design/m4-audiences.md, section 5.9). The write
 * right's `403` and `404` come before the applied check, and the archive
 * and the trash after it, so another save stored since can hide that the
 * first try was stored: those prove nothing. Every refusal of the state,
 * the links, the images and the page's bytes comes after the revision is
 * read as the save's base under the page's lock, and the revision only
 * rises, so each proves the first try was not stored, as a refusal of the
 * request itself does, which its first try met too.
 *
 * With secrets (docs/design/m4-audiences.md, section 5.9), once the page's
 * row is locked and its revision read as the save's base, so a stale save
 * answers `409 page_changed` before any refusal of the state it would
 * leave: a page with an owner holds none (`400 invalid_body`), the
 * stored secrets are read, the state the save leaves is planned, each
 * handle a kept secret shares with another secret renewed (M4C4-ASTRA-10),
 * and checked against the page's bounds (M4D-ASTRA-05), its generated labels
 * are set by the server, a mention handle it cannot label answering
 * `400 link_refused`, and its bounds are checked again, every anchor is
 * made from it, in the body's kept state or a build (`saveAnchors()`), and
 * the links and uses are planned per source. After the update, the secrets are written, then the links,
 * which may move into a new secret or out of a deleted one, then every
 * image a use changes for is locked, the deleted secrets go, the uses are
 * written, and the order changes are kept.
 */
export async function saveBody(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, save: BodySave): Promise<number> {
  await writerRole(tx, actor);
  const { archived } = await lockWriterRole(tx, actor);
  const page = await writablePage(tx, actor.campaign, pageId);
  if (applied(page, save)) return page.bodyRev;
  if (archived) throw new HttpError(409, "campaign_archived");
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  return storePage(tx, deps, actor.campaign, pageId, page, save);
}

/**
 * A room's store (docs/design/m5-coediting.md, section 5.8), as `actor`, in
 * the save's order: the write right, the campaign's lock in shared mode
 * and the role read again under it, the page under the policies with O,
 * the archive and the trash, then the page's row locked, under which
 * `prepare` runs the store's corrections, given the page's owner, whose
 * budget decides which images stay, and gives the save and the room's
 * write, and then `storePage()`. Returns the revision the page now has.
 * A save sent again never comes here: each store is the room's own.
 */
export async function storeRoomPage(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, prepare: (page: { ownerId: string | null }) => Promise<{ save: BodySave; room: RoomWrite }>): Promise<number> {
  await writerRole(tx, actor);
  const { archived } = await lockWriterRole(tx, actor);
  const page = await writablePage(tx, actor.campaign, pageId);
  if (archived) throw new HttpError(409, "campaign_archived");
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  await tx.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2 for no key update", [actor.campaign, pageId]);
  const { save, room } = await prepare({ ownerId: page.ownerId });
  return storePage(tx, deps, actor.campaign, pageId, page, save, room);
}

/**
 * The store of a page's body and secrets, once its caller has settled the
 * write right, the archive, the trash and a save sent again: from the
 * page's row lock and its revision to its counted bytes, in the order
 * `saveBody()` gives. Returns the revision the body now has. The edit
 * check names it `storePage()` (docs/design/m5-coediting.md, section 5.8).
 *
 * A room's store (`room`) takes its anchors and places from the room,
 * writes each document's state with its count and keeps every history but
 * that of a document built again, which takes its new one,
 * writes only the parts whose JSON or state changed, moves a document's
 * time to the later of its own and its last accepted change's, never the
 * store's, keeps each deleted secret's ID with the store's revision, and
 * gives the documents a secret action took that revision as their
 * `secret_rev` in the same transaction. Its disk check reads the page's
 * counted bytes once its rows are written, since its states are the
 * room's and no stored row says how large they are.
 */
export async function storePage(tx: Queryable, deps: PageDeps, campaignId: string, pageId: string, page: SavedPage, save: BodySave, room: RoomWrite | null = null): Promise<number> {
  const locked = await tx.query<{ body_rev: number }>("select p.body_rev from pages p where p.campaign_id = $1 and p.id = $2 for no key update", [campaignId, pageId]);
  // A save from an older revision answers `409 page_changed` before the state it would leave is checked, since the
  // secrets stored since can put that state past a bound no edit of this save's document fixes.
  if (locked.rowCount !== 1 || locked.rows[0]?.body_rev !== save.baseRev) return whyNotSaved(tx, campaignId, pageId, save);
  // The save's one content time, read now that it holds the page, after any write it waited for (M4C4-SOL-03).
  const at = await contentTime(tx);
  const { plan: secrets, renamed } = await planSave(tx, campaignId, pageId, page, save, room?.places ?? null);
  // A room renews a handle two of its secrets share as its own correction, before it stores (section 5.7).
  if (room !== null && renamed.size > 0) throw new Error("a room's store found a handle its corrections had not renewed");
  const held = { kept: new Set(secrets.kept), removed: new Set(secrets.removed) };
  // Who read the secrets the save deletes, read before they go, so their page time moves and no one else's does
  // (docs/design/m4-audiences.md, section 5.3, M4C2-SEC-05).
  const stamps = await deletionStamps(tx, campaignId, pageId, secrets.removed);
  // Every generated label is the server's (docs/design/m4-audiences.md, section 5.11, D-261206-46): set in the public
  // body and each secret the save sends before anything else is checked or stored, and the state's bounds checked
  // again, since a label can be longer than the text sent (M4-SEC-15, D-261206-47).
  const rows = await linkRowsOf(tx, campaignId, pageId);
  const roomRenewed = [...(room?.renewed ?? [])];
  const roomLabels = new Map<string, string | null>([...(room?.labels ?? []), ...roomRenewed.map(([handle, r]) => [handle, r.label] as const)]);
  const named = await planLabels(tx, campaignId, rows, documentSources(secrets.body, secrets.secrets), save.newLinks, held.kept, roomLabels);
  if (named.refused.length > 0) throw linksRefused(named.refused);
  setLabels(secrets, named.labels);
  // A room's store takes what the room accepted: a part past its bound that no edit raised (D-261225-28), or that a
  // rename's longer label took there, is stored, refused only for the budget, the disk and the campaign's states, which
  // the edit check cannot know (LIVE-ASTRA-09). The save keeps its strict check.
  if (room === null) checkState(secrets);
  const renewed = await renewedLinks(tx, campaignId, pageId, renamed, rows);
  // The links follow every secret the state holds, a kept one from its stored body, so a public occurrence can take a
  // kept secret's row. A kept secret's uses stay as stored, so the images' sources are the public body and the secrets
  // the document sends.
  const targets = new Map([...renewed.targets, ...roomRenewed.map(([handle, r]) => [handle, r.target] as const)]);
  const plan = await planLinks(tx, campaignId, pageId, documentSources(secrets.body, secrets.secrets), save.newLinks, { ...held, renewed: targets, moved: room?.moved }, { rows, labels: new Map([...named.labels, ...renewed.labels]) });
  const refused = await refusedTargets(tx, campaignId, plan, targets);
  if (refused.length > 0) throw linksRefused(refused);
  const sources: LinkSource[] = documentSources(secrets.body, secrets.secrets.filter((s) => s.sent));
  const images = await planImages(tx, campaignId, pageId, page.ownerId, sources, held);
  const doc = JSON.stringify(secrets.body);
  // Each secret's anchor is built for a page that holds or held a secret (D-261206-19), from the state checked above. A
  // room's are its own.
  const anchors = secrets.secrets.length === 0 && secrets.removed.length === 0 ? null : room !== null ? roomAnchors(room, secrets) : await saveAnchors(tx, campaignId, pageId, doc, secrets);
  if (room === null && !(await deps.disk.free()) && (await grows(tx, campaignId, pageId, doc, secrets, plan, images))) throw new HttpError(507, "storage_full");
  // `updated_at` moves only when the public body changed, since a reader who reads none of the secrets reads nothing
  // else of the save (section 5.9). The comparisons read the row as it was. A body the save changes loses its state and
  // counts and takes a new history in the statement that writes its JSON, so no load takes a state older than its JSON
  // and a tab holding the old text hears that it changed (ROOMS-ASTRA-01), and one it leaves equal keeps them, so no reader of the body hears of a save that changed a secret alone (docs/design/m5-coediting.md,
  // section 1, D-261225-6).
  // A room's store writes the body's state where it gives one, keeps its history but for a body built again, whose
  // state begins a new one with its own struct count as the build count, and takes its last change's time.
  const bodyState = room?.states.get("body");
  const saved = await tx.query<{ body_rev: number; text_bytes: number }>(
    room === null
      ? `update pages set body = $3::jsonb, body_rev = body_rev + 1, body_save = $4,
                          body_ydoc = case when body = $3::jsonb then body_ydoc end, ydoc_id = case when body = $3::jsonb then ydoc_id else gen_random_uuid() end,
                          ydoc_structs = case when body = $3::jsonb then ydoc_structs end,
                          ydoc_build_structs = case when body = $3::jsonb then ydoc_build_structs end,
                          updated_at = case when body = $3::jsonb then updated_at else $6::timestamptz end
          where campaign_id = $1 and id = $2 and body_rev = $5 and trashed_at is null
          returning body_rev, text_bytes`
      : `update pages set body = $3::jsonb, body_rev = body_rev + 1, body_save = $4,
                          body_ydoc = coalesce($7::bytea, body_ydoc), ydoc_structs = coalesce($8::int, ydoc_structs),
                          ydoc_id = coalesce($9::uuid, ydoc_id), ydoc_build_structs = case when $9::uuid is null then ydoc_build_structs else $8::int end,
                          updated_at = case when body = $3::jsonb then updated_at else greatest(updated_at, $6::timestamptz) end
          where campaign_id = $1 and id = $2 and body_rev = $5 and trashed_at is null
          returning body_rev, text_bytes`,
    room === null
      ? [campaignId, pageId, doc, save.saveId, save.baseRev, at]
      : [campaignId, pageId, doc, save.saveId, save.baseRev, room.times.get("body") ?? room.at, bodyState === undefined ? null : Buffer.from(bodyState.state), bodyState?.structs ?? null, bodyState?.history ?? null],
  );
  const row = saved.rows[0];
  if (saved.rowCount !== 1 || !row) return whyNotSaved(tx, campaignId, pageId, save);
  // The deletion stamps of a room's store take its edits' time, as its documents do, and its order changes the times of
  // the changes that swapped each pair (`writeOrderChanges()`).
  const stampAt = room?.at ?? at;
  if (anchors !== null) await writeSecrets(tx, campaignId, pageId, secrets, anchors, at, room);
  await applyLinks(tx, campaignId, pageId, plan);
  await applyImages(tx, campaignId, pageId, images, () => deleteSecrets(tx, campaignId, pageId, secrets.removed));
  // The campaign's count once the save's deletions are done, so a swap at the cap passes (D-261223-43).
  await holdSecretsCap(tx, secrets.added.length, secrets.removed.length);
  // A save that deletes secrets is never refused for the stamps it writes (the owner's decision, B4-FABLE-18), so the
  // budget leaves out those it newly wrote, while they still count in the page's bytes and any other growth meets it.
  // A room's store leaves out the deleted IDs' rows it newly inserted too, from the budget and from the disk
  // (D-261225-54).
  const stamped = stamps === null ? 0 : await writeDeletionStamps(tx, campaignId, pageId, stamps, stampAt);
  if (anchors !== null) await writeOrderChanges(tx, campaignId, pageId, secrets, stampAt, room);
  let allowance = stamped * STAMP_BYTES;
  if (room !== null) allowance += (await writeRoomRevisions(tx, deps, campaignId, pageId, room, save.deleted, row.body_rev, allowance)) * DELETED_SECRET_BYTES;
  await storeBytes(tx, deps, campaignId, { id: pageId, ownerId: page.ownerId, textBytes: row.text_bytes }, { allowance });
  return row.body_rev;
}

/** Each secret's anchor as a room holds it. */
function roomAnchors(room: RoomWrite, secrets: SecretPlan): Map<string, Uint8Array> {
  const anchors = new Map<string, Uint8Array>();
  for (const s of secrets.secrets) {
    const held = room.places.get(s.id);
    if (held === undefined) throw new Error("a room's store has no place for a secret it keeps");
    anchors.set(s.id, held.anchor);
  }
  return anchors;
}

/**
 * What a room's store writes once its rows are: each deleted secret's ID
 * with the store's revision, so a replayed `add` of it is answered as
 * deleted (D-261222-18). A secret no store wrote counts too, one an edit
 * added and the room took unstored after a refusal for room, since the
 * tab that sent its `add` may send it again once the room that knew of
 * the deletion is gone. Then the store's revision as the `secret_rev` of
 * each document a secret action took blocks from (D-261222-159), and the disk
 * check, which refuses a store that leaves the page counting more bytes
 * while the disk is past its stop. The counted bytes read here are still
 * those before the store, since `storeBytes()` writes them after. A
 * deletion is never refused for what the deletion itself writes, so the
 * check leaves out `allowance`, the bytes of the stamps it newly wrote,
 * and the rows of the IDs it newly inserted, whose count it answers for
 * the budget's check: an ID the page already keeps adds no row and earns
 * nothing (D-261225-54).
 */
async function writeRoomRevisions(tx: Queryable, deps: PageDeps, campaignId: string, pageId: string, room: RoomWrite, deleted: readonly string[], rev: number, allowance: number): Promise<number> {
  let inserted = 0;
  if (deleted.length > 0) {
    const { rowCount } = await tx.query(
      "insert into page_deleted_secrets (campaign_id, page_id, id, deleted_rev) select $1, $2, d.id, $4 from unnest($3::uuid[]) as d (id) on conflict (page_id, id) do nothing",
      [campaignId, pageId, deleted, rev],
    );
    inserted = rowCount ?? 0;
  }
  if (room.took.has("body")) await tx.query("update pages set secret_rev = $3 where campaign_id = $1 and id = $2", [campaignId, pageId, rev]);
  const secrets = [...room.took].filter((doc) => doc !== "body");
  if (secrets.length > 0) await tx.query("update page_secrets set secret_rev = $4 where campaign_id = $1 and page_id = $2 and id = any($3::uuid[])", [campaignId, pageId, secrets, rev]);
  if (await deps.disk.free()) return inserted;
  const { rows } = await tx.query<{ grew: boolean }>("select hoard_page_bytes(p.id) - $3::bigint > p.text_bytes as grew from pages p where p.campaign_id = $1 and p.id = $2", [
    campaignId,
    pageId,
    allowance + inserted * DELETED_SECRET_BYTES,
  ]);
  if (rows[0]?.grew === true) throw new HttpError(507, "storage_full");
  return inserted;
}

/**
 * The secrets' part of a save, under the page's lock (section 5.9): a page
 * with an owner holds no secret, a secret the document holds cannot also
 * be in `deleted`, and the state the save leaves, its sent, kept and
 * deleted secrets together, must keep within the page's bounds. Each is a
 * refusal of the body, so it answers before anything is written. An ID in
 * `deleted` the page does not store is ignored, since `planSecrets()`
 * deletes only stored rows `deleted` names: the editor names each deletion
 * the page may store, as a save whose answer it has not heard may have
 * left (client/lib/secretDeletes.ts). A kept secret's handle another
 * secret of the state holds is renewed before the bounds are checked
 * (`renewShared()`), so the renewed handles count among the state's 500
 * (M4C4-ASTRA-03) and no two secrets of the state hold one
 * (M4C4-ASTRA-10).
 */
async function planSave(tx: Queryable, campaignId: string, pageId: string, page: SavedPage, save: BodySave, places: RoomWrite["places"] | null): Promise<{ plan: SecretPlan; renamed: Map<string, string> }> {
  const invalid = () => new HttpError(400, "invalid_body", { extra: { field: "doc" } });
  if (page.ownerId !== null && save.secrets.length > 0) throw invalid();
  const deleted = new Set(save.deleted);
  if (save.secrets.some((s) => deleted.has(s.id))) throw invalid();
  const stored = await storedSecrets(tx, campaignId, pageId, [...save.secrets.map((s) => s.id), ...deleted]);
  const plan = planSecrets(save.body, save.secrets, stored, deleted, places);
  const renamed = renewShared(plan);
  if (places === null) checkState(plan);
  return { plan, renamed };
}

/**
 * Gives each handle a kept secret shares with another secret of the state
 * a handle of its own (`sharedWithKept()`), in the kept secret's body,
 * which the save then writes with its time unchanged, since its text did
 * not change. Answers each new handle with the old one it replaced.
 */
function renewShared(plan: SecretPlan): Map<string, string> {
  const kept = new Set(plan.kept);
  const shared = sharedWithKept(
    documentSources(plan.body, plan.secrets).map((s) => ({ ...s, kept: s.secret !== null && kept.has(s.secret) })),
    randomUUID,
  );
  const renamed = new Map<string, string>();
  for (const secret of plan.secrets) {
    const own = shared.get(secret.id);
    if (own === undefined) continue;
    secret.body = renameHandles(secret.body, own) as BodyJson;
    secret.renewed = true;
    for (const [old, fresh] of own) renamed.set(fresh, old);
  }
  return renamed;
}

/**
 * The target and label each renewed handle's row takes: its old handle's
 * row of the body's, so the link sync makes it a row of its own in the
 * kept secret, live to the same page, or dead with the same label when
 * the old row's target is gone. A handle with no row of the body stays the
 * dead link it was, with no row.
 */
async function renewedLinks(tx: Queryable, campaignId: string, pageId: string, renamed: ReadonlyMap<string, string>, rows: readonly LinkRow[]): Promise<{ targets: Map<string, string | null>; labels: Map<string, string> }> {
  const targets = new Map<string, string | null>();
  const labels = new Map<string, string>();
  if (renamed.size === 0) return { targets, labels };
  const old = await bodyRowTargets(tx, campaignId, pageId, [...new Set(renamed.values())]);
  const labelOf = new Map(rows.filter((r) => r.part === "body").map((r) => [r.id, r.label]));
  for (const [fresh, handle] of renamed) {
    if (!old.has(handle)) continue;
    targets.set(fresh, old.get(handle)!);
    const label = labelOf.get(handle);
    if (label != null) labels.set(fresh, label);
  }
  return { targets, labels };
}

/**
 * Writes the server's labels into the state a save leaves: the public body
 * and each secret the document sent. A kept secret's stored body already
 * holds its labels, since every save and every rewrite of a hidden name
 * set them, and the save does not write it.
 */
function setLabels(plan: SecretPlan, labels: ReadonlyMap<string, string>): void {
  if (labels.size === 0) return;
  plan.body = relabelDoc(plan.body, labels).doc as BodyJson;
  for (const secret of plan.secrets) if (secret.sent) secret.body = relabelDoc(secret.body, labels).doc as BodyJson;
}

/**
 * Each secret's anchor: in the body's stored state when the save leaves the
 * body's JSON as it is and so keeps that state, a stored anchor kept while
 * it still holds there, else in a build of the body, which is not stored,
 * since the body's state goes with its old JSON and a room's first load
 * builds it again, each anchor from its `at` (docs/design/m5-coediting.md,
 * section 1, M5D-FABLE-27, D-261225-6, DOCSTORE-SOL-04).
 */
async function saveAnchors(tx: Queryable, campaignId: string, pageId: string, doc: string, secrets: SecretPlan): Promise<Map<string, Uint8Array>> {
  const kept = await projectKeptBodyState(tx, campaignId, pageId, doc);
  if (kept !== null) {
    const stored = await storedAnchors(tx, campaignId, pageId);
    try {
      return anchorsInState(kept, secrets.secrets, stored);
    } catch {
      // Bytes that counted and do not apply: a room builds that body again from its JSON at its load, anchors and all.
    }
  }
  return buildAnchors(secrets.body, secrets.secrets).anchors;
}

/**
 * Whether storing the save's state with its planned link rows and uses
 * would make the page count more bytes, by `hoard_page_bytes()`'s rule, in
 * one read (section 7, M3-ASTRA-13): the new body's text, with its stored
 * Yjs state when the save leaves the body's JSON equal and none otherwise,
 * the fields' values as they are, each secret's body, sent or kept, the
 * Yjs state of each stored secret whose body the save leaves equal, written
 * or not, 64 bytes for each deleted secret's ID the page
 * keeps (docs/design/m5-coediting.md, section 1), the true values as they
 * are, the link rows as the plan
 * leaves them, 128 bytes for each use the body and the secrets hold, so a
 * save that only adds images meets the free-disk stop as added text does
 * (docs/design/m4b-images.md, section 5.7), 64 bytes for each order
 * change the save keeps or stamps, 64 for each stamp the page holds
 * already (M4C2-SEC-05), and the stored cover as it is, which
 * `text_bytes` holds too, so only the save's own change decides
 * (docs/design/m4b-covers.md, section 5.5). The stamps the save's
 * deletions add are left out, since a save that deletes secrets is never
 * refused for its own stamps (B4-FABLE-18). The link rows count their
 * labels and sentence marks too, a detached row's label included, as
 * `hoard_page_bytes()` does (M4D-ASTRA-17).
 */
async function grows(tx: Queryable, campaignId: string, pageId: string, doc: string, secrets: SecretPlan, plan: LinkPlan, images: ImagePlan): Promise<boolean> {
  const sent = secrets.secrets.filter((s) => s.sent);
  // Each stored secret the save keeps with its new body, null for one whose body it does not write: a written one keeps
  // its state only where its body stays equal, as the secrets' write leaves it.
  const stays = secrets.secrets.filter((s) => !secrets.added.includes(s.id));
  const { rowCount } = await tx.query(
    `select 1 from pages p where p.campaign_id = $1 and p.id = $2
        and octet_length($3::jsonb::text)
            + case when p.body = $3::jsonb then coalesce(octet_length(p.body_ydoc), 0) else 0 end
            + coalesce((select sum(octet_length(f.value::text)) from page_fields f where f.campaign_id = $1 and f.page_id = $2), 0)
            + coalesce((select sum(octet_length(b::jsonb::text)) from unnest($5::text[]) as b), 0)
            + $6::bigint
            + coalesce((select sum(octet_length(s.ydoc)) from page_secrets s join unnest($7::uuid[], $12::text[]) as v (id, b) on s.id = v.id
                         where s.campaign_id = $1 and s.page_id = $2 and (v.b is null or s.body = v.b::jsonb)), 0)
            + ${DELETED_SECRET_BYTES} * (select count(*) from page_deleted_secrets d where d.campaign_id = $1 and d.page_id = $2)
            + coalesce((select sum(octet_length(v.value::text)) from page_true_values v where v.campaign_id = $1 and v.page_id = $2), 0)
            + ${ORDER_CHANGE_BYTES} * (select count(*) from (
                select k.f, k.s from unnest($8::uuid[], $9::uuid[]) as k (f, s)
                 where exists (select 1 from secret_order_changes o
                                where o.campaign_id = $1 and o.page_id = $2 and o.first_id = k.f and o.second_id = k.s)
                union select w.f, w.s from unnest($10::uuid[], $11::uuid[]) as w (f, s)) x)
            + ${STAMP_BYTES} * (select count(*) from secret_stamps t where t.campaign_id = $1 and t.page_id = $2)
            + ${STORED_COVER_BYTES}
            + $4::bigint > p.text_bytes`,
    [
      campaignId,
      pageId,
      doc,
      plan.bytes + images.count * IMAGE_USE_BYTES,
      sent.map((s) => JSON.stringify(s.body)),
      secrets.keptBytes,
      stays.map((s) => s.id),
      secrets.sharing.map((p) => p[0]),
      secrets.sharing.map((p) => p[1]),
      secrets.swapped.map((p) => p[0]),
      secrets.swapped.map((p) => p[1]),
      stays.map((s) => (s.sent || s.renewed ? JSON.stringify(s.body) : null)),
    ],
  );
  return rowCount === 1;
}

/**
 * Why the lock or the update touched no row, read in the route's order:
 * the page gone or unreadable, one the actor reads but does not write,
 * this same save applied meanwhile by a retry that raced it, which answers
 * as a success since the body is this save's, the page in the trash, then
 * another revision, with the IDs of the secrets the actor reads at it
 * (`projectConflict()`). A role change or an archive cannot land
 * meanwhile, since each waits for the shared lock this save holds.
 */
async function whyNotSaved(tx: Queryable, campaignId: string, pageId: string, save: BodySave): Promise<number> {
  const page = await writablePage(tx, campaignId, pageId);
  if (applied(page, save)) return page.bodyRev;
  if (page.trashed) throw new HttpError(409, "page_in_trash");
  if (page.bodyRev !== save.baseRev) {
    // The revision and the IDs come from one statement, so the editor never pairs one state's IDs with another's
    // revision. Revisions only rise, so one read after the check is still not the save's base.
    const changed = await projectConflict(tx, campaignId, pageId);
    if (changed === null) throw new HttpError(404, "not_found");
    throw new HttpError(409, "page_changed", { extra: changed });
  }
  throw new Error("a body save touched no row of a page it can read at its base revision");
}

/** Whether an error is a data error (SQLSTATE class 22), which the save answers as a refusal and never as a failure worth trying again (D-261201-99). */
export function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("22");
}
