import {
  COVER_POINT_STEPS,
  LINKED_FROM_PAGES,
  LINKED_FROM_SENTENCES,
  MATCH_MAX,
  matchKey,
  nameKeys,
  PAGE_LIST_SIZE,
  PREVIEW_EXCERPT_MAX,
  PURGE_DAYS,
  HISTORY_MAX,
  type Audience,
  type FieldValue,
  type HistoryAudience,
  type HistoryChange,
  type CoverAnswer,
  type LinkedFromAnswer,
  type ListCover,
  type LinkMap,
  type MatchAnswer,
  type Page,
  type PageAudience,
  type PageCounts,
  type PageCover,
  type PageListRow,
  type PagePreview,
  type PageProperties,
  type PageSecret,
  type PageSort,
  type SharedAudience,
  type TrashRow,
} from "#shared/pages.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import type { PageImage } from "#shared/images.ts";
import { PAGE_TYPE_KEYS, type PageType } from "#shared/pageTypes.ts";
import { KNOWS_PAGE_SIZE, type KnowsEntriesAnswer, type KnowsEntry, type KnowsMember } from "#shared/whoKnows.ts";
import type { Queryable } from "../auth/tx.ts";
import { readableImage, type ReadableImage } from "../images/paths.ts";

/*
 * The projection's first part (docs/design/m3-pages.md, section 2): every
 * answer that carries page content is built here, field by field from an
 * allowlist, never by spreading a row, and every query runs in campaign
 * scope as the app's role, so the pages policies decide what each reader
 * receives. Milestone 4 grows it into the per-viewer projection.
 * server/pages/projectSource.test.ts keeps reads of a page's text and of
 * its links in this file.
 *
 * A page's ID in `page_links.target_page_id` reaches a device only through
 * `projectLinks()`, which joins the target under the pages policies and
 * drops it when null, unreadable or in the trash (section 2, A link's
 * target). The property test (project.prop.itest.ts) compares every output
 * with an independent visibility model (section 12, Projection).
 */

type PageRow = {
  id: string;
  type: PageType;
  title: string;
  body: unknown;
  body_rev: number | null;
  updated_at: Date;
  trashed: boolean;
  can_edit: boolean;
  trashed_by: string | null;
  purge_at: Date | null;
} & AudienceRow;

/**
 * W, who writes a page (section 2, Appendix D, and
 * docs/design/m4-audiences.md, section 2), as the pages_change policy
 * writes it: a DM a page with no owner, whatever its audience, and an
 * owner their own only-me page, in an open campaign. R now reads past it,
 * since a Player or Viewer reads the party's pages and those shared with
 * them and writes none of them, and the access tests hold it to the policy
 * (OPUS-3). W is null for such a reader of a page with no owner, which a
 * policy reads as false, so this does too.
 */
export const WRITES = `coalesce((select hoard_can_write())
       and ((p.owner_id is null and (select hoard_role(hoard_campaign_id())) = 'dm')
         or p.owner_id = (select hoard_account_id())), false)`;

/**
 * `canEdit`: W with no preview (docs/design/m4-audiences.md, section 5.3,
 * D-261206-36). W reads the actor, who is still the DM in a preview, so a
 * preview answers false, as the previewed Player's own answer would, and
 * `bodyRev` and every writer's field go with it. An update would do what
 * it says with no preview, and a preview's transaction writes nothing.
 */
export const CAN_EDIT = `(${WRITES} and (select hoard_preview()) = '')`;

/**
 * O, who writes a page by role whatever the archive
 * (docs/design/m4-audiences.md, section 2): the DMs, as the viewer
 * functions read them, a page with no owner, and its owner their own
 * only-me page while no preview runs. The trash and its state go to O
 * alone (D-261206-32), and the body save checks it before anything of the
 * page's revision (OPUS-26). An expression over `p`.
 */
export const WRITES_BY_ROLE = `((p.owner_id is null and (select hoard_viewer_role()) = 'dm')
       or (p.owner_id = (select hoard_account_id()) and (select hoard_preview()) = ''))`;

/**
 * A page's audience as its reader may read it (section 5.3), shaped by
 * `hoard_viewer_role()` in the statement, so the shape follows the viewer
 * the policies read for: the chosen Players by name for a DM, each a
 * current Player and so a member, `you` for a chosen Player, and the kind
 * alone for anyone else. A reader who is no DM never receives a reader's
 * ID, nor whether anyone else reads it (D-261206-14). Columns over `p`.
 */
const AUDIENCE = `p.audience,
            (select hoard_viewer_role()) = 'dm' as audience_dm,
            (p.audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(p.readers)) as audience_you,
            case when (select hoard_viewer_role()) = 'dm' then
              (select coalesce(json_agg(json_build_object('id', m.account_id, 'displayName', u.display_name) order by u.display_name, m.account_id), '[]'::json)
                 from campaign_members m join users u on u.id = m.account_id
                where m.campaign_id = p.campaign_id and m.account_id = any(p.readers))
            end as audience_readers`;

type AudienceRow = { audience: Audience; audience_dm: boolean; audience_you: boolean; audience_readers: Array<{ id: string; displayName: string }> | null };

function audienceOf(row: AudienceRow): PageAudience {
  if (row.audience_dm) return { kind: row.audience, readers: row.audience_readers ?? [] };
  if (row.audience_you) return { kind: "chosen", you: true };
  return { kind: row.audience };
}

/**
 * A secret's audience as its reader may read it
 * (docs/design/m4-audiences.md, sections 4 and 5.9, D-261206-21): the
 * kind with the chosen Players by name for a DM, `you` for a chosen Player
 * it lists, and nothing for anyone else, who reads it as the party does,
 * as ordinary text. Columns over `s`.
 */
const SECRET_AUDIENCE = `(select hoard_viewer_role()) = 'dm' as audience_dm,
            (s.audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(s.readers)) as audience_you,
            case when (select hoard_viewer_role()) = 'dm' then s.audience end as audience,
            case when (select hoard_viewer_role()) = 'dm' then
              (select coalesce(json_agg(json_build_object('id', m.account_id, 'displayName', u.display_name) order by u.display_name, m.account_id), '[]'::json)
                 from campaign_members m join users u on u.id = m.account_id
                where m.campaign_id = s.campaign_id and m.account_id = any(s.readers))
            end as audience_readers`;

/**
 * When a page last changed for its viewer (docs/design/m4-audiences.md,
 * section 5.3, M4-SEC-12): the newest of its row's own time and those of
 * the secrets and order changes the policies let the viewer read, so a
 * change confined to a secret a reader cannot read, or to the order of two
 * secrets they do not both read, moves nothing of theirs. An expression
 * over a page's alias.
 */
export const VIEWER_UPDATED_AT = (p: string) => `greatest(${p}.updated_at,
            (select max(s.updated_at) from page_secrets s where s.campaign_id = ${p}.campaign_id and s.page_id = ${p}.id),
            (select max(o.changed_at) from secret_order_changes o where o.campaign_id = ${p}.campaign_id and o.page_id = ${p}.id))`;

/**
 * The secrets of a readable page its viewer reads (section 5.9): each
 * one's ID, `at`, body and time, by `at`, then their order at that index,
 * which never leaves here, so a reader learns nothing of a secret they
 * cannot read, its place among those they do included.
 */
export async function projectSecrets(q: Queryable, campaignId: string, pageId: string): Promise<PageSecret[]> {
  const { rows } = await q.query<{ id: string; at: number; body: unknown; updated_at: Date; audience_dm: boolean; audience_you: boolean; audience: SharedAudience | null; audience_readers: Array<{ id: string; displayName: string }> | null }>(
    `select s.id, s.at, s.body, s.updated_at, ${SECRET_AUDIENCE}
       from page_secrets s where s.campaign_id = $1 and s.page_id = $2
      order by s.at, s.place`,
    [campaignId, pageId],
  );
  return rows.map((r) => {
    const secret: PageSecret = { id: r.id, at: r.at, body: r.body, updatedAt: r.updated_at.toISOString() };
    if (r.audience_dm && r.audience !== null) return { ...secret, audience: r.audience, readers: r.audience_readers ?? [] };
    if (r.audience_you) return { ...secret, you: true };
    return secret;
  });
}

/**
 * A body save's conflict (docs/design/m4-audiences.md, section 5.9): the
 * page's revision and the IDs of the stored secrets its writer reads, by
 * ID, in one statement, so both are of one state, or null when the scope
 * reads no such page. Only the save's `whyNotSaved()` asks, after the
 * writer check, so a DM reads every ID and a page with an owner holds
 * none, and the policies decide what any other writer would be told.
 */
export async function projectConflict(q: Queryable, campaignId: string, pageId: string): Promise<{ bodyRev: number; secrets: string[] } | null> {
  const { rows } = await q.query<{ body_rev: number; secrets: string[] }>(
    `select p.body_rev, array(select s.id::text from page_secrets s where s.campaign_id = p.campaign_id and s.page_id = p.id order by s.id) as secrets
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  return row ? { bodyRev: row.body_rev, secrets: row.secrets } : null;
}

/** A page's audience alone, as the audience route answers it, or null when the scope reads no such page. */
export async function projectAudience(q: Queryable, campaignId: string, pageId: string): Promise<PageAudience | null> {
  const { rows } = await q.query<AudienceRow>(`select ${AUDIENCE} from pages p where p.campaign_id = $1 and p.id = $2`, [campaignId, pageId]);
  const row = rows[0];
  return row ? audienceOf(row) : null;
}

/**
 * Who moved a trashed page there, by display name while they are still a
 * member of its campaign, as every member reads in the member list, else
 * null for "a former member" (section 5.10, Appendix G). An expression
 * over `p`.
 */
const TRASHED_BY = `(select u.display_name from campaign_members m join users u on u.id = m.account_id
                      where m.campaign_id = p.campaign_id and m.account_id = p.trashed_by)`;

/** When the purge deletes a trashed page for good, by the database's clock as the purge reads it. An expression over `p`. */
const PURGE_AT = `p.trashed_at + interval '${PURGE_DAYS} days'`;

/**
 * `COVER` (docs/design/m4b-covers.md, section 5.2, Appendix C): a page's
 * cover as a list carries it, a lateral join from a page's row, `page`, to
 * its `cover` use under R and to that use's image under I, whose third
 * clause the use itself satisfies. Every answer that names a page with its
 * cover joins it to the rows it sends, after its own order and limit, so
 * the lookup runs once a row sent rather than once a candidate, and a
 * page the viewer cannot read is never a row to join. The plan test
 * (server/pages/coverPlans.itest.ts) counts its loops.
 */
const COVER = (page: string) => `left join lateral (
         select a.id as cover_id, a.width as cover_width, a.height as cover_height, u.focus_x as cover_x, u.focus_y as cover_y
           from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
          where u.campaign_id = ${page}.campaign_id and u.page_id = ${page}.id and u.part = 'cover') cover on true`;

/** The columns `COVER` answers, for a statement that selects them by name. */
const COVER_COLUMNS = "cover.cover_id, cover.cover_width, cover.cover_height, cover.cover_x, cover.cover_y";

type CoverColumns = { cover_id: string | null; cover_width: number | null; cover_height: number | null; cover_x: number | null; cover_y: number | null };

/** A list's cover from `COVER`'s columns, its point in the API's units, or null for a page with none. */
function listCover(row: CoverColumns): ListCover | null {
  if (row.cover_id === null || row.cover_width === null || row.cover_height === null || row.cover_x === null || row.cover_y === null) return null;
  return { id: row.cover_id, width: row.cover_width, height: row.cover_height, x: row.cover_x / COVER_POINT_STEPS, y: row.cover_y / COVER_POINT_STEPS };
}

/** A page as its reader receives it, or null when the scope reads no such page in this campaign: missing, unreadable or another campaign's alike. */
export async function projectPage(q: Queryable, campaignId: string, pageId: string): Promise<Page | null> {
  // `bodyRev` goes only with `canEdit`, and the trash's state only to O, each decided in the statement, so neither
  // leaves the database for anyone else (section 5.3, D-261206-15, D-261206-32).
  const { rows } = await q.query<PageRow>(
    `select p.id, p.type, p.title, p.body, case when ${CAN_EDIT} then p.body_rev end as body_rev, ${VIEWER_UPDATED_AT("p")} as updated_at,
            p.trashed_at is not null as trashed, ${CAN_EDIT} as can_edit,
            case when ${WRITES_BY_ROLE} then ${TRASHED_BY} end as trashed_by, case when ${WRITES_BY_ROLE} then ${PURGE_AT} end as purge_at,
            ${AUDIENCE}
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    audience: audienceOf(row),
    fields: await projectFields(q, campaignId, pageId),
    body: row.body,
    // Beside the body, so the answer names the document's handles in its order before the link map names them by handle.
    secrets: await projectSecrets(q, campaignId, pageId),
    bodyRev: row.body_rev,
    links: await projectLinks(q, campaignId, pageId),
    updatedAt: row.updated_at.toISOString(),
    canEdit: row.can_edit,
    trashed: row.trashed,
    trash: row.trashed && row.purge_at !== null ? { by: row.trashed_by, purgeAt: row.purge_at.toISOString() } : null,
    images: await projectImages(q, campaignId, pageId),
    cover: await projectCover(q, campaignId, pageId),
  };
}

/**
 * The images a readable page's body uses (docs/design/m4b-images.md,
 * section 5.3): each one's ID, size and phone flag, read through the
 * page's uses of part `body` under R, whose images I then reads, by ID.
 * Uses are rows the server writes from each saved body, so the list holds
 * only images its readable body holds, and never its cover's, which
 * `projectCover()` reads (docs/design/m4b-covers.md, section 5.5). A use
 * inside a secret reads under that secret's audience too
 * (docs/design/m4-audiences.md, section 5.9), so the list gives a reader
 * the images inside the secrets they read and no others, each once.
 */
export async function projectImages(q: Queryable, campaignId: string, pageId: string): Promise<PageImage[]> {
  const { rows } = await q.query<{ id: string; width: number; height: number; phone: boolean }>(
    `select distinct a.id, a.width, a.height, a.phone
       from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
      where u.campaign_id = $1 and u.page_id = $2 and u.part = 'body'
      order by a.id`,
    [campaignId, pageId],
  );
  return rows.map((r) => ({ id: r.id, width: r.width, height: r.height, phone: r.phone }));
}

/**
 * A readable page's cover as the page answer carries it
 * (docs/design/m4b-covers.md, sections 4 and 5.2): its use of part `cover`
 * under R and its image under I, with the image's size and phone flag, the
 * point in the API's units and the description, or null for a page with
 * none or one the scope cannot read.
 */
export async function projectCover(q: Queryable, campaignId: string, pageId: string): Promise<PageCover | null> {
  const { rows } = await q.query<{ id: string; width: number; height: number; phone: boolean; focus_x: number; focus_y: number; description: string }>(
    `select a.id, a.width, a.height, a.phone, u.focus_x, u.focus_y, u.description
       from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
      where u.campaign_id = $1 and u.page_id = $2 and u.part = 'cover'`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, width: row.width, height: row.height, phone: row.phone, x: row.focus_x / COVER_POINT_STEPS, y: row.focus_y / COVER_POINT_STEPS, description: row.description };
}

/** The cover route's answer (docs/design/m4b-covers.md, section 5.1): the page's cover and its `updatedAt`, or null when the scope reads no such page. */
export async function projectCoverAnswer(q: Queryable, campaignId: string, pageId: string): Promise<CoverAnswer | null> {
  const { rows } = await q.query<{ updated_at: Date }>(`select ${VIEWER_UPDATED_AT("p")} as updated_at from pages p where p.campaign_id = $1 and p.id = $2`, [campaignId, pageId]);
  const row = rows[0];
  if (!row) return null;
  return { cover: await projectCover(q, campaignId, pageId), updatedAt: row.updated_at.toISOString() };
}

/**
 * One image for the image route (section 5.3), read under I, or null when
 * the scope reads no such image: missing, another campaign's and one the
 * viewer cannot read alike. Its answer is the only value server/images/
 * paths.ts builds a read's path from (section 5.11).
 */
export async function projectImage(q: Queryable, campaignId: string, imageId: string): Promise<ReadableImage | null> {
  const { rows } = await q.query<{ campaign_id: string; id: string; pipeline: number; phone: boolean }>("select a.campaign_id, a.id, a.pipeline, a.phone from assets a where a.campaign_id = $1 and a.id = $2", [campaignId, imageId]);
  const row = rows[0];
  return row ? readableImage({ campaignId: row.campaign_id, id: row.id, pipeline: row.pipeline, phone: row.phone }) : null;
}

/** A page's properties and link map without its body, as a write of them answers, or null when the scope reads no such page. */
export async function projectProperties(q: Queryable, campaignId: string, pageId: string): Promise<{ properties: PageProperties; links: LinkMap } | null> {
  const { rows } = await q.query<Pick<PageRow, "id" | "type" | "title" | "updated_at">>(`select p.id, p.type, p.title, ${VIEWER_UPDATED_AT("p")} as updated_at from pages p where p.campaign_id = $1 and p.id = $2`, [
    campaignId,
    pageId,
  ]);
  const row = rows[0];
  if (!row) return null;
  return {
    properties: { id: row.id, type: row.type, title: row.title, fields: await projectFields(q, campaignId, pageId), updatedAt: row.updated_at.toISOString() },
    links: await projectLinks(q, campaignId, pageId),
  };
}

/** A readable page's fields, `{key: value}`, by key. The fields policy reads them only through their page's R. */
export async function projectFields(q: Queryable, campaignId: string, pageId: string): Promise<Record<string, FieldValue>> {
  const { rows } = await q.query<{ key: string; value: FieldValue }>("select f.key, f.value from page_fields f where f.campaign_id = $1 and f.page_id = $2 order by f.key", [campaignId, pageId]);
  const fields: Record<string, FieldValue> = {};
  for (const row of rows) fields[row.key] = row.value;
  return fields;
}

/**
 * The link map (section 4): each attached handle of a readable page whose
 * target the reader can read outside the trash, with the target's current
 * title, type, Status and cover and the part that holds the handle. A
 * null, unreadable or trashed target drops out, so its link reads as text,
 * and its cover with it (docs/design/m4b-covers.md, section 5.2).
 */
export async function projectLinks(q: Queryable, campaignId: string, pageId: string): Promise<LinkMap> {
  const { rows } = await q.query<{ handle: string; page_id: string; title: string; type: PageType; status: string | null; part: string } & CoverColumns>(
    `select l.id as handle, t.id as page_id, t.title, t.type, s.value #>> '{}' as status, l.source_part as part, ${COVER_COLUMNS}
       from page_links l
       join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id and t.trashed_at is null
       left join page_fields s on s.campaign_id = t.campaign_id and s.page_id = t.id and s.key = 'status'
       ${COVER("t")}
      where l.campaign_id = $1 and l.source_page_id = $2 and l.detached_at is null
      order by l.id`,
    [campaignId, pageId],
  );
  const links: LinkMap = {};
  for (const row of rows) links[row.handle] = { pageId: row.page_id, title: row.title, type: row.type, status: row.status, part: row.part, cover: listCover(row) };
  return links;
}

/**
 * The trash (section 5.10): the trashed pages the reader writes by role, O,
 * newest first, then by ID, each with who moved it there and when the
 * purge deletes it for good. R already reads a trashed page only to O, and
 * the filter says so here too, so a Player's trash holds only their own
 * (docs/design/m4-audiences.md, sections 2 and 5.3, D-261206-32).
 */
export async function projectTrash(q: Queryable, campaignId: string): Promise<TrashRow[]> {
  const { rows } = await q.query<{ id: string; title: string; type: PageType; trashed_at: Date; trashed_by: string | null; purge_at: Date } & CoverColumns>(
    `select p.id, p.title, p.type, p.trashed_at, ${TRASHED_BY} as trashed_by, ${PURGE_AT} as purge_at, ${COVER_COLUMNS}
       from pages p ${COVER("p")}
      where p.campaign_id = $1 and p.trashed_at is not null and ${WRITES_BY_ROLE}
      order by p.trashed_at desc, p.id desc`,
    [campaignId],
  );
  return rows.map((r) => ({ id: r.id, title: r.title, type: r.type, trashedAt: r.trashed_at.toISOString(), trashedBy: r.trashed_by, purgeAt: r.purge_at.toISOString(), cover: listCover(r) }));
}

/** Who an account is in a campaign's history: their display name while they are still a member of it, else null. An expression over an account ID and `r`. */
const MEMBER_NAME = (id: string) => `(select u.display_name from campaign_members m join users u on u.id = m.account_id
                                       where m.campaign_id = r.campaign_id and m.account_id = ${id})`;

/** A history row's reader list, each ID with its name while a member, in the order stored. An expression over `r`. */
const HISTORY_READERS = (column: "from_readers" | "to_readers") =>
  `(select coalesce(json_agg(json_build_object('id', x.id, 'displayName', ${MEMBER_NAME("x.id")}) order by x.n), '[]'::json)
      from unnest(r.${column}) with ordinality as x (id, n))`;

/**
 * A page's history for a DM (docs/design/m4-audiences.md, section 5.5):
 * its changes of audience, newest first by `seq`, the order they took the
 * page's lock (OPUS-30), at most 500, each with who made it and the
 * Players on each side by name while they are still members, else null
 * for "a former member". History reads only to a DM, as its read policy
 * says, and the page under R. Null when the scope reads no such page.
 */
export async function projectHistory(q: Queryable, campaignId: string, pageId: string): Promise<HistoryChange[] | null> {
  const { rowCount } = await q.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  if (rowCount !== 1) return null;
  const { rows } = await q.query<{ id: string; item: "page"; at: Date; by: string | null; from_audience: Audience; to_audience: Audience; from_readers: HistoryAudience["readers"]; to_readers: HistoryAudience["readers"] }>(
    `select r.id, r.item, r.at, ${MEMBER_NAME("r.by_id")} as by, r.from_audience, r.to_audience,
            ${HISTORY_READERS("from_readers")} as from_readers, ${HISTORY_READERS("to_readers")} as to_readers
       from reveals r where r.campaign_id = $1 and r.page_id = $2 and r.item = 'page'
      order by r.seq desc limit ${HISTORY_MAX}`,
    [campaignId, pageId],
  );
  return rows.map((r) => ({ id: r.id, item: r.item, at: r.at.toISOString(), by: r.by, from: { kind: r.from_audience, readers: r.from_readers }, to: { kind: r.to_audience, readers: r.to_readers } }));
}

/**
 * **Who knows what**'s list of members (docs/design/m4-audiences.md,
 * section 5.5): each Player of the campaign by display name, as every
 * member reads them in the member list. The party needs no row.
 */
export async function projectKnowsMembers(q: Queryable, campaignId: string): Promise<KnowsMember[]> {
  const { rows } = await q.query<{ account_id: string; display_name: string }>(
    `select m.account_id, u.display_name from campaign_members m join users u on u.id = m.account_id
      where m.campaign_id = $1 and m.role = 'player' order by u.display_name, m.account_id`,
    [campaignId],
  );
  return rows.map((r) => ({ id: r.account_id, displayName: r.display_name, role: "player" }));
}

/**
 * Whether an audience lets a member read a page: the party's for every
 * Player and Viewer, and chosen Players' for a Player it lists. `$2` is
 * the member, or null for the party, whom only the party's audience
 * counts. An expression over an audience and its readers.
 */
const LETS_READ = (audience: string, readers: string) => `(${audience} = 'party' or ($2::uuid is not null and ${audience} = 'chosen' and $2::uuid = any(${readers})))`;

/**
 * Who knows what for one member (docs/design/m4-audiences.md, section 5.5,
 * D-261206-16, D-261206-39), as the DM reads it under the policies, in two
 * parts, each newest first, 100 entries a request, paged by the last
 * entry's page ID:
 *
 * - **Reads now:** each DM page the member reads now, from its current
 *   audience, readers and trash, never from history, so a page whose
 *   history was trimmed is still listed. It is dated by the change that
 *   gave it to them, the newest kept that let them read it when the one
 *   before did not, unless a change kept since took it away. Otherwise its
 *   change is null, "Shared before the history kept".
 * - **No longer reads:** each DM page they do not read now that a change
 *   kept in history let them read, before it or after it, dated by the
 *   newest such change: a hide, or the share before they left and
 *   rejoined, or before the page went to the trash.
 *
 * A change to the party counts for every Player, those who joined later
 * included, since they read the page now (section 5.5). The member must be
 * a Player of the campaign now, else `"not_a_player"`. The cursor's place
 * is read in the same statement, so the next request starts after it as it
 * stands then, and `"no_cursor"` answers a cursor that names no page of
 * the member's list.
 */
export async function projectWhoKnows(q: Queryable, campaignId: string, member: string | null, after?: string): Promise<KnowsEntriesAnswer | "no_cursor" | "not_a_player"> {
  if (member !== null) {
    const { rowCount } = await q.query("select 1 from campaign_members m where m.campaign_id = $1 and m.account_id = $2 and m.role = 'player'", [campaignId, member]);
    if (rowCount !== 1) return "not_a_player";
  }
  const { rows } = await q.query<{ id: string; title: string; type: PageType; reads: boolean; trashed: boolean; at: Date | null; hidden: boolean | null; via: "party" | "chosen" | null } & AudienceRow & CoverColumns>(WHO_KNOWS_SQL, [
    campaignId,
    member,
    after ?? null,
    // The cursor's own row comes back first when it still places, so a page after it reads one more.
    KNOWS_PAGE_SIZE + (after === undefined ? 1 : 2),
  ]);
  if (after !== undefined) {
    if (rows[0]?.id !== after) return "no_cursor";
    rows.shift();
  }
  const more = rows.length > KNOWS_PAGE_SIZE;
  const entries: KnowsEntry[] = rows.slice(0, KNOWS_PAGE_SIZE).map((r) => ({
    pageId: r.id,
    title: r.title,
    type: r.type,
    reads: r.reads,
    trashed: r.trashed,
    audience: audienceOf(r),
    change: r.at === null || r.hidden === null || r.via === null ? null : { at: r.at.toISOString(), hidden: r.hidden, via: r.via },
    cover: listCover(r),
  }));
  return { entries, after: more ? (entries.at(-1)?.pageId ?? null) : null };
}

/**
 * Who knows what's statement, apart so the plan test and the probe read
 * the same text. `$1` is the campaign, `$2` the member or null for the party, `$3` the
 * cursor's page or null, and `$4` how many rows to read. `rel` holds each
 * page change kept that let the member read the page before it or after
 * it, `had` and `has` saying which, and each page's dating change is then
 * found by `seq`, the order the changes took the page's lock (OPUS-30).
 * The cursor's place is found once, in `cur`, and joined, so a later
 * request costs what the first does: a test for it inside each row's
 * filter reads `placed` again for every row (hoard-m4-build4's OPUS-1),
 * which server/http/whoKnows.itest.ts fails in the plan. The cursor's own
 * row comes first, then those after it. Titles, audiences and covers are
 * read only for the rows sent (docs/design/m4b-covers.md, section 5.2).
 */
export const WHO_KNOWS_SQL = `with rel as materialized (
       select r.page_id, r.seq, r.at, r.from_audience, r.to_audience,
              ${LETS_READ("r.from_audience", "r.from_readers")} as had,
              ${LETS_READ("r.to_audience", "r.to_readers")} as has
         from reveals r
        where r.campaign_id = $1 and r.item = 'page'
          and (${LETS_READ("r.from_audience", "r.from_readers")} or ${LETS_READ("r.to_audience", "r.to_readers")})),
     kept as (
       select rel.page_id,
              max(rel.seq) filter (where rel.has and not rel.had) as gave,
              max(rel.seq) filter (where rel.had and not rel.has) as took,
              max(rel.seq) as last
         from rel group by rel.page_id),
     listed as (
       select p.id, p.trashed_at is null and ${LETS_READ("p.audience", "p.readers")} as reads, p.trashed_at is not null as trashed, k.gave, k.took, k.last
         from pages p left join kept k on k.page_id = p.id
        where p.campaign_id = $1 and p.owner_id is null
          and (k.page_id is not null or (p.trashed_at is null and ${LETS_READ("p.audience", "p.readers")}))),
     placed as (
       select l.id, l.reads, l.trashed, case when l.reads then 0 else 1 end as part,
              coalesce(x.at, '-infinity'::timestamptz) as sort_at, x.at,
              x.had and not x.has as hidden,
              case when x.had and not x.has then x.from_audience else x.to_audience end as via
         from listed l
         left join rel x on x.page_id = l.id
              and x.seq = case when l.reads then case when l.gave > coalesce(l.took, 0) then l.gave end else l.last end),
     cur as (select c.part, c.sort_at, c.id from placed c where c.id = $3::uuid),
     shown as (
       select s.* from placed s left join cur c on true
        where $3::uuid is null
           or (c.id is not null and (s.part > c.part or (s.part = c.part and (s.sort_at < c.sort_at or (s.sort_at = c.sort_at and s.id >= c.id)))))
        order by s.part, s.sort_at desc, s.id
        limit $4)
select s.id, p.title, p.type, s.reads, s.trashed, s.at, s.hidden, s.via, ${AUDIENCE}, ${COVER_COLUMNS}
  from shown s join pages p on p.campaign_id = $1 and p.id = s.id
  ${COVER("p")}
 order by s.part, s.sort_at desc, s.id`;

/**
 * How many only-me pages the account owns in the campaign, the trash
 * included, which Leave's words name (section 5.11). The pages policies
 * let only their owner read them while a member, so it counts only rows
 * its asker reads.
 */
export async function projectOnlyMePages(q: Queryable, campaignId: string, accountId: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select count(*)::int as n from pages p where p.campaign_id = $1 and p.audience = 'author' and p.owner_id = $2", [campaignId, accountId]);
  return rows[0]?.n ?? 0;
}

/** The readable pages outside the trash, by type, every type named (section 5.9). */
export async function projectCounts(q: Queryable, campaignId: string): Promise<PageCounts> {
  const { rows } = await q.query<{ type: PageType; n: number }>("select p.type, count(*)::int as n from pages p where p.campaign_id = $1 and p.trashed_at is null group by p.type", [campaignId]);
  const counts = Object.fromEntries(PAGE_TYPE_KEYS.map((t) => [t, 0])) as PageCounts;
  for (const row of rows) counts[row.type] = row.n;
  return counts;
}

/** What a list answers: its rows, and the last row's ID when more follow, else null. Or `no_cursor` when the scope reads no page by `after`'s ID. */
export type ListAnswer = { pages: PageListRow[]; after: string | null } | "no_cursor";

/**
 * A type's list of readable pages outside the trash, 100 at a time, by
 * title or by last change, newest first, each with its Status and its first
 * Other name (section 5.9), and its cover, joined to the rows sent after
 * the limit (docs/design/m4b-covers.md, section 5.2). `after` is the last
 * row's page ID, whose place is read under the policies, in the trash or
 * not and of any type, so neither titles nor typed text reach a URL. Ties
 * go by ID, so every page has one place. The last change is the viewer's
 * (`VIEWER_UPDATED_AT`, docs/design/m4-audiences.md, section 5.3), in the
 * order and in each row.
 */
export async function projectList(q: Queryable, campaignId: string, opts: { type: PageType; sort: PageSort; after?: string | undefined }): Promise<ListAnswer> {
  if (opts.after !== undefined) {
    const { rowCount } = await q.query("select 1 from pages c where c.campaign_id = $1 and c.id = $2", [campaignId, opts.after]);
    if (rowCount !== 1) return "no_cursor";
  }
  const byName = opts.sort === "name";
  // The cursor's place in the same statement, so a change to it between two reads cannot skip or repeat rows.
  const place =
    opts.after === undefined
      ? ""
      : byName
        ? "and (p.title, p.id) > (select c.title, c.id from pages c where c.campaign_id = $1 and c.id = $3)"
        : `and (${VIEWER_UPDATED_AT("p")}, p.id) < (select ${VIEWER_UPDATED_AT("c")}, c.id from pages c where c.campaign_id = $1 and c.id = $3)`;
  const order = (t: string, at: string) => (byName ? `${t}.title, ${t}.id` : `${at} desc, ${t}.id desc`);
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; other_name: string | null; updated_at: Date } & CoverColumns>(
    `select l.id, l.title, l.type, l.status, l.other_name, l.updated_at, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, p.title, p.type, s.value #>> '{}' as status, o.value ->> 0 as other_name, ${VIEWER_UPDATED_AT("p")} as updated_at
               from pages p
               left join page_fields s on s.campaign_id = p.campaign_id and s.page_id = p.id and s.key = 'status'
               left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
              where p.campaign_id = $1 and p.type = $2 and p.trashed_at is null ${place}
              order by ${order("p", VIEWER_UPDATED_AT("p"))} limit ${PAGE_LIST_SIZE + 1}) l
       ${COVER("l")}
      order by ${order("l", "l.updated_at")}`,
    opts.after === undefined ? [campaignId, opts.type] : [campaignId, opts.type, opts.after],
  );
  const more = rows.length > PAGE_LIST_SIZE;
  const pages = rows.slice(0, PAGE_LIST_SIZE).map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, otherName: r.other_name, updatedAt: r.updated_at.toISOString(), cover: listCover(r) }));
  return { pages, after: more ? (pages.at(-1)?.id ?? null) : null };
}

/**
 * The pages a link may name, by ID, as their writer may read them, in the
 * trash or not, with the title a pages field stores as its text (section
 * 5.3). A page missing, hidden by the policies or in another campaign is
 * left out alike.
 */
export async function projectTargets(q: Queryable, campaignId: string, ids: readonly string[]): Promise<Map<string, { title: string; type: PageType }>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; title: string; type: PageType }>("select p.id, p.title, p.type from pages p where p.campaign_id = $1 and p.id = any($2::uuid[])", [campaignId, ids]);
  return new Map(rows.map((r) => [r.id, { title: r.title, type: r.type }]));
}

/**
 * What **Duplicate** copies of a page its writer holds `for share`
 * (docs/design/m4-audiences.md, section 5.6): its type, title and body,
 * its fields as stored, and each attached link row by its part and handle
 * with the target its writer may read, in the trash or not, or null for a
 * target deleted for good and for one the policies hide alike, so the copy
 * keeps no link to a page its writer cannot read and cannot tell the two
 * apart (D-261206-48, OPUS-35), the images its body uses, by their
 * uses of part `body`, which a save keeps equal to the body's images
 * (docs/design/m4b-images.md, section 5.7), and its cover, by its own use,
 * whether its image is also in the body or not (docs/design/m4b-covers.md,
 * section 5.5), and since milestone 4c its secrets with their places and
 * bodies, each link row's secret and each use's, so the copy keeps each
 * where it was (docs/design/m4-audiences.md, section 5.6). It goes only
 * into its writer's own new page, never into an answer.
 */
export type PageCopySource = {
  type: PageType;
  title: string;
  body: unknown;
  fields: Array<{ key: string; value: unknown; matchKeys: string[] | null }>;
  /** The readable target of each attached link row, or null, keyed by `linkKey()`. */
  targets: Map<string, string | null>;
  /** The IDs of the images the page's body uses, sorted, each of the page's own budget, so of its copy's. */
  images: string[];
  /** The page's secrets, by `at`, then `place`, each with its body, and the images each one uses, sorted. */
  secrets: Array<{ id: string; at: number; place: number; body: unknown; images: string[] }>;
  /** Its cover's image, point in ten-thousandths and description, as stored, or null. The image is of the page's own budget too. */
  cover: { image: string; x: number; y: number; description: string } | null;
};

/** A link row's key in `PageCopySource.targets`: its part and its handle, since a handle is unique within its page and the part says where it sits. */
export const linkKey = (part: string, handle: string): string => `${part} ${handle}`;

/** What **Duplicate** copies of a page, read under the policies as its writer, or null when the scope reads no such page. */
export async function copySource(q: Queryable, campaignId: string, pageId: string): Promise<PageCopySource | null> {
  const { rows } = await q.query<{ type: PageType; title: string; body: unknown }>("select p.type, p.title, p.body from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  const page = rows[0];
  if (!page) return null;
  const fields = await q.query<{ key: string; value: unknown; match_keys: string[] | null }>(
    "select f.key, f.value, f.match_keys from page_fields f where f.campaign_id = $1 and f.page_id = $2 order by f.key",
    [campaignId, pageId],
  );
  // The target joins under the pages policies, so a page the writer cannot read reads as no page, as a deleted one does.
  const links = await q.query<{ handle: string; part: string; target: string | null }>(
    `select l.id as handle, l.source_part as part, t.id as target
       from page_links l
       left join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id
      where l.campaign_id = $1 and l.source_page_id = $2 and l.detached_at is null`,
    [campaignId, pageId],
  );
  const uses = await q.query<{ asset_id: string; source_secret: string | null }>(
    "select u.asset_id, u.source_secret from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = 'body' order by u.asset_id",
    [campaignId, pageId],
  );
  const secrets = await q.query<{ id: string; at: number; place: number; body: unknown }>(
    "select s.id, s.at, s.place, s.body from page_secrets s where s.campaign_id = $1 and s.page_id = $2 order by s.at, s.place",
    [campaignId, pageId],
  );
  const covers = await q.query<{ asset_id: string; focus_x: number; focus_y: number; description: string }>(
    "select u.asset_id, u.focus_x, u.focus_y, u.description from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = 'cover'",
    [campaignId, pageId],
  );
  const cover = covers.rows[0];
  return {
    type: page.type,
    title: page.title,
    body: page.body,
    fields: fields.rows.map((f) => ({ key: f.key, value: f.value, matchKeys: f.match_keys })),
    targets: new Map(links.rows.map((l) => [linkKey(l.part, l.handle), l.target])),
    images: uses.rows.filter((u) => u.source_secret === null).map((u) => u.asset_id),
    secrets: secrets.rows.map((r) => ({ id: r.id, at: r.at, place: r.place, body: r.body, images: uses.rows.filter((u) => u.source_secret === r.id).map((u) => u.asset_id) })),
    cover: cover ? { image: cover.asset_id, x: cover.focus_x, y: cover.focus_y, description: cover.description } : null,
  };
}

/**
 * Whether a pages field's kept links already name any of `ids`, so a
 * write naming one again is refused as a repeat (D-261202-38). Only a
 * yes or no leaves here, never which target, and the IDs come from the
 * write's own pages, each one its writer may read, so the answer tells the
 * writer nothing of a target they cannot read.
 */
export async function keptLinksName(q: Queryable, campaignId: string, pageId: string, part: string, handles: readonly string[], ids: readonly string[]): Promise<boolean> {
  if (handles.length === 0 || ids.length === 0) return false;
  const { rows } = await q.query<{ named: boolean }>(
    `select exists (select 1 from page_links l
                     where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3
                       and l.id = any($4::uuid[]) and l.target_page_id = any($5::uuid[])) as named`,
    [campaignId, pageId, part, handles, ids],
  );
  return rows[0]?.named === true;
}

/**
 * The handles of a pages field's attached rows outside `kept` whose target
 * is one of `ids`, by that page, so a write naming a page the field names
 * already keeps that row and its handle rather than making another: the
 * same write sent twice, as a copy's sent again after its answer was lost
 * or before the copy heard it, leaves the field as the first did
 * (B5-OPUS-16). The IDs are the write's own pages, each read as readable
 * first, so the answer names no page its writer cannot read.
 */
export async function fieldRowsNaming(q: Queryable, campaignId: string, pageId: string, part: string, kept: readonly string[], ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; target: string }>(
    `select l.id, l.target_page_id as target from page_links l
      where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3 and l.detached_at is null
        and not (l.id = any($4::uuid[])) and l.target_page_id = any($5::uuid[])
      order by l.id`,
    [campaignId, pageId, part, kept, ids],
  );
  const byPage = new Map<string, string>();
  for (const row of rows) if (!byPage.has(row.target)) byPage.set(row.target, row.id);
  return byPage;
}

/**
 * The page menu's matches (section 5.7): up to 8 readable pages outside
 * the trash whose title keys or Other names' keys start with `matchKey()`
 * of the text, an exact key first, then a title's start, then a later
 * word of the title, then Other names, then the shorter title, then the
 * title and the ID, so every page has one place. Text whose key is empty
 * lists the 8 pages changed last. A page the asker cannot read never
 * matches, so a name only a hidden page has offers the create row. A row
 * matched only by an Other name names the first that matched, for "Mira
 * Vell · also Harbormaster". `exact` says whether any matched page has a
 * key equal to the text's, from its title, a later word of it or any
 * Other name, which alone hides the create row. Each row carries its
 * cover, joined to the rows sent after the limit
 * (docs/design/m4b-covers.md, section 5.2).
 */
export async function projectMatches(q: Queryable, campaignId: string, text: string, types: readonly PageType[] | undefined): Promise<MatchAnswer> {
  const key = matchKey(text);
  const typed = types === undefined ? null : [...types];
  if (key === "") {
    const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null } & CoverColumns>(RECENT_PAGES_SQL, [campaignId, typed]);
    return { pages: rows.map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, name: null, cover: listCover(r) })), exact: false };
  }
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; names: unknown; by_title: boolean; exact: boolean } & CoverColumns>(MATCHES_SQL, [campaignId, key, typed]);
  return {
    pages: rows.map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, name: r.by_title ? null : matchedName(r.names, key), cover: listCover(r) })),
    // An exact key sorts first, so the first row has one when any matched page does. A row's shown name cannot say it,
    // since a page whose title also matches shows none however exactly an Other name matched.
    exact: rows[0]?.exact === true,
  };
}

/**
 * The menu's 8 pages changed last, for text whose key is empty, apart so
 * the plan test reads the same text, by the viewer's last change
 * (`VIEWER_UPDATED_AT`). `$1` is the campaign and `$2` the types or null.
 */
export const RECENT_PAGES_SQL = `select l.id, l.title, l.type, l.status, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, p.title, p.type, s.value #>> '{}' as status, ${VIEWER_UPDATED_AT("p")} as updated_at
               from pages p
               left join page_fields s on s.campaign_id = p.campaign_id and s.page_id = p.id and s.key = 'status'
              where p.campaign_id = $1 and p.trashed_at is null and ($2::text[] is null or p.type = any($2::text[]))
              order by ${VIEWER_UPDATED_AT("p")} desc, p.id desc limit ${MATCH_MAX}) l
       ${COVER("l")}
      order by l.updated_at desc, l.id desc`;

/**
 * The menu's matches for a key, apart so the plan test reads the same
 * text. `$1` is the campaign, `$2` the key and `$3` the types or null. The
 * order's keys are kept as columns of the limited rows, so the rows sent
 * keep their order once their covers are joined.
 */
export const MATCHES_SQL = `select l.id, l.title, l.type, l.status, l.names, l.by_title, l.exact, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, p.title, p.type, s.value #>> '{}' as status, o.value as names, m.by_title, m.exact,
                    case when m.title_start then 0 when m.by_title then 1 else 2 end as title_rank, char_length(p.title) as title_length
               from pages p
               left join page_fields s on s.campaign_id = p.campaign_id and s.page_id = p.id and s.key = 'status'
               left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
               cross join lateral (select
                 exists (select 1 from unnest(p.title_keys) k where k = $2) or exists (select 1 from unnest(o.match_keys) k where k = $2) as exact,
                 coalesce(starts_with(p.title_keys[1], $2), false) as title_start,
                 exists (select 1 from unnest(p.title_keys) k where starts_with(k, $2)) as by_title,
                 exists (select 1 from unnest(o.match_keys) k where starts_with(k, $2)) as by_name) m
              where p.campaign_id = $1 and p.trashed_at is null and ($3::text[] is null or p.type = any($3::text[]))
                and (m.by_title or m.by_name)
              order by m.exact desc, title_rank, title_length, p.title, p.id
              limit ${MATCH_MAX}) l
       ${COVER("l")}
      order by l.exact desc, l.title_rank, l.title_length, l.title, l.id`;

/** The first Other name with a key starting with `key`, or null. */
function matchedName(names: unknown, key: string): string | null {
  if (!Array.isArray(names)) return null;
  for (const name of names) if (typeof name === "string" && nameKeys(name).some((k) => k.startsWith(key))) return name;
  return null;
}

/**
 * **Linked from** (section 5.8): each readable page outside the trash,
 * other than this one, that links here through an attached link of its
 * body or a field, by title then ID, with up to 3 of its links' sentences,
 * the public body's first, then its secrets', then its fields', each by
 * handle, for at most 500 pages, and how many pages more. The
 * target's link rows are read first, as a materialized step, then their
 * sources are joined under the policies, since joining from the sources
 * looped over every readable page (Appendix A). The read policy of
 * `page_links` follows the source, so a sentence reaches only readers of
 * the page it came from. Null when the scope reads no such page.
 */
export async function projectLinkedFrom(q: Queryable, campaignId: string, pageId: string): Promise<LinkedFromAnswer | null> {
  const { rowCount } = await q.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  if (rowCount !== 1) return null;
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; total: number; sentence: string; sentence_at: number; sentence_len: number } & CoverColumns>(LINKED_FROM_SQL, [
    campaignId,
    pageId,
  ]);
  const total = rows[0]?.total ?? 0;
  return {
    links: rows.map((r) => ({ pageId: r.id, title: r.title, type: r.type, status: r.status, sentence: r.sentence, at: r.sentence_at, length: r.sentence_len, cover: listCover(r) })),
    more: Math.max(0, total - LINKED_FROM_PAGES),
  };
}

/**
 * Linked from's statement, apart so the plan test reads the same text.
 * Each page's cover is joined once, to the pages sent, in `shown`, before
 * their sentences are, so the lookup runs once a page sent
 * (docs/design/m4b-covers.md, section 5.2).
 */
export const LINKED_FROM_SQL = `with l as materialized (
       select l.source_page_id, l.sentence, l.sentence_at, l.sentence_len,
              row_number() over (partition by l.source_page_id order by l.source_part <> 'body', l.source_secret is not null, l.id) as k
         from page_links l
        where l.campaign_id = $1 and l.target_page_id = $2 and l.detached_at is null and l.source_page_id <> $2),
     src as (
       select s.id, s.campaign_id, s.title, s.type, st.value #>> '{}' as status,
              row_number() over (order by s.title, s.id) as n, count(*) over () as total
         from (select distinct l.source_page_id from l) d
         join pages s on s.campaign_id = $1 and s.id = d.source_page_id and s.trashed_at is null
         left join page_fields st on st.campaign_id = s.campaign_id and st.page_id = s.id and st.key = 'status'),
     shown as materialized (
       select src.id, src.title, src.type, src.status, src.n, src.total, ${COVER_COLUMNS}
         from src ${COVER("src")}
        where src.n <= ${LINKED_FROM_PAGES})
select shown.id, shown.title, shown.type, shown.status, shown.total::int as total, l.sentence, l.sentence_at, l.sentence_len,
       shown.cover_id, shown.cover_width, shown.cover_height, shown.cover_x, shown.cover_y
  from shown
  join l on l.source_page_id = shown.id and l.k <= ${LINKED_FROM_SENTENCES}
 order by shown.n, l.k`;

/**
 * A hover preview (section 5.8): the page as its reader may read it, never
 * an outside site (D-261202-23), with its Other names, the first 280
 * code points of its body as plain text and its cover
 * (docs/design/m4b-covers.md, section 4). The excerpt comes from the
 * viewer's own document, the secrets they read spliced in
 * (docs/design/m4-audiences.md, section 5.9). Null for a page the scope
 * cannot read or one in the trash.
 */
export async function projectPreview(q: Queryable, campaignId: string, pageId: string): Promise<PagePreview | null> {
  const { rows } = await q.query<{ title: string; type: PageType; body: unknown; status: string | null; names: unknown } & CoverColumns>(PREVIEW_SQL, [campaignId, pageId]);
  const row = rows[0];
  if (!row) return null;
  const otherNames = Array.isArray(row.names) ? row.names.filter((n): n is string => typeof n === "string") : [];
  const secrets = await q.query<{ id: string; at: number; body: unknown }>("select s.id, s.at, s.body from page_secrets s where s.campaign_id = $1 and s.page_id = $2 order by s.at, s.place", [campaignId, pageId]);
  const doc = secrets.rows.length === 0 ? row.body : spliceDocument(row.body, secrets.rows);
  return { title: row.title, type: row.type, status: row.status, otherNames, excerpt: excerptOf(doc), cover: listCover(row) };
}

/** A preview's statement, apart so the plan test reads the same text: one page, with its cover. */
export const PREVIEW_SQL = `select p.title, p.type, p.body, s.value #>> '{}' as status, o.value as names, ${COVER_COLUMNS}
       from pages p
       left join page_fields s on s.campaign_id = p.campaign_id and s.page_id = p.id and s.key = 'status'
       left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
       ${COVER("p")}
      where p.campaign_id = $1 and p.id = $2 and p.trashed_at is null`;

/**
 * A body's start as plain text: its blocks' text joined by spaces, each
 * mention as its stored text, each run of space as one, cut to 280 code
 * points with "…" when more follows. The walk keeps its own stack and
 * stops once it has enough, however long the body.
 */
export function excerptOf(body: unknown): string {
  type Json = { type?: unknown; text?: unknown; attrs?: { text?: unknown } | null; content?: unknown };
  const collapse = (text: string) => text.replace(/\s+/g, " ").trimStart();
  let plain = "";
  const stack: unknown[] = [body];
  while (stack.length > 0) {
    const node = stack.pop() as Json | null;
    if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
    const text = node.type === "text" ? node.text : node.type === "pageMention" ? node.attrs?.text : node.type === "hardBreak" ? " " : null;
    if (typeof text === "string") {
      plain += text;
      // Collapsing only shrinks the text, so once it holds more than an excerpt, the rest is never read.
      if (plain.length > 4 * PREVIEW_EXCERPT_MAX) {
        plain = collapse(plain);
        if ([...plain].length > PREVIEW_EXCERPT_MAX) break;
      }
      continue;
    }
    if (!Array.isArray(node.content)) continue;
    // A block's text stands apart from the next block's.
    if (node.type !== "doc") stack.push({ type: "text", text: " " });
    for (let i = node.content.length - 1; i >= 0; i--) stack.push(node.content[i]);
  }
  plain = collapse(plain).trimEnd();
  const points = [...plain];
  return points.length > PREVIEW_EXCERPT_MAX ? `${points.slice(0, PREVIEW_EXCERPT_MAX).join("").trimEnd()}…` : plain;
}
