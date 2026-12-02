import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { EMPTY_BODY, fieldValue, keptFields, nameKeys, type Audience, type NewPageInput, type PageCap, type PropertiesInput } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, type PageType } from "#shared/pageTypes.ts";
import { enforceNamed, HttpError } from "../auth/http.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import type { Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";
import type { FreeDisk } from "../disk.ts";
import { lockWriter, requireWriter, writerRole, type WriterRole } from "./writer.ts";

/*
 * Making pages and changing their properties and type
 * (docs/design/m3-pages.md, sections 5.2, 5.3, 6 and 7). Each runs in one
 * campaign-scope transaction as the app's role, takes the campaign's lock
 * in shared mode before any page lock and reads the write right again
 * under it, checks that each statement touched the rows it expected, and
 * ends by storing the page's counted bytes and checking its audience's
 * byte budget. Nothing here builds an answer: the routes read what they
 * send back through server/pages/project.ts.
 */

/** What the page mutations read of the server. */
export type PageDeps = {
  limits: SlowLimits;
  config: Pick<Config, "PAGES_PER_CAMPAIGN" | "PAGES_PER_PLAYER" | "NEW_PAGES_PER_DAY" | "PAGE_BYTES_DMS" | "PAGE_BYTES_PER_PLAYER">;
  disk: FreeDisk;
};

type Actor = { account: string; campaign: string };

const DAY = 24 * 3_600;

/** The SQLSTATE of a foreign key that names a row that is gone. */
const FOREIGN_KEY = "23503";

/** A page's audience from its maker's role: a DM's pages are every DM's, a Player's their own (section 5.1, D-261202-1). */
export function audienceOf(role: WriterRole): Audience {
  return role === "dm" ? "dms" : "author";
}

/**
 * The account's daily budget of new pages for one audience (section 7,
 * D-261202-25): DM pages and only-me pages each have their own, so a
 * refusal never counts pages of the other audience.
 */
export function newPagesKey(audience: Audience, accountId: string): string {
  return `pages:new:${audience === "dms" ? "dms" : "only-me"}:${accountId}`;
}

/**
 * The actor's role changed between the read before the campaign's lock and
 * the read under it, so the daily budget taken was the other audience's.
 * The transaction rolls back and the creation runs once more
 * (`retryIfRoleMoved()`), its budget then taken under the new role.
 */
export class RoleMoved extends Error {
  constructor() {
    super("the actor's role changed while a page was being made");
    this.name = "RoleMoved";
  }
}

/** Runs a creation's transaction, and once more when the role moved under it, which a second move then answers `429 busy`. */
export async function retryIfRoleMoved<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof RoleMoved)) throw err;
    try {
      return await attempt();
    } catch (again) {
      if (again instanceof RoleMoved) throw new HttpError(429, "busy", { retryAfter: 2 });
      throw again;
    }
  }
}

/**
 * Makes a page of the actor's audience (section 5.2), in this order: the
 * write right, the free disk, since a new page always grows its audience's
 * bytes, the daily budget for that audience, the campaign's lock and the
 * role read again, then the cap's lock (`hoard_page_cap_lock()`) and the
 * count under the policies. A DM counts the campaign's DM pages against
 * `PAGES_PER_CAMPAIGN`, and a Player their own only-me pages here against
 * `PAGES_PER_PLAYER`, the trash included either way, so no refusal depends
 * on a page its asker cannot read (D-261202-25). Returns the new page's ID
 * and its audience.
 */
export async function createPage(tx: Queryable, deps: PageDeps, actor: Actor, input: Pick<NewPageInput, "type" | "title">, log: Pick<FastifyBaseLogger, "info">): Promise<{ pageId: string; audience: Audience }> {
  const before = await writerRole(tx, actor);
  if (!(await deps.disk.free())) throw new HttpError(507, "storage_full");
  const audience = audienceOf(before);
  enforceNamed(await deps.limits.reserve(tx, newPagesKey(audience, actor.account), DAY, deps.config.NEW_PAGES_PER_DAY), "pages:new", log, { max: deps.config.NEW_PAGES_PER_DAY });
  const role = await lockWriter(tx, actor);
  if (audienceOf(role) !== audience) throw new RoleMoved();
  const owner = audience === "author" ? actor.account : null;
  await tx.query("select pg_advisory_xact_lock(hoard_page_cap_lock($1::uuid, $2::uuid))", [actor.campaign, owner]);
  // The owner filter must stay whatever R becomes: today a Player reads only their own only-me pages, so the
  // count would agree without it, but once milestone 4 or 6 widens R it alone keeps one owner's cap their own.
  const { rows } = await tx.query<{ n: number }>(
    audience === "dms"
      ? "select count(*)::int as n from pages p where p.campaign_id = $1 and p.audience = 'dms'"
      : "select count(*)::int as n from pages p where p.campaign_id = $1 and p.audience = 'author' and p.owner_id = $2",
    audience === "dms" ? [actor.campaign] : [actor.campaign, actor.account],
  );
  const cap = capOf(audience, deps.config);
  if ((rows[0]?.n ?? 0) >= cap.pages) throw new HttpError(409, "page_limit", { extra: { max: cap.pages, cap: cap.name } });
  const pageId = randomUUID();
  try {
    await tx.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0)`,
      [pageId, actor.campaign, input.type, input.title, nameKeys(input.title), audience, owner, actor.account, JSON.stringify(EMPTY_BODY)],
    );
  } catch (err) {
    // An account deleted since its session was read fails the insert's foreign key, as milestone 2's creation does (section 6, rule 5).
    if ((err as { code?: unknown }).code === FOREIGN_KEY) throw new HttpError(401, "no_session");
    throw err;
  }
  await storeBytes(tx, deps, actor.campaign, { id: pageId, audience, ownerId: owner, textBytes: 0 });
  return { pageId, audience };
}

/** The cap a new page of this audience counts against, and its name in the refusal. */
function capOf(audience: Audience, config: PageDeps["config"]): { pages: number; bytes: number; name: PageCap } {
  return audience === "dms"
    ? { pages: config.PAGES_PER_CAMPAIGN, bytes: config.PAGE_BYTES_DMS, name: "campaign" }
    : { pages: config.PAGES_PER_PLAYER, bytes: config.PAGE_BYTES_PER_PLAYER, name: "player" };
}

/** What a write reads of its page under the row's lock. Never its text: answers come from project.ts. */
export type LockedPage = { id: string; type: PageType; audience: Audience; ownerId: string | null; textBytes: number; trashed: boolean };

/**
 * The page, read `for no key update` under W, so two changes to one page
 * serialize on its row while a link's foreign key check, which takes
 * `for key share`, never waits on them (section 6, rule 4). The write
 * right was read under the campaign's lock first, so a row missing here is
 * a page this actor cannot read, another campaign's, or one gone, all
 * answering `404 not_found`, and a page in the trash answers
 * `409 page_in_trash`.
 */
async function lockPage(tx: Queryable, campaignId: string, pageId: string): Promise<LockedPage> {
  const { rows } = await tx.query<{ id: string; type: PageType; audience: Audience; owner_id: string | null; text_bytes: number; trashed: boolean }>(
    `select p.id, p.type, p.audience, p.owner_id, p.text_bytes, p.trashed_at is not null as trashed
       from pages p where p.campaign_id = $1 and p.id = $2 for no key update`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found");
  if (row.trashed) throw new HttpError(409, "page_in_trash");
  return { id: row.id, type: row.type, audience: row.audience, ownerId: row.owner_id, textBytes: row.text_bytes, trashed: row.trashed };
}

/** A page's stored fields, `{key: value}`, for the changes that decide on them. */
async function storedFields(tx: Queryable, campaignId: string, pageId: string): Promise<Map<string, unknown>> {
  const { rows } = await tx.query<{ key: string; value: unknown }>("select f.key, f.value from page_fields f where f.campaign_id = $1 and f.page_id = $2", [campaignId, pageId]);
  return new Map(rows.map((r) => [r.key, r.value]));
}

/**
 * Ends every write of a page (section 7): stores its counted bytes,
 * `hoard_page_bytes()` under the policies, which the trigger on `pages`
 * adds to its audience's `page_bytes` row, then reads that row. A write
 * that made the page larger and left its audience past its budget rolls
 * back with `409 page_space`, so a write that shrinks a page always passes
 * and the refusal counts only the asker's own audience (D-261202-29).
 */
export async function storeBytes(tx: Queryable, deps: PageDeps, campaignId: string, page: Pick<LockedPage, "id" | "audience" | "ownerId" | "textBytes">): Promise<void> {
  const stored = await tx.query<{ text_bytes: number }>("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1 and id = $2 returning text_bytes", [campaignId, page.id]);
  const after = stored.rows[0]?.text_bytes;
  // The page is this transaction's own or held under its row's lock, so the update touches it.
  if (stored.rowCount !== 1 || after === undefined) throw new Error("a page held by its write was not updated");
  if (after <= page.textBytes) return;
  const { rows } = await tx.query<{ bytes: string }>("select b.bytes from page_bytes b where b.campaign_id = $1 and b.owner_id is not distinct from $2", [campaignId, page.ownerId]);
  const cap = capOf(page.audience, deps.config);
  if (Number(rows[0]?.bytes ?? 0) > cap.bytes) throw new HttpError(409, "page_space", { extra: { max: cap.bytes, cap: cap.name } });
}

/** A field's stored value and the keys its row matches by: Other names' alone, from each name (section 1, Keys for matching). */
type FieldWrite = { key: string; value: unknown; matchKeys: string[] | null } | { key: string; value: null };

/**
 * A properties change checked against the page's type (section 5.3): each
 * key must be a field of the type with a value its kind takes, or the
 * request answers `400 invalid_body` naming it. A field whose key the type
 * no longer has, sent from an older screen, is refused the same way.
 * Pages fields come with links in a later commit, so their keys are
 * refused here.
 */
function checkedWrites(type: PageType, input: Pick<PropertiesInput, "otherNames" | "fields">): FieldWrite[] {
  const writes: FieldWrite[] = [];
  for (const [key, value] of Object.entries(input.fields ?? {})) {
    const field = fieldOf(type, key);
    if (field === undefined || field.kind === "names" || field.kind === "pages") throw new HttpError(400, "invalid_body", { extra: { field: `fields.${key}` } });
    if (value === null) {
      writes.push({ key, value: null });
      continue;
    }
    const stored = fieldValue(field, value);
    if (stored === undefined) throw new HttpError(400, "invalid_body", { extra: { field: `fields.${key}` } });
    writes.push({ key, value: stored, matchKeys: null });
  }
  if (input.otherNames !== undefined) {
    const field = fieldOf(type, OTHER_NAMES);
    if (field === undefined) throw new Error("every type has Other names");
    if (input.otherNames.length === 0) {
      writes.push({ key: OTHER_NAMES, value: null });
    } else {
      const names = fieldValue(field, input.otherNames);
      if (!Array.isArray(names)) throw new HttpError(400, "invalid_body", { extra: { field: "otherNames" } });
      const keys = [...new Set((names as string[]).flatMap((n) => nameKeys(n)))];
      writes.push({ key: OTHER_NAMES, value: names, matchKeys: keys });
    }
  }
  return writes;
}

/**
 * The bytes a page would count after its field writes, by
 * `hoard_page_bytes()`'s rule, in one read: what it counts now, less the
 * values it replaces or deletes, plus the new ones as jsonb writes them.
 * The free-disk stop reads it (section 7, M3-ASTRA-13). Pages fields,
 * whose link rows count too, are not written by this commit.
 */
async function bytesAfter(tx: Queryable, campaignId: string, page: LockedPage, writes: readonly FieldWrite[]): Promise<number> {
  const keys = writes.map((w) => w.key);
  const values = writes.flatMap((w) => (w.value === null ? [] : [w.value]));
  const { rows } = await tx.query<{ would: string }>(
    `select ($3::bigint
             - coalesce((select sum(octet_length(f.value::text)) from page_fields f where f.campaign_id = $1 and f.page_id = $2 and f.key = any($4::text[])), 0)
             + coalesce((select sum(octet_length(v::text)) from jsonb_array_elements($5::jsonb) v), 0))::text as would`,
    [campaignId, page.id, page.textBytes, keys, JSON.stringify(values)],
  );
  return Number(rows[0]?.would ?? 0);
}

/**
 * Changes a page's title, Other names and fields, last write winning
 * (section 5.3): `requireWriter()` and the campaign's lock first, then the
 * page's row, the checks against its type, and the free-disk stop when the
 * disk is short and the change would grow the page. A value of null
 * deletes its field with its links. When anything changed, `updated_at`
 * rises and the counted bytes are stored again. Whether anything changed.
 */
export async function setProperties(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, input: PropertiesInput): Promise<boolean> {
  await requireWriter(tx, actor);
  const page = await lockPage(tx, actor.campaign, pageId);
  const writes = checkedWrites(page.type, input);
  const stored = await storedFields(tx, actor.campaign, page.id);
  const changes = writes.filter((w) => JSON.stringify(stored.get(w.key) ?? null) !== JSON.stringify(w.value));
  if (changes.length > 0 && !(await deps.disk.free()) && (await bytesAfter(tx, actor.campaign, page, changes)) > page.textBytes) {
    throw new HttpError(507, "storage_full");
  }
  let changed = false;
  if (input.title !== undefined) {
    const renamed = await tx.query("update pages set title = $3, title_keys = $4 where campaign_id = $1 and id = $2 and title is distinct from $3", [actor.campaign, page.id, input.title, nameKeys(input.title)]);
    changed = (renamed.rowCount ?? 0) > 0;
  }
  const gone = changes.filter((w) => w.value === null).map((w) => w.key);
  if (gone.length > 0) await deleteFields(tx, actor.campaign, page.id, gone);
  for (const write of changes) {
    if (write.value === null) continue;
    const put = await tx.query(
      `insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, $4, $5)
       on conflict (page_id, key) do update set value = excluded.value, match_keys = excluded.match_keys, updated_at = now()`,
      [actor.campaign, page.id, write.key, JSON.stringify(write.value), "matchKeys" in write ? write.matchKeys : null],
    );
    if (put.rowCount !== 1) throw new Error("a field of a page held by its write was not stored");
  }
  if (!changed && changes.length === 0) return false;
  await touch(tx, actor.campaign, page.id);
  await storeBytes(tx, deps, actor.campaign, page);
  return true;
}

/** Deletes a page's fields by key, with the links each held, which a pages field's handles name. */
async function deleteFields(tx: Queryable, campaignId: string, pageId: string, keys: readonly string[]): Promise<void> {
  await tx.query("delete from page_links where campaign_id = $1 and source_page_id = $2 and source_part = any($3::text[])", [campaignId, pageId, keys]);
  await tx.query("delete from page_fields where campaign_id = $1 and page_id = $2 and key = any($3::text[])", [campaignId, pageId, keys]);
}

/** Raises `updated_at`, the newest change to the page's title, type, fields or body (section 1). */
async function touch(tx: Queryable, campaignId: string, pageId: string): Promise<void> {
  const touched = await tx.query("update pages set updated_at = now() where campaign_id = $1 and id = $2", [campaignId, pageId]);
  if (touched.rowCount !== 1) throw new Error("a page held by its write was not updated");
}

/**
 * **Change type** (section 5.3, D-261202-17): the page keeps each field
 * whose key the new type has with the same kind and a value that fits it,
 * and the rest go with their links. The same type changes nothing. The
 * type it had and the keys it dropped, or null when nothing changed.
 * Dropping fields only shrinks the page, so neither the free-disk stop nor
 * the byte budget can refuse it.
 */
export async function changeType(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, type: PageType): Promise<{ from: PageType; dropped: string[] } | null> {
  await requireWriter(tx, actor);
  const page = await lockPage(tx, actor.campaign, pageId);
  if (page.type === type) return null;
  const stored = await storedFields(tx, actor.campaign, page.id);
  const { dropped } = keptFields(page.type, type, Object.fromEntries(stored));
  if (dropped.length > 0) await deleteFields(tx, actor.campaign, page.id, dropped);
  const moved = await tx.query("update pages set type = $3, updated_at = now() where campaign_id = $1 and id = $2", [actor.campaign, page.id, type]);
  if (moved.rowCount !== 1) throw new Error("a page held by its write was not updated");
  await storeBytes(tx, deps, actor.campaign, page);
  return { from: page.type, dropped };
}
