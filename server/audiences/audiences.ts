import { randomUUID } from "node:crypto";
import { widens, type Audience, type AudienceIds, type SharedAudience } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { storeBytes, type PageDeps } from "../pages/pages.ts";
import { refusedWrite, requireWriter } from "../pages/writer.ts";

/*
 * Every change of a page's audience (docs/design/m4-audiences.md, sections
 * 5.2 and 6, D-261206-11): the one module that writes `pages.audience` and
 * `pages.readers` and the history row beside them, in the same
 * transaction, so no change commits without its row and no path records a
 * departure as a hide. server/audiences/source.test.ts fails any other
 * server file that writes either column or a history row. It runs in one
 * campaign-scope transaction as the app's role, under milestone 3's lock
 * order: the campaign's lock in shared mode and the write right read again
 * under it, then the page's row, then the campaign's `history_bytes` row,
 * which the history trigger takes, then history rows. Nothing here builds
 * an answer: the route reads what it sends back through
 * server/pages/project.ts.
 */

type Actor = { account: string; campaign: string };

/**
 * An audience a DM asks for, with its Players' IDs, and when the asker
 * sends one, the audience they read, which the page must still have
 * (D-261207-7).
 */
export type AudienceChange = { audience: SharedAudience; readers: readonly string[]; from?: AudienceIds | undefined };

/** A change that was made, for the route's log line: the audiences before and after and how many Players the page is shared with now. */
export type Changed = { from: Audience; to: Audience; readers: number };

/** The SQLSTATE of a check, which `hoard_check_readers()` raises as `pages_readers_players` for a list naming anyone but a current Player. */
const CHECK_VIOLATION = "23514";
/** The SQLSTATE `hoard_check_readers()` raises when a membership change holds the campaign's lock (D-261207-2). */
const LOCK_NOT_AVAILABLE = "55P03";

/** Whether two audiences are one, each with its readers sorted and listed once. */
function sameAudience(a: AudienceIds, b: AudienceIds): boolean {
  return a.kind === b.kind && a.readers.join() === b.readers.join();
}

/** Sorted, each once, as `pages.readers` keeps them and the database's check reads them. */
export function readerList(ids: readonly string[]): string[] {
  return [...new Set(ids.map((id) => id.toLowerCase()))].sort();
}

/**
 * Changes a page's audience (section 5.2), in this order:
 *
 * 1. `requireWriter()`: a member who writes, the campaign's lock in shared
 *    mode, and the role and the archive read again under it.
 * 2. The page's row `for no key update` under W, so two changes to one page,
 *    and a change and a body save, serialize on it (section 6, rule 2). A
 *    page the actor reads but does not write answers `403 read_only`, and
 *    one they cannot read `404 not_found` (`refusedWrite()`). A page in the
 *    trash is changed too, so a DM can hide a page before restoring it.
 * 3. An only-me page answers `400 invalid_body`: its audience is its
 *    owner's until milestone 6. When the request says which audience its
 *    asker read, a page whose audience is no longer that one answers `409
 *    audience_changed`, so a change built on a stale read, such as **Share
 *    again** from a list another DM has changed since, never shares a page
 *    again with someone just hidden from it (D-261207-7). It is decided
 *    under the page's lock, and only for a writer of the page, so no one
 *    learns an audience they could not read.
 * 4. Each reader must be a current Player of the campaign, or the change
 *    answers `409 readers_changed` with the IDs that are not. A membership
 *    change takes the campaign's lock exclusively, so none can land between
 *    this check and the commit, and one that waited for the lock to leave
 *    takes the account out of the list through `hoard_forget_reader()`.
 * 5. The audience the page has already answers with no write and no
 *    history row, so the same request sent twice records one change.
 * 6. A widening meets the free-disk stop. A narrowing never does, since
 *    history has an allowance of its own that its trigger keeps
 *    (D-261206-44), so hiding a page always works.
 * 7. The update, the history row numbered one past the page's highest
 *    under the page's lock (OPUS-30), whose trigger keeps the page's newest
 *    500 changes and the campaign's 32 MiB, and `storeBytes()`. Neither
 *    `updated_at` nor `body_rev` moves, since sharing changes nothing a
 *    reader reads in the page.
 *
 * Returns the change made, or null when the page already had that audience.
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
  const readers = to.audience === "chosen" ? readerList(to.readers) : [];
  const from: AudienceIds = { kind: page.audience, readers: readerList(page.readers) };
  if (to.from !== undefined && !sameAudience(from, { kind: to.from.kind, readers: readerList(to.from.readers) })) throw new HttpError(409, "audience_changed");
  const next: AudienceIds = { kind: to.audience, readers };
  await requirePlayers(tx, actor.campaign, readers);
  if (sameAudience(from, next)) return null;
  if (widens(from, next) && !(await deps.disk.free())) throw new HttpError(507, "storage_full");
  try {
    const moved = await tx.query("update pages set audience = $3, readers = $4 where campaign_id = $1 and id = $2", [actor.campaign, pageId, next.kind, readers]);
    if (moved.rowCount !== 1) throw new Error("a page held by its audience change was not updated");
  } catch (err) {
    // The database holds the same rule for any path that skips the check above (D-261207-2). Under this route's
    // lock it cannot refuse a list the check passed, so whatever it names is one the request added.
    if (isRefusedList(err)) throw new HttpError(409, "readers_changed", { extra: { ids: readers.filter((r) => !from.readers.includes(r)) } });
    throw err;
  }
  const { rows: top } = await tx.query<{ seq: number }>("select coalesce(max(r.seq), 0) + 1 as seq from reveals r where r.campaign_id = $1 and r.page_id = $2", [actor.campaign, pageId]);
  await tx.query(
    `insert into reveals (campaign_id, page_id, id, item, from_audience, from_readers, to_audience, to_readers, by_id, seq)
     values ($1, $2, $3, 'page', $4, $5, $6, $7, $8, $9)`,
    [actor.campaign, pageId, randomUUID(), from.kind, from.readers, next.kind, next.readers, actor.account, top[0]?.seq ?? 1],
  );
  await storeBytes(tx, deps, actor.campaign, { id: pageId, ownerId: page.owner_id, textBytes: page.text_bytes });
  return { from: from.kind, to: next.kind, readers: readers.length };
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

function isRefusedList(err: unknown): boolean {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  return e?.code === CHECK_VIOLATION && e.constraint === "pages_readers_players";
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
