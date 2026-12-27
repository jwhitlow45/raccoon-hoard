import { randomUUID } from "node:crypto";
import { alongItems, widens, type AlongInput, type Audience, type AudienceIds, type RevealItem, type SharedAudience } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { storeBytes, type PageDeps } from "../pages/pages.ts";
import { VALUE_AT } from "../pages/time.ts";
import { refusedWrite, requireWriter } from "../pages/writer.ts";

/*
 * Every change of an audience (docs/design/m4-audiences.md, sections 5.2,
 * 5.12 and 6, D-261206-11): the one module that writes the audience and
 * readers of a page, a secret or a true value, and the history row beside
 * them, in the same transaction, so no change commits without its row and
 * no path records a departure as a hide. server/audiences/source.test.ts
 * fails any other server file that writes those columns or a history row.
 * It runs in one campaign-scope transaction as the app's role, under
 * milestone 3's lock order: the campaign's lock in shared mode and the
 * write right read again under it, then the page's row, then the item's,
 * then the campaign's `history_bytes` row, which the history trigger
 * takes, then history rows. Nothing here builds an answer: the route reads
 * what it sends back through server/pages/project.ts.
 */

type Actor = { account: string; campaign: string };

/**
 * An audience a DM asks for, with its Players' IDs, the item it is for,
 * the page itself when absent, and when the asker sends one, the audience
 * they read, which the item must still have, and which value they read of
 * a real name or a field. A change that shows one of those to more people
 * is refused without both (D-261207-7), and one that shows the page to more
 * people says what goes out with it (`along`, D-261225-17).
 */
export type AudienceChange = { audience: SharedAudience; readers: readonly string[]; from?: AudienceIds | undefined; item?: RevealItem | undefined; valueAt?: string | undefined; along?: AlongInput | undefined };

/** A change that was made, for the route's log line: its item, the audiences before and after and how many Players it is shared with now. */
export type Changed = { item: RevealItem; from: Audience; to: Audience; readers: number };

/** The SQLSTATE of a check, which `hoard_check_readers()` raises as `<table>_readers_players` for a list naming anyone but a current Player. */
const CHECK_VIOLATION = "23514";
/** The SQLSTATE `hoard_check_readers()` raises when a membership change holds the campaign's lock (D-261207-2). */
const LOCK_NOT_AVAILABLE = "55P03";

/** Whether two audiences are one, each with its readers sorted and listed once. */
export function sameAudience(a: AudienceIds, b: AudienceIds): boolean {
  return a.kind === b.kind && a.readers.join() === b.readers.join();
}

/** Sorted, each once, as `pages.readers` keeps them and the database's check reads them. */
export function readerList(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

/**
 * How an item's audience is read under its lock and written, past the
 * page's own: a secret's row by ID, or the true value of the real name or
 * of a field by its part (docs/design/m4-audiences.md, sections 1 and
 * 5.12). Each statement takes the campaign, the page and the item's key.
 */
const ITEM_SQL = {
  secret: {
    lock: "select i.audience, i.readers, i.id, null as value_at from page_secrets i where i.campaign_id = $1 and i.page_id = $2 and i.id = $3 for no key update",
    set: "update page_secrets set audience = $4, readers = $5 where campaign_id = $1 and page_id = $2 and id = $3",
  },
  value: {
    lock: `select i.audience, i.readers, i.id, ${VALUE_AT("i")} as value_at from page_true_values i where i.campaign_id = $1 and i.page_id = $2 and i.part = $3 for no key update`,
    set: "update page_true_values set audience = $4, readers = $5 where campaign_id = $1 and page_id = $2 and part = $3",
  },
} as const;

/** An item's statements and key: a secret's ID, or a true value's part, `title` for the real name. */
function itemRow(item: Exclude<RevealItem, { kind: "page" }>): { sql: (typeof ITEM_SQL)[keyof typeof ITEM_SQL]; key: string } {
  if (item.kind === "secret") return { sql: ITEM_SQL.secret, key: item.id };
  return { sql: ITEM_SQL.value, key: item.kind === "title" ? "title" : item.key };
}

/**
 * Changes the audience of a page or of one of its items (sections 5.2 and
 * 5.12), in this order:
 *
 * 1. `requireWriter()`: a member who writes, the campaign's lock in shared
 *    mode, and the role and the archive read again under it.
 * 2. The page's row `for no key update` under W, so two changes to one page
 *    or its items, and a change and a body save, serialize on it (section
 *    6, rule 2). A page the actor reads but does not write answers `403
 *    read_only`, and one they cannot read `404 not_found`
 *    (`refusedWrite()`). A page in the trash is changed too, so a DM can
 *    hide a page before restoring it.
 * 3. An only-me page answers `400 invalid_body`: its audience is its
 *    owner's until milestone 6, and it holds no item. An item's own row is
 *    then locked, after the page's, as a save locks them (section 6, rule
 *    2): a secret, or the true value of the real name or a field. One the
 *    page no longer holds answers `409 audience_changed` to a request that
 *    says what it read, since the screen that sent it is older than the
 *    page, and `404 not_found` otherwise.
 * 4. The stored audience is read through the campaign's current Players
 *    (`shownAudience()`), as every answer shows it, so a name a leave's
 *    cleanup has not reached yet neither fails the comparison below nor
 *    goes into history, where no cleanup finds it (D-261223-44, rule 10).
 *    When the request says which audience its asker read, an item whose
 *    audience is no longer that one answers `409 audience_changed`, so a
 *    change built on a stale read, such as **Share again** from a list
 *    another DM has changed since or a secret's label drawn
 *    before another DM hid it, never shares an item again with someone
 *    just hidden from it (D-261207-7). It is decided under the page's
 *    lock, and only for a writer of the page, so no one learns an
 *    audience they could not read. A real name or a field's value that the
 *    change shows to more people must also still be the one the request
 *    says its screen showed, or the change answers the same: another DM may
 *    have written another since, or the same DM right under **Undo**, and
 *    the audience alone would match (D-261207-7). A request that leaves out
 *    either answers the same too, since nobody could tell what it was made
 *    on. A change that only hides it needs neither and is made whatever is
 *    stored, so hiding always works. A page shown to more people takes
 *    its secrets, its real name and its values with it, each for whom it
 *    is set, so it answers the same where more goes out than the request
 *    says its screen showed (`moreGoesOut()`, D-261225-17).
 * 5. Each reader must be a current Player of the campaign, or the change
 *    answers `409 readers_changed` with the IDs that are not. A membership
 *    change takes the campaign's lock exclusively, so none can land
 *    between this check and the commit, and one that waited for the lock
 *    to leave takes the account out of the list through
 *    `hoard_clean_readers()`, perhaps in a later batch.
 * 6. The audience the item has already answers with no write and no
 *    history row, so the same request sent twice records one change.
 * 7. A widening meets the free-disk stop. A narrowing never does, since
 *    history has an allowance of its own that its trigger keeps
 *    (D-261206-44), so hiding a page or an item always works.
 * 8. The update, the history row with its item, numbered one past the
 *    page's highest under the page's lock (OPUS-30), whose trigger keeps
 *    the page's newest 500 changes and the campaign's 32 MiB, and for a
 *    page `storeBytes()`. No content time moves, the page's, a secret's
 *    or a true value's, since an audience changes nothing in what a reader
 *    of the item reads (M4-SEC-12), and neither does `body_rev`.
 *
 * Returns the change made, or null when the item already had that audience.
 */
export async function changeAudience(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, to: AudienceChange): Promise<Changed | null> {
  await requireWriter(tx, actor);
  const { rows } = await tx.query<{ audience: Audience; readers: string[]; owner_id: string | null; text_bytes: number }>(
    "select p.audience, p.readers, p.owner_id, p.text_bytes from pages p where p.campaign_id = $1 and p.id = $2 for no key update",
    [actor.campaign, pageId],
  );
  const page = rows[0];
  if (!page) throw await refusedWrite(tx, actor.campaign, pageId);
  if (page.audience === "author") throw new HttpError(400, "invalid_body", { extra: { field: "audience" } });
  const item: RevealItem = to.item ?? { kind: "page" };
  const stored = item.kind === "page" ? { audience: page.audience, readers: page.readers, id: pageId, value_at: null } : await lockItem(tx, actor.campaign, pageId, item);
  if (stored === null) throw to.from !== undefined ? new HttpError(409, "audience_changed") : new HttpError(404, "not_found", { extra: { field: "item" } });
  const readers = to.audience === "chosen" ? readerList(to.readers) : [];
  const from = await shownAudience(tx, actor.campaign, stored);
  if (to.from !== undefined && !sameAudience(from, { kind: to.from.kind, readers: readerList(to.from.readers) })) throw new HttpError(409, "audience_changed");
  const next: AudienceIds = { kind: to.audience, readers };
  const ofValue = item.kind === "title" || item.kind === "field";
  if (ofValue && widens(from, next) && (to.from === undefined || to.valueAt !== stored.value_at)) throw new HttpError(409, "audience_changed");
  if (item.kind === "page" && widens(from, next) && (await moreGoesOut(tx, actor.campaign, pageId, to.along))) throw new HttpError(409, "audience_changed");
  await requirePlayers(tx, actor.campaign, readers);
  if (sameAudience(from, next)) return null;
  if (widens(from, next) && !(await deps.disk.free())) throw new HttpError(507, "storage_full");
  try {
    const moved =
      item.kind === "page"
        ? await tx.query("update pages set audience = $3, readers = $4 where campaign_id = $1 and id = $2", [actor.campaign, pageId, next.kind, readers])
        : await updateItem(tx, actor.campaign, pageId, item, next.kind, readers);
    if (moved.rowCount !== 1) throw new Error("an item held by its audience change was not updated");
  } catch (err) {
    // The database holds the same rule for any path that skips the check above (D-261207-2). Under this route's
    // lock it cannot refuse a list the check passed, so whatever it names is one the request added.
    if (isRefusedList(err)) throw new HttpError(409, "readers_changed", { extra: { ids: readers.filter((r) => !from.readers.includes(r)) } });
    throw err;
  }
  // A field's change names its value, so the value's history goes with it.
  await recordChange(tx, actor, pageId, item, from, next, item.kind === "field" ? stored.id : null);
  // An item's audience is no part of any link sentence, which its own source's text alone decides, so a reveal or a
  // hide rewrites none and moves no counted byte (docs/design/m4-audiences.md, As built of milestone 4c's commit 4's
  // review fixes).
  if (item.kind === "page") await storeBytes(tx, deps, actor.campaign, { id: pageId, ownerId: page.owner_id, textBytes: page.text_bytes });
  return { item, from: from.kind, to: next.kind, readers: readers.length };
}

/**
 * An audience as its current Players leave it (docs/design/m4-audiences.md,
 * section 2, D-261223-44, rules 4 and 10): the stored list read through the
 * campaign's Players, sorted, and a chosen list with none of them left the
 * DMs', as every answer shows it. A name a leave's cleanup has not reached
 * yet lets nobody read, so the route compares, decides and records what the
 * DM's screen shows. Read under the campaign's lock the route holds, which
 * every membership change takes exclusively.
 */
export async function shownAudience(tx: Queryable, campaignId: string, stored: { audience: Audience; readers: readonly string[] }): Promise<AudienceIds> {
  if (stored.audience !== "chosen") return { kind: stored.audience, readers: [] };
  const readers = await currentPlayers(tx, campaignId, stored.readers);
  return readers.length === 0 ? DMS_ALONE : { kind: "chosen", readers };
}

/**
 * Whether a page held by its change of audience would take more to its new
 * readers than its asker's screen showed (D-261225-17): a secret, the real
 * name or a value set for somebody the screen did not show it was set for,
 * or a real name or a value that is another by now. So is the real name
 * once its alias is gone, since the page's title is then that name. One
 * that is set for fewer by now, or gone, is nothing more. The page's text,
 * a secret's and the values everyone who reads the page reads are not
 * asked about: they change after a share too, and another DM may be typing
 * one right now.
 */
async function moreGoesOut(tx: Queryable, campaignId: string, pageId: string, along: AlongInput | undefined): Promise<boolean> {
  const { rows } = await tx.query<{ key: string; audience: SharedAudience; readers: string[]; value_at: string | null }>(
    `select 'secret/' || s.id as key, s.audience, s.readers, null as value_at from page_secrets s where s.campaign_id = $1 and s.page_id = $2
      union all
     select case when v.part = 'title' then 'title' else 'field/' || v.part end, v.audience, v.readers, ${VALUE_AT("v")} from page_true_values v where v.campaign_id = $1 and v.page_id = $2`,
    [campaignId, pageId],
  );
  const shown = new Map((along === undefined ? [] : alongItems(along)).map((a) => [a.item.kind === "secret" ? `secret/${a.item.id}` : a.item.kind === "field" ? `field/${a.item.key}` : a.item.kind, a]));
  if (shown.has("title") && !rows.some((row) => row.key === "title")) return true;
  const players = new Set(await currentPlayers(tx, campaignId, [...new Set(rows.flatMap((row) => row.readers))]));
  return rows.some((row) => {
    const readers = readerList(row.readers.filter((id) => players.has(id)));
    if (row.audience === "dms" || (row.audience === "chosen" && readers.length === 0)) return false;
    const saw = shown.get(row.key);
    return saw === undefined || widens(saw.from, { kind: row.audience, readers }) || (row.value_at !== null && saw.valueAt !== row.value_at);
  });
}

/** Which of these IDs are the campaign's Players now, sorted, each once. */
async function currentPlayers(tx: Queryable, campaignId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await tx.query<{ account_id: string }>("select m.account_id from campaign_members m where m.campaign_id = $1 and m.role = 'player' and m.account_id = any($2::uuid[])", [campaignId, ids]);
  return readerList(rows.map((r) => r.account_id));
}

/** An item's stored audience and ID, and which value a real name or a field holds, its row locked after its page's, or null when the page no longer holds it. */
async function lockItem(tx: Queryable, campaignId: string, pageId: string, item: Exclude<RevealItem, { kind: "page" }>): Promise<{ audience: Audience; readers: string[]; id: string; value_at: string | null } | null> {
  const row = itemRow(item);
  const { rows } = await tx.query<{ audience: Audience; readers: string[]; id: string; value_at: string | null }>(row.sql.lock, [campaignId, pageId, row.key]);
  return rows[0] ?? null;
}

/** Writes an item's audience and readers, and nothing else of it, so neither its value nor its time moves. */
async function updateItem(tx: Queryable, campaignId: string, pageId: string, item: Exclude<RevealItem, { kind: "page" }>, audience: Audience, readers: readonly string[]): Promise<{ rowCount: number | null }> {
  const row = itemRow(item);
  return tx.query(row.sql.set, [campaignId, pageId, row.key, audience, readers]);
}

/**
 * Records a change of audience in the page's history, numbered one past
 * its highest under the page's row lock, which the caller holds (section
 * 6, rule 6, OPUS-30): its item, with the secret's ID or the field's key,
 * and for a field the ID of its value, whose deletion takes the row with
 * it (docs/design/m4-audiences.md, As built of milestone 4c's commit 4's
 * review fixes), and the audiences before and after. The history trigger
 * then locks the campaign's `history_bytes` row after the page's and
 * trims. The alias's steps record the real name's change through this too
 * (section 5.10).
 */
export async function recordChange(tx: Queryable, actor: Actor, pageId: string, item: RevealItem, from: AudienceIds, to: AudienceIds, valueId: string | null = null): Promise<void> {
  const { rows: top } = await tx.query<{ seq: number }>("select coalesce(max(r.seq), 0) + 1 as seq from reveals r where r.campaign_id = $1 and r.page_id = $2", [actor.campaign, pageId]);
  await tx.query(
    `insert into reveals (campaign_id, page_id, id, item, secret_id, field_key, value_id, from_audience, from_readers, to_audience, to_readers, by_id, seq)
     values ($1, $2, $3, $4, $5, $6, $13, $7, $8, $9, $10, $11, $12)`,
    [
      actor.campaign,
      pageId,
      randomUUID(),
      item.kind,
      item.kind === "secret" ? item.id : null,
      item.kind === "field" ? item.key : null,
      from.kind,
      readerList(from.readers),
      to.kind,
      readerList(to.readers),
      actor.account,
      top[0]?.seq ?? 1,
      valueId,
    ],
  );
}

/** Every reader of a page reads a part with no narrower value, which an item's audience writes as the party's (section 1). */
const EVERY_READER: AudienceIds = { kind: "party", readers: [] };
const DMS_ALONE: AudienceIds = { kind: "dms", readers: [] };

/**
 * Whether anyone but the DMs reads the page: its audience under the row
 * lock the caller holds, as its current Players leave it, so a chosen list
 * that names only somebody whose cleanup has not reached it reads as the
 * DMs' (rule 10, LEAVE-SOL-03). A name only the DMs read changes no one's
 * access.
 */
async function readBeyondDms(tx: Queryable, campaignId: string, pageId: string): Promise<boolean> {
  const { rows } = await tx.query<{ audience: Audience; readers: string[] }>("select p.audience, p.readers from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  return rows[0] !== undefined && (await shownAudience(tx, campaignId, rows[0])).kind !== "dms";
}

/**
 * Records **Use an alias** as the change it makes to the real name
 * (docs/design/m4-audiences.md, sections 5.10 and 5.12): every reader of
 * the page read the title, and now only the DMs read it, so it is hidden
 * again from them, and **Who knows what** says they may remember it. It
 * records nothing on a page only the DMs read, whose name no one else
 * read. The caller holds the page's row lock and has just made the real
 * name.
 */
export async function realNameHidden(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  if (await readBeyondDms(tx, actor.campaign, pageId)) await recordChange(tx, actor, pageId, { kind: "title" }, EVERY_READER, DMS_ALONE);
}

/**
 * Records **Remove alias** as a reveal of the real name to every reader of
 * the page, with its history row (section 5.10), from the audience it had,
 * read here before the caller deletes it. A real name every reader already
 * read changes nothing, and neither does one on a page only the DMs read.
 * The caller holds the page's row lock.
 */
export async function realNameRevealed(tx: Queryable, actor: Actor, pageId: string): Promise<void> {
  const { rows } = await tx.query<{ audience: Audience; readers: string[] }>(
    "select v.audience, v.readers from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = 'title' for no key update",
    [actor.campaign, pageId],
  );
  const real = rows[0];
  if (real === undefined || real.audience === "party" || !(await readBeyondDms(tx, actor.campaign, pageId))) return;
  await recordChange(tx, actor, pageId, { kind: "title" }, await shownAudience(tx, actor.campaign, real), EVERY_READER);
}

/**
 * Who read the secrets a save deletes, so each of them sees the page
 * changed and no one else does (docs/design/m4-audiences.md, section 5.3,
 * M4C2-SEC-05): `party` when the party read one, which every reader of the
 * page did, and otherwise the Players a secret shared by name was read by,
 * those of its readers who read the page now. The DMs read every one.
 * Read under the page's row lock before the secrets go, or null when the
 * page stores none of them.
 */
export type DeletionStamps = { party: boolean; readers: string[] };

export async function deletionStamps(tx: Queryable, campaignId: string, pageId: string, ids: readonly string[]): Promise<DeletionStamps | null> {
  if (ids.length === 0) return null;
  const { rows } = await tx.query<{ audience: Audience; readers: string[] }>("select s.audience, s.readers from page_secrets s where s.campaign_id = $1 and s.page_id = $2 and s.id = any($3::uuid[])", [
    campaignId,
    pageId,
    ids,
  ]);
  return stampsOf(tx, campaignId, pageId, rows);
}

/**
 * Who read the values only some read that a write deletes, by part, as
 * `deletionStamps()` reads a deleted secret's (docs/design/m4-audiences.md,
 * As built of milestone 4c's commit 4's review fixes, M4C4-OPUS-5): a
 * value revealed to the party touches the page, one shared by name stamps
 * its readers who read the page, and the DMs' row always moves, since
 * Remove deletes the value its readers read. Read under
 * the page's row lock before the values go, or null when the page holds
 * none of them.
 */
export async function valueDeletionStamps(tx: Queryable, campaignId: string, pageId: string, parts: readonly string[]): Promise<DeletionStamps | null> {
  if (parts.length === 0) return null;
  const { rows } = await tx.query<{ audience: Audience; readers: string[] }>("select v.audience, v.readers from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = any($3::text[])", [
    campaignId,
    pageId,
    parts,
  ]);
  return stampsOf(tx, campaignId, pageId, rows);
}

/**
 * The stamps for deleted items of these audiences, as the page's audience
 * lets their readers read them now, or null for none. Only current Players
 * get one: a name a leave's cleanup has not reached yet reads nothing, and
 * a stamp the cleanup has passed would stay (D-261223-44, rule 7).
 */
async function stampsOf(tx: Queryable, campaignId: string, pageId: string, rows: ReadonlyArray<{ audience: Audience; readers: string[] }>): Promise<DeletionStamps | null> {
  if (rows.length === 0) return null;
  const { rows: pages } = await tx.query<{ audience: Audience; readers: string[] }>("select p.audience, p.readers from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  const page = pages[0];
  const readsPage = (id: string) => page !== undefined && (page.audience === "party" || (page.audience === "chosen" && page.readers.includes(id)));
  const readers = await currentPlayers(tx, campaignId, rows.flatMap((r) => (r.audience === "chosen" ? r.readers : [])).filter(readsPage));
  return { party: rows.some((r) => r.audience === "party"), readers };
}

/**
 * Keeps the stamps of a write's deletions (M4C2-SEC-05, M4C4-OPUS-5): the
 * DMs' row and each Player's, moved to the write's content time `at`
 * (server/pages/time.ts), and the page's own time when the party read a
 * deleted item. A stamp counts 64 bytes of its page, which the write
 * counts after this (`hoard_page_bytes()`). Answers how many rows it
 * added, a row it only moved not counted, so the write's budget can leave
 * them out: no deletion is refused for its own stamps (the owner's
 * decision, B4-FABLE-15). Every statement in the `with` reads the stamps
 * as they were before it, so `had` holds no row it adds. Neither a stamp
 * nor the page's time moves back, since a room's store writes its edit's
 * time, which a write between can pass (STORE-OPUS-13).
 */
export async function writeDeletionStamps(tx: Queryable, campaignId: string, pageId: string, stamps: DeletionStamps, at: string): Promise<number> {
  const { rows } = await tx.query<{ added: number }>(
    `with had as (select s.reader from secret_stamps s where s.campaign_id = $1 and s.page_id = $2),
          put as (insert into secret_stamps (campaign_id, page_id, reader, stamped_at) select $1, $2, r, $4::timestamptz from unnest(array[null]::uuid[] || $3::uuid[]) as r
                  on conflict on constraint secret_stamps_key do update set stamped_at = greatest(secret_stamps.stamped_at, excluded.stamped_at)
                  returning reader)
     select count(*)::int as added from put where not exists (select 1 from had where had.reader is not distinct from put.reader)`,
    [campaignId, pageId, stamps.readers, at],
  );
  if (stamps.party) await tx.query("update pages set updated_at = greatest(updated_at, $3::timestamptz) where campaign_id = $1 and id = $2", [campaignId, pageId, at]);
  return rows[0]?.added ?? 0;
}

/**
 * That every ID is a current Player of the campaign, read under the
 * campaign's lock the route holds, or `409 readers_changed` naming those
 * that are not, which the DM reads in Members. Every ID is the request's
 * own, so the answer tells its asker nothing they did not send.
 */
async function requirePlayers(tx: Queryable, campaignId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { rows } = await tx.query<{ account_id: string }>("select m.account_id from campaign_members m where m.campaign_id = $1 and m.role = 'player' and m.account_id = any($2::uuid[])", [campaignId, ids]);
  const players = new Set(rows.map((r) => r.account_id));
  const not = ids.filter((id) => !players.has(id));
  if (not.length > 0) throw new HttpError(409, "readers_changed", { extra: { ids: not } });
}

/** Whether an error is `hoard_check_readers()` refusing a list, on a page, a secret or a true value alike. */
function isRefusedList(err: unknown): boolean {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  return e?.code === CHECK_VIOLATION && ["pages_readers_players", "page_secrets_readers_players", "page_true_values_readers_players"].includes(String(e.constraint));
}

/** Whether an error is `hoard_check_readers()` meeting a membership change that holds the campaign's lock. */
export function isLockedOut(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === LOCK_NOT_AVAILABLE;
}

/**
 * Runs an audience change's transaction, and once more when the reader
 * check met a membership change holding the campaign's lock, which a
 * second meeting answers `429 busy` (D-261207-2). The route holds that lock
 * in shared mode before the check tries it, and a backend that holds a lock
 * is granted the same mode again at once, so no path through the route
 * meets it: this keeps the answer a retry rather than a failure should the
 * order ever change.
 */
export async function retryIfLockedOut<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    if (!isLockedOut(err)) throw err;
    try {
      return await attempt();
    } catch (again) {
      if (isLockedOut(again)) throw new HttpError(429, "busy", { retryAfter: 2 });
      throw again;
    }
  }
}
