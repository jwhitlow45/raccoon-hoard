import { createHash, randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { EMPTY_BODY, fieldValue, keptFields, NAMES_HIDE_PER_HOUR, nameKeys, SENTENCES_MAX_BYTES, type MadeAudience, type NewPageInput, type PageCap, type PagesFieldEntry, type PropertiesInput, type RevealItem } from "#shared/pages.ts";
import { fieldOf, OTHER_NAMES, PAGE_TYPES, type Field, type PageType } from "#shared/pageTypes.ts";
import { enforceNamed, HttpError } from "../auth/http.ts";
import type { SlowLimits } from "../auth/ratelimit.ts";
import type { Queryable } from "../auth/tx.ts";
import type { Config } from "../config.ts";
import type { FreeDisk } from "../disk.ts";
import { realNameHidden, realNameRevealed } from "../audiences/audiences.ts";
import { pageRanks } from "../audiences/ranks.ts";
import { moveCover } from "./images.ts";
import { LINK_ROW_BYTES, linkRowsOf, writeNarrowSentences, type LinkRow, type NarrowSentences } from "./links.ts";
import { fieldRowsNaming, keptLinksName, projectNames, projectTargets, storedTruths, writeTitles } from "./project.ts";
import { rewriteLabels } from "./rewrite.ts";
import { chargeItemsAgain, writeSecretSentences, type SecretSentences } from "./secrets.ts";
import { chargeSentences, fieldSentences, marksText, utf8Bytes, type Mark, type Sentence } from "./sentences.ts";
import { lockWriter, refusedWrite, requireWriter, writerRole, type WriterRole } from "./writer.ts";

/*
 * Making pages and changing their properties and type
 * (docs/design/m3-pages.md, sections 5.2, 5.3, 6 and 7). Each runs in one
 * campaign-scope transaction as the app's role, takes the campaign's lock
 * in shared mode before any page lock and reads the write right again
 * under it, checks that each statement touched the rows it expected, and
 * ends by storing the page's counted bytes and checking its writers' byte
 * budget. Nothing here builds an answer: the routes read what they
 * send back through server/pages/project.ts.
 */

/** What the page mutations read of the server. */
export type PageDeps = {
  limits: SlowLimits;
  config: Pick<Config, "PAGES_PER_CAMPAIGN" | "PAGES_PER_PLAYER" | "NEW_PAGES_PER_DAY" | "PAGE_BYTES_DMS" | "PAGE_BYTES_PER_PLAYER">;
  disk: FreeDisk;
};

type Actor = { account: string; campaign: string };

/** The daily budget's window, in seconds. */
export const DAY = 24 * 3_600;

/** The SQLSTATE of a foreign key that names a row that is gone. */
const FOREIGN_KEY = "23503";

/** A page's audience from its maker's role: a DM's pages are every DM's, a Player's their own (section 5.1, D-261202-1). */
export function audienceOf(role: WriterRole): MadeAudience {
  return role === "dm" ? "dms" : "author";
}

/**
 * The account's daily budget of new pages for one audience (section 7,
 * D-261202-25): DM pages and only-me pages each have their own, so a
 * refusal never counts pages of the other audience.
 */
export function newPagesKey(audience: MadeAudience, accountId: string): string {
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
 * write right, the free disk, since a new page always grows its writers'
 * bytes, the daily budget for that audience, the campaign's lock and the
 * role read again, then the cap's lock (`hoard_page_cap_lock()`) and the
 * count under the policies. A DM counts the campaign's DM pages against
 * `PAGES_PER_CAMPAIGN`, and a Player their own only-me pages here against
 * `PAGES_PER_PLAYER`, the trash included either way, so no refusal depends
 * on a page its asker cannot read (D-261202-25). Returns the new page's ID
 * and its audience.
 */
export async function createPage(tx: Queryable, deps: PageDeps, actor: Actor, input: Pick<NewPageInput, "type" | "title">, log: Pick<FastifyBaseLogger, "info">): Promise<{ pageId: string; audience: MadeAudience }> {
  const before = await writerRole(tx, actor);
  if (!(await deps.disk.free())) throw new HttpError(507, "storage_full");
  const audience = audienceOf(before);
  enforceNamed(await deps.limits.reserve(tx, newPagesKey(audience, actor.account), DAY, deps.config.NEW_PAGES_PER_DAY), "pages:new", log, { max: deps.config.NEW_PAGES_PER_DAY });
  const role = await lockWriter(tx, actor);
  if (audienceOf(role) !== audience) throw new RoleMoved();
  const owner = audience === "author" ? actor.account : null;
  await lockCap(tx, actor.campaign, owner);
  await checkCap(tx, deps, actor.campaign, owner);
  const pageId = randomUUID();
  await insertNewPage(tx, actor, { id: pageId, type: input.type, title: input.title, audience, ownerId: owner, body: EMPTY_BODY });
  await storeBytes(tx, deps, actor.campaign, { id: pageId, ownerId: owner, textBytes: 0 });
  return { pageId, audience };
}

/** The cap's lock (`hoard_page_cap_lock()`) for the pages of one owner, or the DMs' for none, held to the transaction's end (section 6, rule 2). */
export async function lockCap(tx: Queryable, campaignId: string, ownerId: string | null): Promise<void> {
  await tx.query("select pg_advisory_xact_lock(hoard_page_cap_lock($1::uuid, $2::uuid))", [campaignId, ownerId]);
}

/**
 * `409 page_limit` when the pages of one owner, or the DMs' for none,
 * already fill their cap, counted under the cap's lock and the policies,
 * the trash included.
 */
export async function checkCap(tx: Queryable, deps: Pick<PageDeps, "config">, campaignId: string, ownerId: string | null): Promise<void> {
  // Each count is by who writes the pages, not by who reads them: R reads the party's pages and those shared
  // with a Player, so the owner filter alone keeps one owner's cap their own, and the DMs' pages count by
  // `owner_id is null`, so a page shared with the party still counts against the DMs' cap
  // (docs/design/m4-audiences.md, D-261206-8).
  const { rows } = await tx.query<{ n: number }>(
    ownerId === null
      ? "select count(*)::int as n from pages p where p.campaign_id = $1 and p.owner_id is null"
      : "select count(*)::int as n from pages p where p.campaign_id = $1 and p.audience = 'author' and p.owner_id = $2",
    ownerId === null ? [campaignId] : [campaignId, ownerId],
  );
  const cap = capOf(ownerId, deps.config);
  if ((rows[0]?.n ?? 0) >= cap.pages) throw new HttpError(409, "page_limit", { extra: { max: cap.pages, cap: cap.name } });
}

/** A new page's row as its maker writes it, before its counted bytes are stored. */
export type NewPageRow = { id: string; type: PageType; title: string; audience: MadeAudience; ownerId: string | null; body: unknown };

/** Inserts a new page made by the actor, with no counted bytes yet, which `storeBytes()` then sets. */
export async function insertNewPage(tx: Queryable, actor: Actor, page: NewPageRow): Promise<void> {
  try {
    await tx.query(
      `insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, created_by, body, text_bytes)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0)`,
      [page.id, actor.campaign, page.type, page.title, nameKeys(page.title), page.audience, page.ownerId, actor.account, JSON.stringify(page.body)],
    );
  } catch (err) {
    // An account deleted since its session was read fails the insert's foreign key, as milestone 2's creation does (section 6, rule 5).
    if ((err as { code?: unknown }).code === FOREIGN_KEY) throw new HttpError(401, "no_session");
    throw err;
  }
}

/**
 * The cap and budget the pages of this owner count against, and their name
 * in the refusal: the DMs' for a page with no owner, whatever its audience,
 * as the trigger on `pages` counts its bytes, and the owner's own for an
 * only-me page (docs/design/m4-audiences.md, D-261206-8).
 */
function capOf(ownerId: string | null, config: PageDeps["config"]): { pages: number; bytes: number; name: PageCap } {
  return ownerId === null
    ? { pages: config.PAGES_PER_CAMPAIGN, bytes: config.PAGE_BYTES_DMS, name: "campaign" }
    : { pages: config.PAGES_PER_PLAYER, bytes: config.PAGE_BYTES_PER_PLAYER, name: "player" };
}

/** What a write reads of its page under the row's lock. Never its text: answers come from project.ts. */
export type LockedPage = { id: string; type: PageType; ownerId: string | null; textBytes: number; trashed: boolean };

/**
 * The page, read `for no key update` under W, so two changes to one page
 * serialize on its row while a link's foreign key check, which takes
 * `for key share`, never waits on them (section 6, rule 4). The write
 * right was read under the campaign's lock first, so a row missing here is
 * a page this actor reads but cannot write, answering `403 read_only`, or
 * one they cannot read, another campaign's or one gone, all answering
 * `404 not_found` (`refusedWrite()`, docs/design/m4-audiences.md, section
 * 2), and a page in the trash answers `409 page_in_trash`.
 */
export async function lockPage(tx: Queryable, campaignId: string, pageId: string): Promise<LockedPage> {
  const { rows } = await tx.query<{ id: string; type: PageType; owner_id: string | null; text_bytes: number; trashed: boolean }>(
    `select p.id, p.type, p.owner_id, p.text_bytes, p.trashed_at is not null as trashed
       from pages p where p.campaign_id = $1 and p.id = $2 for no key update`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) throw await refusedWrite(tx, campaignId, pageId);
  if (row.trashed) throw new HttpError(409, "page_in_trash");
  return { id: row.id, type: row.type, ownerId: row.owner_id, textBytes: row.text_bytes, trashed: row.trashed };
}

/** A page's stored fields, `{key: value}`, for the changes that decide on them. */
async function storedFields(tx: Queryable, campaignId: string, pageId: string): Promise<Map<string, unknown>> {
  const { rows } = await tx.query<{ key: string; value: unknown }>("select f.key, f.value from page_fields f where f.campaign_id = $1 and f.page_id = $2", [campaignId, pageId]);
  return new Map(rows.map((r) => [r.key, r.value]));
}

/**
 * Ends every write of a page (section 7): stores its counted bytes,
 * `hoard_page_bytes()` under the policies, which the trigger on `pages`
 * adds to its writers' `page_bytes` row, then reads that row. A write
 * that made the page larger and left its writers past their budget rolls
 * back with `409 page_space`, so a write that shrinks a page always passes
 * and the refusal counts only the asker's own pages (D-261202-29), the
 * DMs' whatever their audience (docs/design/m4-audiences.md, D-261206-8).
 */
export async function storeBytes(tx: Queryable, deps: PageDeps, campaignId: string, page: Pick<LockedPage, "id" | "ownerId" | "textBytes">, opts: { budget: boolean } = { budget: true }): Promise<void> {
  const stored = await tx.query<{ text_bytes: number }>("update pages set text_bytes = hoard_page_bytes(id) where campaign_id = $1 and id = $2 returning text_bytes", [campaignId, page.id]);
  const after = stored.rows[0]?.text_bytes;
  // The page is this transaction's own or held under its row's lock, so the update touches it.
  if (stored.rowCount !== 1 || after === undefined) throw new Error("a page held by its write was not updated");
  // Hiding a page's own name is never refused (docs/design/m4-audiences.md, section 5.10, OPUS-32).
  if (after <= page.textBytes || !opts.budget) return;
  const { rows } = await tx.query<{ bytes: string }>("select b.bytes from page_bytes b where b.campaign_id = $1 and b.owner_id is not distinct from $2", [campaignId, page.ownerId]);
  const cap = capOf(page.ownerId, deps.config);
  if (Number(rows[0]?.bytes ?? 0) > cap.bytes) throw new HttpError(409, "page_space", { extra: { max: cap.bytes, cap: cap.name } });
}

/**
 * Charges a page's items' link sentences again once an item's audience has
 * moved it among them (docs/design/m4-audiences.md, section 5.12,
 * M4C3-OPUS-11): every item by its new rank against what the page's
 * page-wide rows leave of its 128 KiB (`chargeAgain()`), so a secret
 * revealed to the party is no longer cut for text only the DMs read, and
 * one hidden again no longer cuts a sentence its old readers read. An
 * item that holds no link row moves no other's place, so nothing is read
 * for it. Then the page's counted bytes are stored, refused past its
 * writers' budget only for a widening, so hiding again always passes. The
 * caller holds the page's row lock.
 */
export async function chargeAfterReveal(tx: Queryable, deps: PageDeps, campaignId: string, page: Pick<LockedPage, "id" | "ownerId" | "textBytes">, item: Exclude<RevealItem, { kind: "page" }>, widening: boolean): Promise<void> {
  const rows = await linkRowsOf(tx, campaignId, page.id);
  const holds = (r: LinkRow) => r.detachedAt === null && (item.kind === "secret" ? r.secret === item.id : item.kind === "field" && r.part === item.key && r.value !== null);
  if (!rows.some(holds)) return;
  await chargeAgain(tx, campaignId, page.id, rows);
  await storeBytes(tx, deps, campaignId, page, { budget: widening });
}

/**
 * A pages field's link row after its write, with its sentence: a row the
 * field keeps, by its handle alone, or a new one with its new handle and
 * its target (D-261202-38).
 */
type FieldLink = { kept: true; handle: string; sentence: Sentence; marks: Mark[]; label: string } | { kept: false; handle: string; target: string; sentence: Sentence; marks: Mark[]; label: string };
type NewFieldLink = Extract<FieldLink, { kept: false }>;

/**
 * A field's stored value and the keys its row matches by: Other names'
 * alone, from each name (section 1, Keys for matching). A pages field's
 * write carries the link rows that replace the field's old ones, and
 * `narrow` when it is the field's value only the DMs read, whose rows
 * carry `source_value` (docs/design/m4-audiences.md, section 5.10).
 */
type FieldWrite = { key: string; value: unknown; matchKeys: string[] | null; links?: FieldLink[]; narrow?: boolean } | { key: string; value: null };

/**
 * A pages field as a request names it, its whole list of new pages and
 * kept handles, before any is read: the page-wide value's, or with
 * `narrow` the value only the DMs read, whose rows are its own.
 */
type PagesRequest = { key: string; field: Extract<Field, { kind: "pages" }>; entries: PagesFieldEntry[]; narrow: boolean };

/**
 * The link rows of a pages field's page-wide value, or of its value only
 * the DMs read, as SQL over `l`: each holds the same part, so every query
 * that reads or writes a field's rows names which value's they are
 * (M4C3-OPUS-9). A page holds one true value of each part, so its rows
 * are those with any `source_value`.
 */
const ROWS_OF = (narrow: string) => `(l.source_value is not null) = ${narrow}`;

const newPageIds = (r: PagesRequest): string[] => r.entries.flatMap((e) => ("pageId" in e ? [e.pageId] : []));
const keptHandles = (r: PagesRequest): string[] => r.entries.flatMap((e) => ("link" in e ? [e.link] : []));

/** `400 link_refused` naming a pages field, one answer for every handle or page it cannot take, so none tells which. */
const fieldRefused = (key: string) => new HttpError(400, "link_refused", { extra: { field: `fields.${key}` } });

/**
 * A properties change checked against the page's type (section 5.3): each
 * key must be a field of the type with a value its kind takes, or the
 * request answers `400 invalid_body` naming it. A field whose key the type
 * no longer has, sent from an older screen, is refused the same way. A
 * pages field's pages and kept handles are named here and read after
 * (`pagesWrites()`), past its most or with a page named twice answering
 * `invalid_body`, and with a handle named twice `link_refused`, as any
 * handle the field does not hold does.
 */
function checkedWrites(type: PageType, input: Pick<PropertiesInput, "otherNames" | "fields">): { writes: FieldWrite[]; pages: PagesRequest[] } {
  const writes: FieldWrite[] = [];
  const pages: PagesRequest[] = [];
  for (const [key, value] of Object.entries(input.fields ?? {})) {
    const field = fieldOf(type, key);
    if (field === undefined || field.kind === "names") throw new HttpError(400, "invalid_body", { extra: { field: `fields.${key}` } });
    if (value === null) {
      writes.push({ key, value: null });
      continue;
    }
    if (field.kind === "pages") {
      pages.push(pagesRequest(key, field, value, false));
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
  return { writes, pages };
}

/**
 * A pages field's request checked as a list: at least one entry and the
 * field's most at most, no page named twice, `400 invalid_body`, and no
 * handle kept twice, `link_refused`. `narrow` names the value only the
 * DMs read, under `trueValues`.
 */
function pagesRequest(key: string, field: Extract<Field, { kind: "pages" }>, value: unknown, narrow: boolean): PagesRequest {
  const entries: PagesFieldEntry[] = Array.isArray(value) ? (value as PagesFieldEntry[]) : [];
  const request = { key, field, entries, narrow };
  // `trueValues` takes a list of names too, for Other names, so a pages field's entries are read as objects first.
  const ids = entries.every((e) => typeof e === "object" && e !== null) ? newPageIds(request) : null;
  if (ids === null || entries.length === 0 || entries.length > field.max || new Set(ids).size !== ids.length) {
    throw new HttpError(400, "invalid_body", { extra: { field: `${narrow ? "trueValues" : "fields"}.${key}` } });
  }
  const handles = keptHandles(request);
  if (new Set(handles).size !== handles.length) throw fieldRefused(key);
  return request;
}

/** A stored pages field's text for each handle it holds, `[{link, text}]` as written. */
function storedTexts(value: unknown): Map<string, string> {
  const texts = new Map<string, string>();
  if (!Array.isArray(value)) return texts;
  for (const entry of value) {
    const { link, text } = (entry ?? {}) as { link?: unknown; text?: unknown };
    if (typeof link === "string" && typeof text === "string") texts.set(link, text);
  }
  return texts;
}

/**
 * Each pages field's write (section 5.3, D-261202-38), its whole list in
 * order. A kept handle must be one of this page's same field's rows now,
 * of the same value, the page-wide one or the one only the DMs read,
 * found by its handle, part and value alone (M4C3-OPUS-9), and keeps its
 * row, its target and its stored text with no read of the target, so a
 * link its writer cannot read, one in the trash and a dead one all stay.
 * Every new page must be one its writer can read in this campaign, in the
 * trash or not, of a type the field takes, and not one a kept link names
 * already. Anything else answers `400 link_refused` naming the field, the
 * same for a handle invented, a body's, another field's, another value's,
 * another page's or one gone since, and for a page missing, hidden or
 * another campaign's (section 5.12). A new page gets a new handle with
 * its title as it reads now, or keeps the handle of a row of the same
 * value that names it already, so the same write sent twice leaves the
 * field as the first did. Each row's sentence is the field's label and
 * its texts, "Location: Saltmere". The page-wide values are charged in
 * the type's field order against what the page's 128 KiB of sentences has
 * left beside the other page-wide values' rows and the public body's, and
 * the items' sentences are charged again against what remains, the
 * secrets' and the values only some read, those written and those kept,
 * by their audiences' ranks, widest first, the narrowest cut first
 * (`chargeItemsAgain()`), so a field never loses its sentence to a
 * secret, no sentence is cut for text its reader cannot read, and the
 * page's sentences never pass 128 KiB (docs/design/m4-audiences.md, As
 * built of milestone 4c's commits 2 and 4, M4C3-OPUS-11). A write that
 * leaves the items more room charges them whole again, and one that
 * deletes a pages value, page-wide or only the DMs', is charged so too
 * with no list written, so every narrower sentence cut for room takes it
 * back in the same write (M4C3-SOL-06). `replaced` names the values whose
 * rows the write replaces or deletes, page-wide and narrow apart, and
 * `stored` and `storedTrue` the values as they stand.
 */
async function pagesWrites(
  tx: Queryable,
  campaignId: string,
  page: LockedPage,
  requests: readonly PagesRequest[],
  replaced: { wide: readonly string[]; narrow: readonly string[] },
  stored: ReadonlyMap<string, unknown>,
  storedTrue: ReadonlyMap<string, unknown>,
): Promise<{ writes: FieldWrite[]; secrets: SecretSentences | null; narrow: NarrowSentences | null }> {
  // With no list written, a pages value deleted, page-wide or only the DMs', still frees room, which the narrower rows
  // cut for it take back in this write, never at the next save (M4C3-SOL-06).
  const deletes = [...replaced.wide, ...replaced.narrow].some((key) => fieldOf(page.type, key)?.kind === "pages");
  if (requests.length === 0 && !deletes) return { writes: [], secrets: null, narrow: null };
  const scope = (r: PagesRequest) => `${r.narrow ? "true" : "page"} ${r.key}`;
  const kept = new Map<string, Map<string, string>>();
  /** Each value's rows outside the kept ones that name a page the write names, by page (`fieldRowsNaming()`). */
  const reused = new Map<string, Map<string, string>>();
  for (const r of requests) {
    const handles = keptHandles(r);
    if (handles.length === 0) continue;
    const { rows } = await tx.query<{ id: string; label: string | null }>(
      `select l.id, l.label from page_links l
        where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3 and ${ROWS_OF("$5")} and l.id = any($4::uuid[]) and l.detached_at is null`,
      [campaignId, page.id, r.key, handles, r.narrow],
    );
    const held = new Set(rows.map((row) => row.id));
    const texts = storedTexts((r.narrow ? storedTrue : stored).get(r.key));
    if (handles.some((h) => !held.has(h) || !texts.has(h))) throw fieldRefused(r.key);
    // A kept entry's text is its row's label, the server's own (docs/design/m4-audiences.md, section 5.11, D-261206-46).
    for (const row of rows) if (row.label !== null) texts.set(row.id, row.label);
    kept.set(scope(r), texts);
  }
  const targets = await projectTargets(tx, campaignId, [...new Set(requests.flatMap(newPageIds))]);
  for (const r of requests) {
    const ids = newPageIds(r);
    for (const id of ids) {
      const target = targets.get(id);
      if (target === undefined || !r.field.types.includes(target.type)) throw fieldRefused(r.key);
    }
    if (await keptLinksName(tx, campaignId, page.id, r.key, r.narrow, keptHandles(r), ids)) throw fieldRefused(r.key);
    reused.set(scope(r), await fieldRowsNaming(tx, campaignId, page.id, r.key, r.narrow, keptHandles(r), ids));
  }
  // What every reader of the page reads is charged first: the page-wide fields the write keeps and the public body,
  // then the page-wide values it writes, then the items by their audiences, widest first (M4C3-OPUS-11).
  const { rows } = await tx.query<{ kept: number; replaced: number }>(
    `select coalesce(sum(octet_length(l.sentence)) filter (where not (l.source_part = any($3::text[]))), 0)::int as kept,
            coalesce(sum(octet_length(l.sentence)) filter (where l.source_part = any($3::text[])), 0)::int as replaced
       from page_links l
      where l.campaign_id = $1 and l.source_page_id = $2 and l.source_secret is null and l.source_value is null`,
    [campaignId, page.id, replaced.wide],
  );
  let left = SENTENCES_MAX_BYTES - (rows[0]?.kept ?? 0);
  const leftBefore = left - (rows[0]?.replaced ?? 0);
  const order = PAGE_TYPES[page.type].fields.map((f) => f.key);
  const sorted = [...requests].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  // A row the value holds already for a page it names again keeps its label, as a kept handle does.
  const reusedHandles = [...reused.values()].flatMap((m) => [...m.values()]);
  const reusedLabels = new Map<string, string>();
  if (reusedHandles.length > 0) {
    const { rows: labelled } = await tx.query<{ id: string; label: string | null }>("select l.id, l.label from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.id = any($3::uuid[])", [campaignId, page.id, reusedHandles]);
    for (const row of labelled) if (row.label !== null) reusedLabels.set(row.id, row.label);
  }
  const planned = sorted.map((r) => {
    const again = reused.get(scope(r));
    // A new entry's text is its target's page row title, a page-wide name, which its row keeps as its label.
    const texts = r.entries.map((e) => {
      if ("link" in e) return kept.get(scope(r))!.get(e.link)!;
      const handle = again?.get(e.pageId);
      return (handle === undefined ? undefined : reusedLabels.get(handle)) ?? targets.get(e.pageId)!.title;
    });
    const handles = r.entries.map((e) => ("link" in e ? e.link : (again?.get(e.pageId) ?? randomUUID())));
    return { r, again, texts, handles, found: fieldSentences(r.field.label, texts, handles) };
  });
  const written = (p: (typeof planned)[number], charged: { sentences: readonly Sentence[]; whole: readonly boolean[] }): FieldWrite => {
    const { r, again, texts, handles, found } = p;
    const links = r.entries.map((e, i): FieldLink => {
      const sentence = charged.sentences[i]!;
      const marks = charged.whole[i] ? found[i]!.marks : [];
      const handle = handles[i]!;
      if ("link" in e) return { kept: true, handle, sentence, marks, label: texts[i]! };
      // A page the field names already keeps its row, so the same write twice changes nothing more (B5-OPUS-16).
      return again?.has(e.pageId) ? { kept: true, handle, sentence, marks, label: texts[i]! } : { kept: false, handle, target: e.pageId, sentence, marks, label: texts[i]! };
    });
    return { key: r.key, value: links.map((l, i) => ({ link: l.handle, text: texts[i]! })), matchKeys: null, links, narrow: r.narrow };
  };
  const writes = planned.flatMap((p) => {
    if (p.r.narrow) return [];
    const charged = chargeSentences(p.found, left);
    left = charged.left;
    return [written(p, charged)];
  });
  // The values only some read the write keeps, and those it writes, among the secrets by rank. A value it deletes takes
  // its rows with it. Page-wide rows that shrink or go leave the items more room, which a sentence of theirs cut for it
  // takes back (M4C3-SOL-06).
  const narrowPlanned = planned.filter((p) => p.r.narrow);
  const narrowRows = (await linkRowsOf(tx, campaignId, page.id)).filter((row) => !replaced.narrow.includes(row.part) || narrowPlanned.some((p) => p.r.key === row.part));
  const items = await chargeItemsAgain(tx, campaignId, page.id, left, narrowRows, await pageRanks(tx, campaignId, page.id), { always: left > leftBefore, written: new Map(narrowPlanned.map((p) => [p.r.key, p.found])) });
  for (const p of narrowPlanned) writes.push(written(p, items.written.get(p.r.key)!));
  return { writes, secrets: items.cut, narrow: items.values };
}

/**
 * The bytes a page would count after its field writes, by
 * `hoard_page_bytes()`'s rule, in one read: what it counts now, less the
 * values it replaces or deletes and their link rows, plus the new values
 * as jsonb writes them, the new link rows, and what the secrets' sentences
 * it cuts change by (`secrets`). A value only the DMs read, `truths` and
 * each narrow pages write, counts the same way, its rows with it. The
 * free-disk stop reads it (section 7, M3-ASTRA-13).
 */
async function bytesAfter(tx: Queryable, campaignId: string, page: LockedPage, writes: readonly FieldWrite[], secrets: SecretSentences | null, narrowCut: NarrowSentences | null, truths: readonly TrueWrite[]): Promise<number> {
  const wide = writes.filter((w) => !("narrow" in w && w.narrow === true));
  const narrow = writes.filter((w) => "narrow" in w && w.narrow === true);
  const keys = wide.map((w) => w.key);
  const values = wide.flatMap((w) => (w.value === null ? [] : [w.value]));
  const links =
    writes
      .flatMap((w) => ("links" in w && w.links ? w.links : []))
      .reduce((sum, l) => sum + utf8Bytes(l.sentence.sentence) + LINK_ROW_BYTES + utf8Bytes(marksText(l.marks)) + utf8Bytes(l.label), 0) +
    (secrets?.delta ?? 0) +
    (narrowCut?.delta ?? 0);
  const trueKeys = [...truths.map((t) => t.key), ...narrow.map((w) => w.key)];
  const trueValues = [...truths.flatMap((t) => (t.value === null ? [] : [t.value])), ...narrow.map((w) => w.value)];
  const { rows } = await tx.query<{ would: string }>(
    `select ($3::bigint
             - coalesce((select sum(octet_length(f.value::text)) from page_fields f where f.campaign_id = $1 and f.page_id = $2 and f.key = any($4::text[])), 0)
             - coalesce((select sum(octet_length(l.sentence) + ${LINK_ROW_BYTES} + coalesce(octet_length(l.sentence_marks::text), 0) + coalesce(octet_length(l.label), 0))
                           from page_links l where l.campaign_id = $1 and l.source_page_id = $2
                            and ((l.source_value is null and l.source_part = any($4::text[])) or (l.source_value is not null and l.source_part = any($7::text[])))), 0)
             + coalesce((select sum(octet_length(v::text)) from jsonb_array_elements($5::jsonb) v), 0)
             + $6::bigint
             - coalesce((select sum(octet_length(t.value::text)) from page_true_values t where t.campaign_id = $1 and t.page_id = $2 and t.part = any($7::text[])), 0)
             + coalesce((select sum(octet_length(v::text)) from jsonb_array_elements($8::jsonb) v), 0))::text as would`,
    [campaignId, page.id, page.textBytes, keys, JSON.stringify(values), links, trueKeys, JSON.stringify(trueValues)],
  );
  return Number(rows[0]?.would ?? 0);
}

/** A stored or sent Other names list as a list, none for a field with no row. */
function namesList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === "string") : [];
}

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, i) => name === b[i]);
}

/**
 * M4-NAMES-BASE (docs/design/m4-audiences.md, section 5.8, D-261206-28):
 * a names write says which list it was built on, and the stored list,
 * read under the page's row lock, decides. Equal to the base, nothing
 * changed since, and the sent list is written. Equal to the sent list, a
 * write already stored, as one sent again after its answer was lost, and
 * nothing more is written. Anything else is another writer's change this
 * write never saw, so it answers `409 names_changed` with the stored list,
 * read through project.ts, and the client applies its own edits to it once.
 * Two writes from one base therefore make one write and one refusal
 * (section 6, rule 5). In milestone 4c a true Other names list takes
 * `trueNamesBase` the same way, `part` naming it.
 */
async function checkNamesBase(tx: Queryable, campaignId: string, pageId: string, part: "page" | "true", now: readonly string[], sent: readonly string[], base: readonly string[]): Promise<void> {
  if (sameNames(now, base) || sameNames(now, sent)) return;
  throw new HttpError(409, "names_changed", { extra: { names: await projectNames(tx, campaignId, pageId, part) } });
}

/** A write of a part's value only some of the page's readers read, null deleting it: a field's, or a true Other names list's with its keys. */
type TrueWrite = { key: string; value: unknown; keys: string[] | null };

/**
 * The values only the DMs see that a write sends (docs/design/m4-audiences.md,
 * section 5.10), checked against the page's type as its fields are: each
 * key a field of the type with a value its kind takes, a true Other names
 * list under `other_names`, a pages field's list as `fields` takes one,
 * "a Location only the DMs read", whose links are rows of their own
 * (`pages`), and null deleting one. The title's goes through `alias` and
 * `title`.
 */
function checkedTruths(type: PageType, input: Pick<PropertiesInput, "trueValues">): { truths: TrueWrite[]; pages: PagesRequest[] } {
  const truths: TrueWrite[] = [];
  const pages: PagesRequest[] = [];
  for (const [key, value] of Object.entries(input.trueValues ?? {})) {
    const field = fieldOf(type, key);
    const refused = new HttpError(400, "invalid_body", { extra: { field: `trueValues.${key}` } });
    if (field === undefined) throw refused;
    if (value === null || (field.kind === "names" && Array.isArray(value) && value.length === 0)) {
      truths.push({ key, value: null, keys: null });
      continue;
    }
    if (field.kind === "pages") {
      pages.push(pagesRequest(key, field, value, true));
      continue;
    }
    const stored = fieldValue(field, value);
    if (stored === undefined) throw refused;
    truths.push({ key, value: stored, keys: field.kind === "names" ? [...new Set((stored as string[]).flatMap((n) => nameKeys(n)))] : null });
  }
  return { truths, pages };
}

/**
 * Whether a write hides a name (section 5.11, D-261206-43): it sets or
 * changes an alias, or moves Other names into a list only the DMs read.
 * Such a write rewrites every label that links to the page, so it holds
 * the campaign's lock exclusively and counts against `names:hide`.
 */
function hidesName(input: Pick<PropertiesInput, "alias" | "trueValues">): boolean {
  const trueNames = input.trueValues?.[OTHER_NAMES];
  // An empty list deletes the true one, as null does, and hides nothing (B3-FABLE-13).
  return typeof input.alias === "string" || (Array.isArray(trueNames) && trueNames.length > 0);
}

/**
 * Whether a write may hide a name, before the page is read: `hidesName()`,
 * or a page-wide Other names write, which hides a name when a list only
 * the DMs read stands, since a name it takes off the page-wide list may
 * be one of that list's (M4C3-OPUS-3). `hides()` decides that under the
 * campaign's lock.
 */
export function mayHide(input: Pick<PropertiesInput, "alias" | "trueValues" | "otherNames">): boolean {
  return hidesName(input) || input.otherNames !== undefined;
}

/** Whether the write hides a name, with the page's true Other names read for a page-wide Other names write. */
async function hides(tx: Queryable, actor: Actor, pageId: string, input: PropertiesInput): Promise<boolean> {
  if (hidesName(input)) return true;
  if (input.otherNames === undefined) return false;
  const { rowCount } = await tx.query("select 1 from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = $3", [actor.campaign, pageId, OTHER_NAMES]);
  return rowCount === 1;
}

/**
 * A hide's own lock, one a campaign (M4C3-ASTRA-03, B3-FABLE-5): tried with
 * no wait before the campaign's lock is taken exclusively, so a second hide
 * while one runs answers at once rather than queueing every write of the
 * campaign behind it. A key of its own, never the campaign's lock, which
 * every ordinary write holds shared. An advisory lock, so it holds across
 * server instances.
 */
function hideLock(campaignId: string): string {
  return createHash("sha256").update(`raccoon-hoard hide\0${campaignId}`).digest().readBigInt64BE(0).toString();
}

/**
 * Spends a hide's `names:hide` slot in a short transaction of its own,
 * before the write, so a hide refused later counts too (M4C3-ASTRA-03,
 * B3-FABLE-1). The role is read first, so only a DM spends one, and a
 * write by anyone else takes the shared path, as every other properties
 * write does. Answers whether the write takes the hide path.
 */
export async function spendHide(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, input: PropertiesInput, log: Pick<FastifyBaseLogger, "info">): Promise<boolean> {
  if ((await writerRole(tx, actor)) !== "dm" || !(await hides(tx, actor, pageId, input))) return false;
  enforceNamed(await deps.limits.reserve(tx, `names:hide:${actor.account}`, 3_600, NAMES_HIDE_PER_HOUR), "names:hide", log, { max: NAMES_HIDE_PER_HOUR });
  return true;
}

/** What a properties write did, for its log line: whether anything changed, and an alias set or removed with the sources it rewrote. */
export type PropertiesOutcome = { changed: boolean; alias: { set: true; rewritten: number } | { set: false } | null };

/**
 * Changes a page's title, Other names and fields, the title and fields
 * last write winning (section 5.3): `requireWriter()` and the campaign's
 * lock first, then the page's row, the checks against its type, Other
 * names against their base (`checkNamesBase()`, milestone 4's section
 * 5.8), each pages field's targets under the policies, and the free-disk
 * stop when the disk is short and the change would grow the page. A value of null deletes its field with
 * its links, and a pages field's new value replaces its links. When
 * anything changed, `updated_at` rises and the counted bytes are stored
 * again.
 *
 * Since milestone 4c, on a DM's page (docs/design/m4-audiences.md,
 * section 5.10): `alias` makes the page's title its real name, a true
 * value only the DMs read with its keys, and the alias its page row title,
 * moving its cover to the real name's, or changes an alias that stands,
 * and null gives the page its real name back, moving the cover back first
 * and then deleting the real name, so no write leaves a true cover with no
 * real name. While an alias stands, `title` changes the real name. Each of
 * `trueValues` writes or deletes a field's value only the DMs see,
 * raising its own time and never the page's. A DM's write that hides a
 * name (`hidesName()`), its slot spent by `spendHide()` and `hide` set,
 * tries the campaign's hide lock with no wait, `429 busy` while another
 * hide holds it, then takes the campaign's lock exclusively in place of
 * the shared one, never after it, and rewrites every label that links to
 * the page in the same transaction (server/pages/rewrite.ts, section
 * 5.11, D-261206-43), refused whole when a source would pass a limit or
 * the DMs' budget, while hiding the page's own name is never refused for
 * its own bytes (OPUS-32). Any other write takes the lock shared, and one
 * that hides from an actor made a DM since `spendHide()` read the role
 * throws `RoleMoved`, so the route runs it again on the hide path.
 */
export async function setProperties(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, input: PropertiesInput, opts: { hide: boolean } = { hide: false }): Promise<PropertiesOutcome> {
  if (opts.hide) {
    await writerRole(tx, actor);
    const { rows: tried } = await tx.query<{ held: boolean }>("select pg_try_advisory_xact_lock($1::bigint) as held", [hideLock(actor.campaign)]);
    if (tried[0]?.held !== true) throw new HttpError(429, "busy", { retryAfter: 2 });
    await lockWriter(tx, actor, "exclusive");
  } else if ((await requireWriter(tx, actor)) === "dm" && (await hides(tx, actor, pageId, input))) {
    throw new RoleMoved();
  }
  const page = await lockPage(tx, actor.campaign, pageId);
  const narrow = input.alias !== undefined || input.trueValues !== undefined;
  // Only a DM's page holds a real name or a value only some of its readers read (section 1).
  if (narrow && page.ownerId !== null) throw new HttpError(400, "invalid_body", { extra: { field: input.alias !== undefined ? "alias" : "trueValues" } });
  const checked = checkedWrites(page.type, input);
  const { truths, pages: truePages } = checkedTruths(page.type, input);
  const stored = await storedFields(tx, actor.campaign, page.id);
  const storedTrue = narrow ? await storedTruths(tx, actor.campaign, page.id) : new Map<string, unknown>();
  if (input.otherNames !== undefined) {
    const sent = namesList(checked.writes.find((w) => w.key === OTHER_NAMES)?.value);
    await checkNamesBase(tx, actor.campaign, page.id, "page", namesList(stored.get(OTHER_NAMES)), sent, input.otherNamesBase ?? []);
  }
  const trueNames = truths.find((t) => t.key === OTHER_NAMES);
  if (trueNames !== undefined) await checkNamesBase(tx, actor.campaign, page.id, "true", namesList(storedTrue.get(OTHER_NAMES)), namesList(trueNames.value), input.trueNamesBase ?? []);
  const plain = checked.writes.filter((w) => JSON.stringify(stored.get(w.key) ?? null) !== JSON.stringify(w.value));
  const truer = truths.filter((t) => JSON.stringify(storedTrue.get(t.key) ?? null) !== JSON.stringify(t.value));
  // A pages field's write always counts as a change, since its rows' sentences are written again. They are charged
  // beside every row the change keeps, a value only the DMs read with rows of its own (M4C3-OPUS-9).
  const replaced = { wide: [...plain.map((w) => w.key), ...checked.pages.map((r) => r.key)], narrow: [...truer.map((t) => t.key), ...truePages.map((r) => r.key)] };
  const pagesFields = await pagesWrites(tx, actor.campaign, page, [...checked.pages, ...truePages], replaced, stored, storedTrue);
  const changes = [...plain, ...pagesFields.writes.filter((w) => !("narrow" in w && w.narrow === true))];
  const narrowPages = pagesFields.writes.filter((w) => "narrow" in w && w.narrow === true);
  // The values the DMs alone see grow the page as any field does. Hiding a name is never refused for the page's own
  // bytes (OPUS-32), so a true Other names list is left out here, and an alias's own bytes are too.
  const growing = truer.filter((t) => t.key !== OTHER_NAMES);
  const names = narrow || input.title !== undefined ? await writeTitles(tx, actor.campaign, page.id) : null;
  // A title is the real name while an alias stands and the page's own title otherwise, so one written by a screen that
  // saw the other state, an alias set or removed elsewhere since, is refused rather than landing on the wrong name. An
  // alias written with it decides which name it is, and a flag that is absent reads as no alias (B3-FABLE-17).
  if (input.title !== undefined && input.alias === undefined && (input.sawAlias ?? false) !== (names?.realName != null)) throw new HttpError(409, "alias_changed");
  // A title written while an alias stands, or set with one, is the real name, a value only the DMs read that the page
  // counts, so it grows the page as a field does and is never only hiding (M4C3-SOL-02).
  const trueTitle: TrueWrite[] = input.title !== undefined && input.alias !== null && (typeof input.alias === "string" || names?.realName != null) ? [{ key: "title", value: input.title, keys: nameKeys(input.title) }] : [];
  const sized = [...growing, ...trueTitle];
  if ((changes.length > 0 || sized.length > 0 || narrowPages.length > 0) && !(await deps.disk.free()) && (await bytesAfter(tx, actor.campaign, page, [...changes, ...narrowPages], pagesFields.secrets, pagesFields.narrow, sized)) > page.textBytes) {
    throw new HttpError(507, "storage_full");
  }
  let changed = false;
  let touched = false;
  let alias: PropertiesOutcome["alias"] = null;
  let realName = names?.realName ?? null;
  // Whether this write made the real name, which its history records once the rewrite is done (section 5.10).
  let hidden = false;
  if (input.alias === null && realName !== null) {
    // The real name back for every reader of the page: its face first, then the name, so no true cover is ever left
    // with no real name beside it (As built of milestone 4c's commit 1). It is a reveal, with its history row (section
    // 5.10), recorded after the face moved, so the history total is locked after the images, as a save locks them
    // (docs/design/m4b-images.md, section 6), and before the real name goes.
    await moveCover(tx, actor.campaign, page.id, "true_cover", "cover");
    await setPageTitle(tx, actor.campaign, page.id, realName);
    await realNameRevealed(tx, actor, page.id);
    await tx.query("delete from page_true_values where campaign_id = $1 and page_id = $2 and part = 'title'", [actor.campaign, page.id]);
    realName = null;
    changed = touched = true;
    alias = { set: false };
  } else if (typeof input.alias === "string") {
    if (realName === null) {
      // The title as it stands becomes the real name, only the DMs reading it, and the face goes with it.
      realName = names?.title ?? "";
      await insertTruth(tx, actor.campaign, page.id, "title", realName, nameKeys(realName));
      await moveCover(tx, actor.campaign, page.id, "cover", "true_cover");
      hidden = true;
      changed = true;
    }
    if (await setPageTitle(tx, actor.campaign, page.id, input.alias)) changed = touched = true;
    alias = { set: true, rewritten: 0 };
  }
  if (input.title !== undefined) {
    if (realName !== null) {
      // While an alias stands, the heading the DM edits is the real name, its own time raised and never the page's.
      const renamed = await tx.query(
        "update page_true_values set value = to_jsonb($3::text), keys = $4, updated_at = now() where campaign_id = $1 and page_id = $2 and part = 'title' and value is distinct from to_jsonb($3::text)",
        [actor.campaign, page.id, input.title, nameKeys(input.title)],
      );
      if ((renamed.rowCount ?? 0) > 0) changed = true;
    } else if (await setPageTitle(tx, actor.campaign, page.id, input.title)) {
      changed = touched = true;
    }
  }
  const gone = changes.filter((w) => w.value === null).map((w) => w.key);
  if (gone.length > 0) await deleteFields(tx, actor.campaign, page.id, gone);
  const relinked = changes.filter((w) => "links" in w && w.links !== undefined);
  if (relinked.length > 0) {
    // A field's page-wide rows go but those its new value keeps, whose handles are this page's and unique to it. Its
    // value only the DMs read keeps its own (M4C3-OPUS-9).
    const keeping = relinked.flatMap((w) => ("links" in w && w.links ? w.links.filter((l) => l.kept).map((l) => l.handle) : []));
    await tx.query("delete from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = any($3::text[]) and l.source_value is null and not (l.id = any($4::uuid[]))", [
      actor.campaign,
      page.id,
      relinked.map((w) => w.key),
      keeping,
    ]);
  }
  for (const write of changes) {
    if (write.value === null) continue;
    const put = await tx.query(
      `insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, $4, $5)
       on conflict (page_id, key) do update set value = excluded.value, match_keys = excluded.match_keys, updated_at = now()`,
      [actor.campaign, page.id, write.key, JSON.stringify(write.value), "matchKeys" in write ? write.matchKeys : null],
    );
    if (put.rowCount !== 1) throw new Error("a field of a page held by its write was not stored");
    if ("links" in write && write.links !== undefined) {
      await rewriteKeptLinks(tx, actor.campaign, page.id, write.key, null, write.links.filter((l) => l.kept));
      await insertFieldLinks(tx, actor.campaign, page.id, write.key, null, write.links.filter((l): l is NewFieldLink => !l.kept));
    }
  }
  for (const write of narrowPages) {
    if (!("links" in write) || write.links === undefined) continue;
    // A Location only the DMs read (section 5.10): its true value, raising its own time and never the page's, its rows
    // carrying its ID, so they read under its audience alone, and every row it no longer names going.
    const value = await putTruth(tx, actor.campaign, page.id, write.key, write.value, null);
    const keeping = write.links.filter((l) => l.kept).map((l) => l.handle);
    await tx.query("delete from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.source_value = $3 and not (l.id = any($4::uuid[]))", [actor.campaign, page.id, value, keeping]);
    await rewriteKeptLinks(tx, actor.campaign, page.id, write.key, value, write.links.filter((l) => l.kept));
    await insertFieldLinks(tx, actor.campaign, page.id, write.key, value, write.links.filter((l): l is NewFieldLink => !l.kept));
    changed = true;
  }
  if (pagesFields.secrets !== null) await writeSecretSentences(tx, actor.campaign, page.id, pagesFields.secrets);
  if (pagesFields.narrow !== null) await writeNarrowSentences(tx, actor.campaign, page.id, pagesFields.narrow);
  for (const truth of truer) {
    // A pages field's value only the DMs read takes its rows with it, through their key (section 1).
    if (truth.value === null) await tx.query("delete from page_true_values where campaign_id = $1 and page_id = $2 and part = $3", [actor.campaign, page.id, truth.key]);
    else await putTruth(tx, actor.campaign, page.id, truth.key, truth.value, truth.keys);
    changed = true;
  }
  if (changes.length > 0) changed = touched = true;
  if (!changed) return { changed: false, alias };
  if (touched) await touch(tx, actor.campaign, page.id);
  // The page's own bytes meet its budget unless the write only hides a name (OPUS-32). A new title is no hiding.
  const onlyHides = opts.hide && changes.length === 0 && growing.length === 0 && narrowPages.length === 0 && input.title === undefined;
  await storeBytes(tx, deps, actor.campaign, page, { budget: !onlyHides });
  if (opts.hide) {
    // A write that only hides met no budget for the page's own bytes, so the rewrite spares all it grew (M4C3-SOL-01).
    const rewritten = await rewriteLabels(tx, deps, actor.campaign, page.id, (await writeTitles(tx, actor.campaign, page.id)).title, onlyHides ? page.textBytes : null);
    if (alias !== null && alias.set) alias = { set: true, rewritten };
  }
  // The real name's history row comes last, so the campaign's history total is the last lock the write takes, after
  // every source the rewrite locked (section 6, rule 6).
  if (hidden) await realNameHidden(tx, actor, page.id);
  return { changed, alias };
}

/** Inserts a part's value only the DMs read, audience `dms`, with no readers, as every narrower value starts (section 5.10). */
async function insertTruth(tx: Queryable, campaignId: string, pageId: string, part: string, value: unknown, keys: string[] | null): Promise<void> {
  const { rowCount } = await tx.query(
    "insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience) values ($1, $2, $3, $4, $5::jsonb, $6, 'dms')",
    [campaignId, pageId, randomUUID(), part, JSON.stringify(value), keys],
  );
  if (rowCount !== 1) throw new Error("a page's value only the DMs read was not stored");
}

/**
 * Writes a part's value only some read, keeping its ID, audience and
 * readers where it stands and raising its own time, or inserts it as
 * `insertTruth()` does. Answers its ID, which its pages field's rows carry.
 */
async function putTruth(tx: Queryable, campaignId: string, pageId: string, part: string, value: unknown, keys: string[] | null): Promise<string> {
  const { rows } = await tx.query<{ id: string }>(
    `insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience) values ($1, $2, $3, $4, $5::jsonb, $6, 'dms')
     on conflict (page_id, part) do update set value = excluded.value, keys = excluded.keys, updated_at = now()
     returning id`,
    [campaignId, pageId, randomUUID(), part, JSON.stringify(value), keys],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("a page's value only the DMs read was not stored");
  return id;
}

/** Sets a page row's title and its keys, whether it changed. */
async function setPageTitle(tx: Queryable, campaignId: string, pageId: string, title: string): Promise<boolean> {
  const renamed = await tx.query("update pages set title = $3, title_keys = $4 where campaign_id = $1 and id = $2 and title is distinct from $3", [campaignId, pageId, title, nameKeys(title)]);
  return (renamed.rowCount ?? 0) > 0;
}

/**
 * Writes the sentences of the rows a pages field keeps, by handle, leaving
 * each row's target as it is, unread. The page's row lock keeps every
 * field row in place since `pagesWrites()` found it. `value` names the
 * field's value only the DMs read whose rows these are, or null for the
 * page-wide value's.
 */
async function rewriteKeptLinks(tx: Queryable, campaignId: string, pageId: string, key: string, value: string | null, links: readonly FieldLink[]): Promise<void> {
  if (links.length === 0) return;
  const { rowCount } = await tx.query(
    `update page_links l set sentence = v.s, sentence_at = v.a, sentence_len = v.n, sentence_marks = v.m::jsonb
       from (select u.id, u.s, u.a, u.n, u.m from unnest($4::uuid[], $5::text[], $6::int[], $7::int[], $8::text[]) as u (id, s, a, n, m)) v
      where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3 and l.source_value is not distinct from $9::uuid and l.id = v.id`,
    [campaignId, pageId, key, links.map((l) => l.handle), links.map((l) => l.sentence.sentence), links.map((l) => l.sentence.at), links.map((l) => l.sentence.len), links.map((l) => JSON.stringify(l.marks)), value],
  );
  if (rowCount !== links.length) throw new Error("a pages field's kept links were not all held");
}

/**
 * Writes a pages field's new link rows, with `value`, the ID of the
 * field's value only the DMs read that holds them, or null for the
 * page-wide value's. A target deleted for good since it was read fails the
 * foreign key, which answers `400 link_refused` naming the field, as a
 * target that was never there does (section 6, rule 4).
 */
async function insertFieldLinks(tx: Queryable, campaignId: string, pageId: string, key: string, value: string | null, links: readonly NewFieldLink[]): Promise<void> {
  if (links.length === 0) return;
  try {
    const { rowCount } = await tx.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, source_value, target_page_id, sentence, sentence_at, sentence_len, sentence_marks, label)
       select $2, v.id, $1, $3, $11::uuid, v.t, v.s, v.a, v.n, v.m::jsonb, v.l
         from (select u.id, u.t, u.s, u.a, u.n, u.m, u.l from unnest($4::uuid[], $5::uuid[], $6::text[], $7::int[], $8::int[], $9::text[], $10::text[]) as u (id, t, s, a, n, m, l)) v`,
      [
        campaignId,
        pageId,
        key,
        links.map((l) => l.handle),
        links.map((l) => l.target),
        links.map((l) => l.sentence.sentence),
        links.map((l) => l.sentence.at),
        links.map((l) => l.sentence.len),
        links.map((l) => JSON.stringify(l.marks)),
        links.map((l) => l.label),
        value,
      ],
    );
    if (rowCount !== links.length) throw new Error("a pages field's links were not all stored");
  } catch (err) {
    if ((err as { code?: unknown }).code === FOREIGN_KEY || (err as { code?: unknown }).code === "23505") throw fieldRefused(key);
    throw err;
  }
}

/**
 * Deletes a page's fields by key, with the links each held, which a pages
 * field's handles name, and never a value only the DMs read of the same
 * field or its rows, which go with that value (M4C3-OPUS-9).
 */
async function deleteFields(tx: Queryable, campaignId: string, pageId: string, keys: readonly string[]): Promise<void> {
  await tx.query("delete from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = any($3::text[]) and l.source_value is null", [campaignId, pageId, keys]);
  await tx.query("delete from page_fields where campaign_id = $1 and page_id = $2 and key = any($3::text[])", [campaignId, pageId, keys]);
}

/** Raises `updated_at`, the newest change to the page's title, type, fields, body or cover (section 1). */
export async function touch(tx: Queryable, campaignId: string, pageId: string): Promise<void> {
  const touched = await tx.query("update pages set updated_at = now() where campaign_id = $1 and id = $2", [campaignId, pageId]);
  if (touched.rowCount !== 1) throw new Error("a page held by its write was not updated");
}

/**
 * **Change type** (section 5.3, D-261202-17): the page keeps each field
 * whose key the new type has with the same kind and a value that fits it,
 * and the rest go with their links. The same type changes nothing. The
 * type it had and the keys it dropped, or null when nothing changed.
 * A pages value it drops, page-wide or only the DMs', frees room that the
 * secrets' and the narrower values' sentences cut for it take back at once,
 * by rank and in the new type's order, as a properties write's deletion does
 * (`chargeAgain()`, M4C3-SOL-06). Only that can grow the page, by marks a
 * whole sentence holds again, so only then do the free-disk stop and the
 * byte budget have anything to refuse.
 */
export async function changeType(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, type: PageType): Promise<{ from: PageType; dropped: string[] } | null> {
  await requireWriter(tx, actor);
  const page = await lockPage(tx, actor.campaign, pageId);
  if (page.type === type) return null;
  const stored = await storedFields(tx, actor.campaign, page.id);
  const { dropped: pageWide } = keptFields(page.type, type, Object.fromEntries(stored));
  if (pageWide.length > 0) await deleteFields(tx, actor.campaign, page.id, pageWide);
  // A value only the DMs see goes by the same rule as its field's page-wide value (docs/design/m4-audiences.md,
  // section 5.10), so no value stays under a key or a kind the new type does not have.
  const truths = page.ownerId === null ? await storedTruths(tx, actor.campaign, page.id) : new Map<string, unknown>();
  const { dropped: narrow } = keptFields(page.type, type, Object.fromEntries(truths));
  if (narrow.length > 0) await tx.query("delete from page_true_values where campaign_id = $1 and page_id = $2 and part = any($3::text[])", [actor.campaign, page.id, narrow]);
  const dropped = [...pageWide, ...narrow.filter((key) => !pageWide.includes(key))];
  const moved = await tx.query("update pages set type = $3, updated_at = now() where campaign_id = $1 and id = $2", [actor.campaign, page.id, type]);
  if (moved.rowCount !== 1) throw new Error("a page held by its write was not updated");
  if (dropped.some((key) => fieldOf(page.type, key)?.kind === "pages")) {
    const grew = await chargeAgain(tx, actor.campaign, page.id);
    if (grew && !(await deps.disk.free())) {
      const { rows } = await tx.query<{ bytes: string }>("select hoard_page_bytes($1::uuid)::text as bytes", [page.id]);
      if (Number(rows[0]?.bytes ?? 0) > page.textBytes) throw new HttpError(507, "storage_full");
    }
  }
  await storeBytes(tx, deps, actor.campaign, page);
  return { from: page.type, dropped };
}

/**
 * The page's items' link sentences, its secrets' and its values only some
 * read, charged whole again by rank against what its page-wide rows and
 * public body leave (`chargeItemsAgain()`), and stored: after a write that
 * took a pages value's rows away (M4C3-SOL-06), or moved an item among the
 * others (`chargeAfterReveal()`). `rows` are the page's link rows when the
 * caller read them already. Whether any sentence grew.
 */
async function chargeAgain(tx: Queryable, campaignId: string, pageId: string, rows?: readonly LinkRow[]): Promise<boolean> {
  const all = rows ?? (await linkRowsOf(tx, campaignId, pageId));
  const wide = all.filter((r) => r.secret === null && r.value === null).reduce((sum, r) => sum + r.sentenceBytes, 0);
  const items = await chargeItemsAgain(tx, campaignId, pageId, SENTENCES_MAX_BYTES - wide, all, await pageRanks(tx, campaignId, pageId), { always: true });
  if (items.cut !== null) await writeSecretSentences(tx, campaignId, pageId, items.cut);
  await writeNarrowSentences(tx, campaignId, pageId, items.values);
  return (items.cut?.delta ?? 0) > 0 || items.values.delta > 0;
}
