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
  type HistoryAnswer,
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
  type PageValues,
  type RevealItem,
  type RevealItemKind,
  type SharedAudience,
  type TrashRow,
} from "#shared/pages.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { bodyHandles } from "#shared/editor/handles.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import type { PageImage } from "#shared/images.ts";
import type { LiveFacts, LiveSecret } from "#shared/live/messages.ts";
import { PAGE_TYPE_KEYS, type PageType } from "#shared/pageTypes.ts";
import { KNOWS_PAGE_SIZE, type KnowsEntriesAnswer, type KnowsEntry, type KnowsMember } from "#shared/whoKnows.ts";
import type { Queryable } from "../auth/tx.ts";
import { readableImage, type ReadableImage } from "../images/paths.ts";
import { marksOf, viewerDoc, viewerSentence, type LabelTarget } from "./labels.ts";
import { UNREADABLE_STRUCTS } from "./structs.ts";
import { VALUE_AT } from "./time.ts";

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
 * A chosen list as its current Players leave it, by display name, as a DM
 * reads it (docs/design/m4-audiences.md, section 2, D-261223-44, rule 4).
 * A leave's cleanup may still name somebody who left or stopped being a
 * Player, which lets them read nothing, so no answer shows or counts such
 * a name, and the DM's next change, which sends back what it showed,
 * compares equal. An expression over a row's alias.
 */
const READERS_JSON = (i: string) => `(select coalesce(json_agg(json_build_object('id', m.account_id, 'displayName', u.display_name) order by u.display_name, m.account_id), '[]'::json)
                 from campaign_members m join users u on u.id = m.account_id
                where m.campaign_id = ${i}.campaign_id and m.role = 'player' and m.account_id = any(${i}.readers))`;

/**
 * An audience's kind as its current Players leave it: a chosen list with
 * none of them left is the DMs', as its cleanup will store it, and reads
 * the same meanwhile, since only a Player it names reads beyond the DMs.
 * An expression over a row's alias.
 */
const SHOWN_KIND = (i: string) => `case when ${i}.audience = 'chosen'
                   and not exists (select 1 from campaign_members m where m.campaign_id = ${i}.campaign_id and m.role = 'player' and m.account_id = any(${i}.readers))
              then 'dms' else ${i}.audience end`;

/**
 * A page's audience as its reader may read it (section 5.3), shaped by
 * `hoard_viewer_role()` in the statement, so the shape follows the viewer
 * the policies read for: the chosen Players by name for a DM, each a
 * current Player and so a member, `you` for a chosen Player, and the kind
 * alone for anyone else. A reader who is no DM never receives a reader's
 * ID, nor whether anyone else reads it (D-261206-14). Columns over `p`.
 */
const AUDIENCE = `${SHOWN_KIND("p")} as audience,
            (select hoard_viewer_role()) = 'dm' as audience_dm,
            (p.audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(p.readers)) as audience_you,
            case when (select hoard_viewer_role()) = 'dm' then ${READERS_JSON("p")} end as audience_readers`;

type AudienceRow = { audience: Audience; audience_dm: boolean; audience_you: boolean; audience_readers: Array<{ id: string; displayName: string }> | null };

function audienceOf(row: AudienceRow): PageAudience {
  if (row.audience_dm) return { kind: row.audience, readers: row.audience_readers ?? [] };
  if (row.audience_you) return { kind: "chosen", you: true };
  return { kind: row.audience };
}

/**
 * A secret's or a true value's audience as its reader may read it
 * (docs/design/m4-audiences.md, sections 4, 5.9 and 5.12, D-261206-21): the
 * kind with the chosen Players by name for a DM, `you` for a chosen Player
 * it lists, and nothing for anyone else, who reads it as the party does,
 * as ordinary text. Columns over the item's alias, `i`.
 */
const ITEM_AUDIENCE = (i: "s" | "v") => `(select hoard_viewer_role()) = 'dm' as audience_dm,
            (${i}.audience = 'chosen' and (select hoard_viewer_role()) = 'player' and (select hoard_viewer_id()) = any(${i}.readers)) as audience_you,
            case when (select hoard_viewer_role()) = 'dm' then ${SHOWN_KIND(i)} end as audience,
            case when (select hoard_viewer_role()) = 'dm' then ${READERS_JSON(i)} end as audience_readers`;

const SECRET_AUDIENCE = ITEM_AUDIENCE("s");

/**
 * When a page last changed for its viewer (docs/design/m4-audiences.md,
 * section 5.3, M4-SEC-12): the newest of its row's own time and those of
 * the secrets, order changes, true values and deleted secrets' stamps the
 * policies let the viewer read, so a change confined to a secret a reader
 * cannot read, or to the order of two secrets they do not both read, moves
 * nothing of theirs, and a secret they read that **Delete secret** took
 * moves theirs alone (M4C2-SEC-05). An expression over a page's alias.
 */
export const VIEWER_UPDATED_AT = (p: string) => `greatest(${p}.updated_at,
            (select max(s.updated_at) from page_secrets s where s.campaign_id = ${p}.campaign_id and s.page_id = ${p}.id),
            (select max(o.changed_at) from secret_order_changes o where o.campaign_id = ${p}.campaign_id and o.page_id = ${p}.id),
            (select max(v.updated_at) from page_true_values v where v.campaign_id = ${p}.campaign_id and v.page_id = ${p}.id),
            (select max(t.stamped_at) from secret_stamps t where t.campaign_id = ${p}.campaign_id and t.page_id = ${p}.id))`;

/**
 * The title a viewer reads of a page (docs/design/m4-audiences.md, section
 * 5.10): its real name, the true value of `title`, when the policies let
 * them read it, else the page row's title, the alias where one stands. An
 * expression over a page's alias.
 */
export const VIEWER_TITLE = (p: string) =>
  `coalesce((select v.value #>> '{}' from page_true_values v where v.campaign_id = ${p}.campaign_id and v.page_id = ${p}.id and v.part = 'title'), ${p}.title)`;

/**
 * A field's value as a viewer reads it (section 5.10): its true value when
 * the policies let them read it, else its page-wide row, else null, so a
 * field only some read is no field at all to anyone else. `key` is a
 * fixed key of this file, never a request's. An expression over a page's
 * alias, as jsonb.
 */
const VIEWER_FIELD = (p: string, key: "status" | "other_names") =>
  `coalesce((select v.value from page_true_values v where v.campaign_id = ${p}.campaign_id and v.page_id = ${p}.id and v.part = '${key}'),
            (select f.value from page_fields f where f.campaign_id = ${p}.campaign_id and f.page_id = ${p}.id and f.key = '${key}'))`;

/** The Status mark a viewer reads of a page, as text: the value they read, so a death the DM keeps secret marks nothing for players. */
const VIEWER_STATUS = (p: string) => `(${VIEWER_FIELD(p, "status")} #>> '{}')`;

/** Who sees the Status of a page's row where that is not everyone who sees the page, which is told to a DM and in no preview (section 5.3). Joined as `st` to the rows sent. */
const STATUS_AUDIENCE = (p: string) => `left join page_true_values st on (select hoard_viewer_role()) = 'dm' and st.campaign_id = ${p}.campaign_id and st.page_id = ${p}.id and st.part = 'status' and st.audience <> 'party'`;
const STATUS_AUDIENCE_COLUMNS = `${SHOWN_KIND("st")} as status_audience, case when st.audience = 'chosen' then ${READERS_JSON("st")} end as status_readers`;
type StatusAudienceRow = { status_audience: Audience | null; status_readers: AudienceRow["audience_readers"] };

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

/**
 * The IDs of the stored secrets of a page the writer reads that a save's
 * document did not send (docs/design/m4-audiences.md, section 5.9,
 * M4C2-SEC-06), in the body's order: what the save kept without its
 * document holding it, which the save's answer names so the editor shows
 * it again. Only the body save asks, after its writer check, so a DM reads
 * every ID. The order is the secrets' places, not their IDs, so two pages
 * alike but for their secrets' IDs, as a copy and its original, answer
 * alike.
 */
export async function projectKept(q: Queryable, campaignId: string, pageId: string, sent: readonly string[]): Promise<string[]> {
  const { rows } = await q.query<{ id: string }>("select s.id from page_secrets s where s.campaign_id = $1 and s.page_id = $2 and not (s.id = any($3::uuid[])) order by s.at, s.place, s.id", [campaignId, pageId, sent]);
  return rows.map((r) => r.id);
}

/**
 * A page's stored body state when its stored JSON equals `body`, which the
 * body save keeps, so the anchors it builds for the secrets are built in
 * that state (docs/design/m5-coediting.md, section 1, D-261225-6). Null
 * otherwise, and for a state the counting step found does not decode,
 * which a room builds again from the JSON, anchors and all. Only the body
 * save asks, under the page's lock, before its update.
 */
export async function projectKeptBodyState(q: Queryable, campaignId: string, pageId: string, body: string): Promise<Buffer | null> {
  const { rows } = await q.query<{ state: Buffer | null }>(
    `select p.body_ydoc as state from pages p where p.campaign_id = $1 and p.id = $2 and p.body = $3::jsonb and p.ydoc_structs is distinct from ${UNREADABLE_STRUCTS}`,
    [campaignId, pageId, body],
  );
  return rows[0]?.state ?? null;
}

/** A page's audience alone, as the audience route answers it, or null when the scope reads no such page. */
export async function projectAudience(q: Queryable, campaignId: string, pageId: string): Promise<PageAudience | null> {
  const { rows } = await q.query<AudienceRow>(`select ${AUDIENCE} from pages p where p.campaign_id = $1 and p.id = $2`, [campaignId, pageId]);
  const row = rows[0];
  return row ? audienceOf(row) : null;
}

/**
 * The audience of a page or of one of its items, as the audience route
 * answers it (docs/design/m4-audiences.md, section 5.12): a secret's or a
 * true value's in the shape its reader may read it, which is a DM's for
 * the route's only asker, or null when the scope reads no such item.
 */
export async function projectItemAudience(q: Queryable, campaignId: string, pageId: string, item: RevealItem): Promise<PageAudience | null> {
  if (item.kind === "page") return projectAudience(q, campaignId, pageId);
  const { rows } =
    item.kind === "secret"
      ? await q.query<ItemAudienceRow>(`select ${SECRET_AUDIENCE} from page_secrets s where s.campaign_id = $1 and s.page_id = $2 and s.id = $3`, [campaignId, pageId, item.id])
      : await q.query<ItemAudienceRow>(`select ${ITEM_AUDIENCE("v")} from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = $3`, [campaignId, pageId, item.kind === "title" ? "title" : item.key]);
  const row = rows[0];
  if (!row) return null;
  if (row.audience_dm && row.audience !== null) return { kind: row.audience, readers: row.audience_readers ?? [] };
  if (row.audience_you) return { kind: "chosen", you: true };
  return { kind: "party" };
}

type ItemAudienceRow = { audience_dm: boolean; audience_you: boolean; audience: SharedAudience | null; audience_readers: Array<{ id: string; displayName: string }> | null };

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
 * (server/pages/coverPlans.itest.ts) counts its loops. Where an alias
 * stands, the page's face is its true cover, read under the real name, so
 * a viewer who reads the real name reads it, and anyone else the page-wide
 * cover, if any (docs/design/m4-audiences.md, section 5.10). Each part is
 * its own lookup, so each uses its own partial index, and the true cover
 * comes first.
 */
const COVER = (page: string) => `left join lateral (
         select c.cover_id, c.cover_width, c.cover_height, c.cover_x, c.cover_y from (
           select 0 as rank, a.id as cover_id, a.width as cover_width, a.height as cover_height, u.focus_x as cover_x, u.focus_y as cover_y
             from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
            where u.campaign_id = ${page}.campaign_id and u.page_id = ${page}.id and u.part = 'true_cover'
           union all
           select 1, a.id, a.width, a.height, u.focus_x, u.focus_y
             from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
            where u.campaign_id = ${page}.campaign_id and u.page_id = ${page}.id and u.part = 'cover') c
         order by c.rank limit 1) cover on true`;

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
    `select p.id, p.type, ${VIEWER_TITLE("p")} as title, p.body, case when ${CAN_EDIT} then p.body_rev end as body_rev, ${VIEWER_UPDATED_AT("p")} as updated_at,
            p.trashed_at is not null as trashed, ${CAN_EDIT} as can_edit,
            case when ${WRITES_BY_ROLE} then ${TRASHED_BY} end as trashed_by, case when ${WRITES_BY_ROLE} then ${PURGE_AT} end as purge_at,
            ${AUDIENCE}
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) return null;
  // Every mention's and pages field entry's text is its stored label, a page-wide name every reader of the page may
  // read, never a name rewritten for this viewer: a writer's editor turns a mention whose target leaves its map into
  // that text, which every reader then reads. The live name comes from the link map, which every view draws a live
  // target from (docs/design/m4-audiences.md, sections 5.3 and 5.11, As built of milestone 4c's commit 3's review fixes).
  const values = await projectValues(q, campaignId, pageId);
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
    ...(values === undefined ? {} : { values }),
    ...(row.can_edit ? { labels: await projectLabels(q, campaignId, pageId) } : {}),
  };
}

/**
 * What the live socket holds of each open page for its viewer
 * (docs/design/m5-coediting.md, sections 2, 5.3 and 5.9), read in one
 * statement for every page the viewer has open, so an open and each
 * recheck and 60-second check ask once a viewer: whether the policies let
 * the viewer read the page, whether it opens in edit mode, which is W, no
 * preview and the page outside the trash (D-261222-150), what took a
 * writer's edit mode when it has none, the page's revision for a writer,
 * as `bodyRev` goes (M5D-OPUS-43), and the secrets the viewer reads, by
 * `at` and then their place, with their anchors. A page missing from the
 * answer is one the viewer may not read, for whatever reason, which the
 * socket answers `gone` (D-261222-119). It reads no document's state,
 * only each history the viewer reads, the body's and each secret's, so a
 * subscription that holds a document of another history learns that its
 * JSON was written outside a store (docs/design/m5-coediting.md, section 1).
 */
export type LiveAccess = {
  edit: boolean;
  why: "trashed" | "archived" | "role" | null;
  rev: number | null;
  secrets: LiveSecret[];
  /** The body's history, and each secret's the viewer reads, by ID, null for a document with none. */
  histories: { body: string | null; secrets: Map<string, string | null> };
};

export async function projectLive(q: Queryable, campaignId: string, pageIds: readonly string[]): Promise<Map<string, LiveAccess>> {
  const { rows } = await q.query<{ id: string; can_edit: boolean; writes_by_role: boolean; trashed: boolean; archived: boolean; rev: number | null; history: string | null; secret_ids: string[]; anchors: Buffer[]; secret_histories: string[] }>(
    `select p.id, ${CAN_EDIT} as can_edit, ${WRITES_BY_ROLE} as writes_by_role, p.trashed_at is not null as trashed,
            exists (select 1 from campaigns c where c.id = p.campaign_id and c.archived_at is not null) as archived,
            case when ${CAN_EDIT} then p.body_rev end as rev, p.ydoc_id::text as history,
            array(select s.id::text from page_secrets s where s.campaign_id = p.campaign_id and s.page_id = p.id order by s.at, s.place, s.id) as secret_ids,
            array(select s.anchor from page_secrets s where s.campaign_id = p.campaign_id and s.page_id = p.id order by s.at, s.place, s.id) as anchors,
            array(select coalesce(s.ydoc_id::text, '') from page_secrets s where s.campaign_id = p.campaign_id and s.page_id = p.id order by s.at, s.place, s.id) as secret_histories
       from pages p where p.campaign_id = $1 and p.id = any($2::uuid[])`,
    [campaignId, [...pageIds]],
  );
  const answer = new Map<string, LiveAccess>();
  for (const r of rows) {
    const edit = r.can_edit && !r.trashed;
    // A writer by role who cannot edit lost it to the trash, the archive or, in a campaign still open, a change of role.
    const why = edit ? null : r.trashed && r.can_edit ? "trashed" : r.archived && r.writes_by_role ? "archived" : "role";
    const secrets = new Map(r.secret_ids.map((id, i) => [id, r.secret_histories[i] || null]));
    answer.set(r.id, { edit, why, rev: r.rev, secrets: r.secret_ids.map((id, i) => ({ id, anchor: Buffer.from(r.anchors[i]!).toString("base64") })), histories: { body: r.history, secrets } });
  }
  return answer;
}

/**
 * A document's stored state with its history and struct counts, `build` the count its history began with, the base of
 * its compaction bound (D-261222-40), and for a room's load its JSON.
 */
export type StoredDocument = { state: Buffer | null; history: string | null; structs: number | null; json: BodyJson | null; build?: number | null };

/** A page's stored documents: its revision, its body, and each secret read, by ID, with its `at`, its place among those at its `at` and its anchor, in page order. */
export type StoredDocuments = { rev: number; ownerId: string | null; body: StoredDocument; secrets: Map<string, StoredDocument & { at: number; place: number; anchor: Buffer }> };

/**
 * A page's stored documents as its viewer reads them under the policies
 * (docs/design/m5-coediting.md, sections 1 and 5.3, Appendix J): a
 * reader's open reads the states of the documents it reads, `secrets`
 * naming them, and a writer's room load reads every document with its
 * JSON, which a build needs, holding the page's row as a save does, so a
 * load and a save never interleave. Null for a page the viewer may not
 * read.
 */
export async function projectDocuments(q: Queryable, campaignId: string, pageId: string, opts: { json: boolean; secrets: readonly string[] | null; lock: boolean }): Promise<StoredDocuments | null> {
  const page = await q.query<{ body_rev: number; owner_id: string | null; body_ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; body: BodyJson | null }>(
    `select p.body_rev, p.owner_id::text as owner_id, p.body_ydoc, p.ydoc_id::text as ydoc_id, p.ydoc_structs, p.ydoc_build_structs, ${opts.json ? "p.body" : "null::jsonb as body"}
       from pages p where p.campaign_id = $1 and p.id = $2${opts.lock ? " for no key update" : ""}`,
    [campaignId, pageId],
  );
  const row = page.rows[0];
  if (!row) return null;
  const secrets = await q.query<{ id: string; at: number; place: number; anchor: Buffer; ydoc: Buffer | null; ydoc_id: string | null; ydoc_structs: number | null; ydoc_build_structs: number | null; body: BodyJson | null }>(
    `select s.id::text as id, s.at, s.place, s.anchor, s.ydoc, s.ydoc_id::text as ydoc_id, s.ydoc_structs, s.ydoc_build_structs, ${opts.json ? "s.body" : "null::jsonb as body"}
       from page_secrets s where s.campaign_id = $1 and s.page_id = $2 and ($3::uuid[] is null or s.id = any($3::uuid[])) order by s.at, s.place, s.id`,
    [campaignId, pageId, opts.secrets === null ? null : [...opts.secrets]],
  );
  const doc = (state: Buffer | null, history: string | null, structs: number | null, build: number | null, json: BodyJson | null): StoredDocument => ({ state, history, structs, build, json });
  return {
    rev: row.body_rev,
    ownerId: row.owner_id,
    body: doc(row.body_ydoc, row.ydoc_id, row.ydoc_structs, row.ydoc_build_structs, row.body),
    secrets: new Map(secrets.rows.map((r) => [r.id, { ...doc(r.ydoc, r.ydoc_id, r.ydoc_structs, r.ydoc_build_structs, r.body), at: r.at, place: r.place, anchor: r.anchor }])),
  };
}

/** A page's facts for its viewer, as a page's answer gives them: its links and images, and for a writer the stored labels. */
export async function projectLiveFacts(q: Queryable, campaignId: string, pageId: string, writer: boolean): Promise<LiveFacts> {
  const links = await projectLinks(q, campaignId, pageId);
  const images = await projectImages(q, campaignId, pageId);
  return writer ? { links, images, labels: await projectLabels(q, campaignId, pageId) } : { links, images };
}

/**
 * The stored label of each link row of a page that has one, by handle,
 * attached or detached, read under the policies: each mention's, its
 * body's and its secrets', and each pages field entry's, a value's only
 * some read among them, whose row the policies read under that value's
 * audience. A page link's row holds none. Handles are unique within a
 * page, so one map holds them all. It is what a writer's editor sets each
 * mention's text to, outside its history, so an editor opened before
 * another DM hid a name holds no name that is hidden now
 * (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-8), and what the
 * screen sets each mention's and entry's stored text to, so an answer
 * that brings a newer map and no fields, as a body save's does, never
 * leaves an entry holding a name from before a hide (M4C3-SOL-07). Only a
 * writer's answers carry it, as `bodyRev` goes.
 */
export async function projectLabels(q: Queryable, campaignId: string, pageId: string): Promise<Record<string, string>> {
  const { rows } = await q.query<{ handle: string; label: string }>(
    "select l.id as handle, l.label from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.label is not null order by l.id",
    [campaignId, pageId],
  );
  return Object.fromEntries(rows.map((r) => [r.handle, r.label]));
}

/**
 * The title the viewer reads for the target of each attached handle of a
 * readable page, by handle, by the link map's rule: a target they read
 * outside the trash (docs/design/m4-audiences.md, section 5.11,
 * D-261206-35). What each mention of a preview's excerpt shows them. A
 * target they cannot read, one in the trash and one deleted for good have
 * no entry, so its text stays its stored label, a page-wide name.
 */
export async function linkTitles(q: Queryable, campaignId: string, pageId: string): Promise<Map<string, string>> {
  const { rows } = await q.query<{ handle: string; title: string }>(
    `select l.id as handle, ${VIEWER_TITLE("t")} as title
       from page_links l join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id and t.trashed_at is null
      where l.campaign_id = $1 and l.source_page_id = $2 and l.detached_at is null`,
    [campaignId, pageId],
  );
  return new Map(rows.map((r) => [r.handle, r.title]));
}

/**
 * What a DM reads beside a page's own values (docs/design/m4-audiences.md,
 * section 5.10): the alias while a real name stands apart, the page-wide
 * value of each field that has a narrower one, and each narrower value's
 * part and audience, with the chosen Players by name and which value it
 * is, and how many other
 * DM pages an alias would rewrite, for its step. Undefined for any
 * viewer but a DM, the previews included, so a reader's answer holds one
 * value of each part and nothing of what they do not read, and for a page
 * with an owner, which holds no such value (B3-FABLE-2, M4C3-ASTRA-06).
 */
export async function projectValues(q: Queryable, campaignId: string, pageId: string): Promise<PageValues | undefined> {
  const { rows } = await q.query<{ dm: boolean; title: string; aliased: boolean; parts: PageValues["parts"] | null; fields: Record<string, FieldValue> | null; linked_from: number | null }>(
    `select (select hoard_viewer_role()) = 'dm' and p.owner_id is null as dm, p.title,
            exists (select 1 from page_true_values v where v.campaign_id = p.campaign_id and v.page_id = p.id and v.part = 'title') as aliased,
            (select json_agg(json_build_object('part', v.part, 'audience', ${SHOWN_KIND("v")}, 'readers', ${READERS_JSON("v")}, 'valueAt', ${VALUE_AT("v")}) order by v.part)
               from page_true_values v where v.campaign_id = p.campaign_id and v.page_id = p.id) as parts,
            (select json_object_agg(f.key, f.value order by f.key) from page_fields f
              where f.campaign_id = p.campaign_id and f.page_id = p.id
                and exists (select 1 from page_true_values v where v.campaign_id = f.campaign_id and v.page_id = f.page_id and v.part = f.key)) as fields,
            -- The other DM pages that will show an alias, each outside the trash holding an attached link to this page
            -- with a label (B3-FABLE-7, M4C3-SOL-05). Counted for a DM alone, the only reader of it (Opus's round 2).
            case when (select hoard_viewer_role()) = 'dm' and p.owner_id is null then
              (select count(distinct l.source_page_id)::int from page_links l join pages s on s.campaign_id = l.campaign_id and s.id = l.source_page_id
                where l.campaign_id = p.campaign_id and l.target_page_id = p.id and l.label is not null and l.detached_at is null
                  and s.owner_id is null and s.trashed_at is null and s.id <> p.id)
            end as linked_from
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row?.dm) return undefined;
  return { alias: row.aliased ? row.title : null, fields: row.fields ?? {}, parts: row.parts ?? [], linkedFrom: row.linked_from ?? 0 };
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
 * none or one the scope cannot read. A true cover the viewer reads, with
 * the real name, stands in for the page-wide one (docs/design/m4-audiences.md,
 * section 5.10).
 */
export async function projectCover(q: Queryable, campaignId: string, pageId: string): Promise<PageCover | null> {
  const { rows } = await q.query<{ id: string; width: number; height: number; phone: boolean; focus_x: number; focus_y: number; description: string }>(
    `select a.id, a.width, a.height, a.phone, u.focus_x, u.focus_y, u.description
       from asset_uses u join assets a on a.campaign_id = u.campaign_id and a.id = u.asset_id
      where u.campaign_id = $1 and u.page_id = $2 and u.part in ('cover', 'true_cover')
      order by u.part = 'true_cover' desc limit 1`,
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

/** A page's properties and link map without its body, as a write of them answers, with a writer's labels and a real name's cover, or null when the scope reads no such page. */
export async function projectProperties(q: Queryable, campaignId: string, pageId: string): Promise<{ properties: PageProperties; links: LinkMap; labels?: Record<string, string> } | null> {
  const { rows } = await q.query<Pick<PageRow, "id" | "type" | "title" | "updated_at" | "can_edit">>(
    `select p.id, p.type, ${VIEWER_TITLE("p")} as title, ${VIEWER_UPDATED_AT("p")} as updated_at, ${CAN_EDIT} as can_edit from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) return null;
  const values = await projectValues(q, campaignId, pageId);
  return {
    properties: {
      id: row.id,
      type: row.type,
      title: row.title,
      fields: await projectFields(q, campaignId, pageId),
      updatedAt: row.updated_at.toISOString(),
      ...(values === undefined ? {} : { values }),
      // After the values, so a cover changed between the two reads comes with a time that is no longer the name's, which
      // refuses a share, and never the other way round.
      ...(values?.alias == null ? {} : { cover: await projectCover(q, campaignId, pageId) }),
    },
    links: await projectLinks(q, campaignId, pageId),
    // With the link map, as a read carries them, so the editor never takes a map whose live targets left it without the
    // labels its mentions then turn into (docs/design/m4-audiences.md, section 5.11, M4C3-OPUS-13).
    ...(row.can_edit ? { labels: await projectLabels(q, campaignId, pageId) } : {}),
  };
}

/**
 * A readable page's fields as its viewer reads them, `{key: value}`, by
 * key (docs/design/m4-audiences.md, section 5.10): each field's true value
 * where the policies let the viewer read one, else its page-wide value,
 * and a field only some read is no field at all to anyone else. The fields
 * policy reads them only through their page's R. Each pages field entry's
 * text is its stored label, a page-wide name, and the panel draws a live
 * target from the link map (section 5.11).
 */
export async function projectFields(q: Queryable, campaignId: string, pageId: string): Promise<Record<string, FieldValue>> {
  const { rows } = await q.query<{ key: string; value: FieldValue; narrow: boolean }>(
    `select f.key, f.value, false as narrow from page_fields f where f.campaign_id = $1 and f.page_id = $2
      union all
     select v.part, v.value, true from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part <> 'title'`,
    [campaignId, pageId],
  );
  const pageWide = new Map<string, FieldValue>();
  const narrower = new Map<string, FieldValue>();
  for (const row of rows) (row.narrow ? narrower : pageWide).set(row.key, row.value);
  const fields: Record<string, FieldValue> = {};
  for (const key of [...new Set([...pageWide.keys(), ...narrower.keys()])].sort()) fields[key] = narrower.get(key) ?? pageWide.get(key)!;
  return fields;
}

/**
 * A page's Other names as every reader of it reads them, the page-wide
 * list, none for a page with no row, read under the policies: what a
 * names write compares its base with, and answers `409 names_changed` with
 * (docs/design/m4-audiences.md, section 5.8). `part` names the list only
 * the DMs read, the true value of `other_names`, for `trueNamesBase`.
 */
export async function projectNames(q: Queryable, campaignId: string, pageId: string, part: "page" | "true"): Promise<string[]> {
  const { rows } = await q.query<{ value: unknown }>(
    part === "page"
      ? "select f.value from page_fields f where f.campaign_id = $1 and f.page_id = $2 and f.key = 'other_names'"
      : "select v.value from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part = 'other_names'",
    [campaignId, pageId],
  );
  const value = rows[0]?.value;
  return Array.isArray(value) ? value.filter((n): n is string => typeof n === "string") : [];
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
    `select l.id as handle, t.id as page_id, ${VIEWER_TITLE("t")} as title, t.type, ${VIEWER_STATUS("t")} as status, l.source_part as part, ${COVER_COLUMNS}
       from page_links l
       join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id and t.trashed_at is null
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
    `select p.id, ${VIEWER_TITLE("p")} as title, p.type, p.trashed_at, ${TRASHED_BY} as trashed_by, ${PURGE_AT} as purge_at, ${COVER_COLUMNS}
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
 * A page's history for a DM (docs/design/m4-audiences.md, sections 5.5 and
 * 5.12): the changes of its audience and of its items', a secret's, its
 * real name's and its fields' values', newest first by `seq`, the order
 * they took the page's lock (OPUS-30), at most 500, each with its item,
 * who made it and the Players on each side by name while they are still
 * members, else null for "a former member". A secret's changes go with
 * it. History reads only to a DM, as its read policy says, and the page
 * under R. `trimmed` says whether the campaign's history ever lost a
 * change to its trim (`hoard_history_trimmed()`, B4-FABLE-20), read in
 * the same statement as the changes, so no trim can commit between the
 * two reads and leave a history it cut answered as whole. Null when the
 * scope reads no such page.
 */
export async function projectHistory(q: Queryable, campaignId: string, pageId: string): Promise<HistoryAnswer | null> {
  const { rowCount } = await q.query("select 1 from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
  if (rowCount !== 1) return null;
  // One row with no change when none is kept, so the mark always comes back.
  const { rows } = await q.query<{
    trimmed: boolean;
    id: string | null;
    item: RevealItemKind;
    secret_id: string | null;
    field_key: string | null;
    at: Date;
    by: string | null;
    from_audience: Audience;
    to_audience: Audience;
    from_readers: HistoryAudience["readers"];
    to_readers: HistoryAudience["readers"];
  }>(
    `select m.trimmed, c.* from (select hoard_history_trimmed() as trimmed) m
       left join lateral (
         select r.seq, r.id, r.item, r.secret_id, r.field_key, r.at, ${MEMBER_NAME("r.by_id")} as by, r.from_audience, r.to_audience,
                ${HISTORY_READERS("from_readers")} as from_readers, ${HISTORY_READERS("to_readers")} as to_readers
           from reveals r where r.campaign_id = $1 and r.page_id = $2
          order by r.seq desc limit ${HISTORY_MAX}) c on true
      order by c.seq desc`,
    [campaignId, pageId],
  );
  const changes = rows.flatMap((r): HistoryChange[] =>
    r.id === null
      ? []
      : [
          {
            id: r.id,
            item: r.item,
            ...(r.secret_id === null ? {} : { secretId: r.secret_id }),
            ...(r.field_key === null ? {} : { key: r.field_key }),
            at: r.at.toISOString(),
            by: r.by,
            from: { kind: r.from_audience, readers: r.from_readers },
            to: { kind: r.to_audience, readers: r.to_readers },
          },
        ],
  );
  return { changes, trimmed: rows[0]?.trimmed === true };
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
 * Who knows what for one member (docs/design/m4-audiences.md, sections 5.5
 * and 5.12, D-261206-16, D-261206-39), as the DM reads it under the
 * policies, in two parts, each newest first, 100 entries a request, paged
 * by the last entry's key. An entry is a DM page, or one of its items: a
 * secret, its real name or a field's value only some read, each with its
 * page.
 *
 * - **Reads now:** each DM page the member reads now, from its current
 *   audience, readers and trash, never from history, so a page whose
 *   history was trimmed is still listed, and each item of such a page
 *   whose own audience lets them read it. It is dated by the change of it
 *   that gave it to them, the newest kept that let them read it when the
 *   one before did not, unless a change kept since took it away. Otherwise
 *   its change is null, "Shared before the history kept".
 * - **No longer reads:** each DM page they do not read now that a change
 *   kept in history let them read, before it or after it, dated by the
 *   newest such change: a hide, or the share before they left and
 *   rejoined, or before the page went to the trash. An item is listed the
 *   same way by its own changes, while the page still holds it, and only
 *   when the page and the item reached them at the same time: replayed in
 *   `seq` order, the order the changes took the page's lock, some stretch
 *   between two changes let them read both (M4C4-ASTRA-06). So a secret
 *   revealed to them before the page was shared with them, and hidden
 *   again before it was, is not theirs to remember. A departure writes no
 *   history, so a stretch after a share they left still counts as theirs,
 *   which errs toward "may remember".
 *
 * A change to the party counts for every Player, those who joined later
 * included, since they read the page now (section 5.5). The member must be
 * a Player of the campaign now, else `"not_a_player"`, read in the same
 * statement as the list: a leave committed between two statements would
 * let the list read the lists a cleanup has not reached yet as theirs
 * (LEAVE-SOL-02). So must the asker be a DM, else `"not_a_dm"`: the
 * policies would still give one made a Player just before it the entries
 * a Player reads, with who else reads them and which value each is of
 * (MFL-SOL-14). The cursor's place is read in the same statement too, so
 * the next request starts after it as it stands then, and `"no_cursor"`
 * answers a cursor that names no entry of the member's list.
 *
 * A Player's list leaves out what the party reads now, which the party's
 * own list says once for them all. `counts` says how many entries each
 * part holds, whatever this request sends of them.
 */
export async function projectWhoKnows(q: Queryable, campaignId: string, member: string | null, after?: string): Promise<KnowsEntriesAnswer | "no_cursor" | "not_a_player" | "not_a_dm"> {
  const { rows: answered } = await q.query<
    {
      dm: boolean;
      player: boolean;
      count_reads: number;
      count_hidden: number;
      id: string;
      entry: string;
      item: RevealItemKind;
      ikey: string;
      title: string;
      type: PageType;
      reads: boolean;
      trashed: boolean;
      at: Date | null;
      hidden: boolean | null;
      via: "party" | "chosen" | null;
      item_audience: { kind: SharedAudience; readers: Array<{ id: string; displayName: string }> } | null;
      value_at: string | null;
      value: FieldValue | null;
      secret_body: unknown;
    } & AudienceRow &
      CoverColumns
  >(WHO_KNOWS_SQL, [
    campaignId,
    member,
    after ?? null,
    // The cursor's own row comes back first when it still places, so a page after it reads one more.
    KNOWS_PAGE_SIZE + (after === undefined ? 1 : 2),
  ]);
  const first = answered[0];
  if (first?.dm !== true) return "not_a_dm";
  if (!first.player) return "not_a_player";
  // Every row carries the counts, the cursor's own too, which may be the last one left.
  const counts = { reads: first.count_reads, hidden: first.count_hidden };
  // A Player with nothing listed comes back as the one row that carries the check, with no entry.
  const rows = first.entry === null ? [] : answered;
  if (after !== undefined) {
    if (rows[0]?.entry !== after) return "no_cursor";
    rows.shift();
  }
  const more = rows.length > KNOWS_PAGE_SIZE;
  const sent = rows.slice(0, KNOWS_PAGE_SIZE);
  // Each secret's mentions and each value's pages read as the DM reads their targets, as a preview's excerpt and the page
  // do, in one statement for every entry sent (M4C4-FABLE-10).
  const titles = await markTitles(
    q,
    campaignId,
    sent.flatMap((r) => (r.item === "secret" ? bodyHandles(r.secret_body) : r.item === "field" ? pagesOf(r.value).map((entry) => entry.link) : []).map((handle) => ({ source: r.id, handle }))),
  );
  const entries: KnowsEntry[] = sent.map((r) => ({
    entry: r.entry,
    item: r.item,
    ...(r.item === "secret" ? { secretId: r.ikey, excerpt: excerptOf(viewerDoc(r.secret_body, titles.get(r.id) ?? new Map()), KNOWS_EXCERPT_MAX) } : {}),
    ...(r.item === "field" ? { key: r.ikey, ...(r.value === null ? {} : { value: saidValue(r.value, titles.get(r.id) ?? new Map()) }) } : {}),
    ...(r.value_at === null ? {} : { valueAt: r.value_at }),
    pageId: r.id,
    title: r.title,
    type: r.type,
    reads: r.reads,
    trashed: r.trashed,
    audience: r.item === "page" || r.item_audience === null ? audienceOf(r) : r.item_audience,
    change: r.at === null || r.hidden === null || r.via === null ? null : { at: r.at.toISOString(), hidden: r.hidden, via: r.via },
    cover: listCover(r),
  }));
  return { entries, after: more ? (entries.at(-1)?.entry ?? null) : null, counts };
}

/** The pages a value names, or none for a value of any other kind. */
function pagesOf(value: FieldValue | null): Array<{ link: string; text: string }> {
  return Array.isArray(value) ? value.filter((entry) => typeof entry !== "string") : [];
}

/** A value as **Who knows what** says it: each page it names by its name now, or by its stored text where that is out of reach, as the page's field shows it. */
function saidValue(value: FieldValue, titles: ReadonlyMap<string, string>): string | number | string[] {
  return Array.isArray(value) ? value.map((entry) => (typeof entry === "string" ? entry : (titles.get(entry.link) ?? entry.text))) : value;
}

/** How much of a secret's words its entry in Who knows what carries, so the DM tells two secrets of a page apart. */
const KNOWS_EXCERPT_MAX = 80;

/**
 * Who knows what's statement, apart so the plan tests and the probe read
 * the same text. `$1` is the campaign, `$2` the member or null for the
 * party, `$3` the cursor's entry or null, and `$4` how many rows to read.
 *
 * Every step is linear in what the campaign holds, whatever the
 * statistics say (WHO-KNOWS-SLOW, B4-FABLE-16). The read policy on
 * `reveals` is estimated to keep a two-hundredth of its rows, so with
 * statistics fresh or lagging the planner takes any set of changes for a
 * few rows, and a join of two such sets ran as a nested loop over tens of
 * millions of pairs. So no set of changes or entries meets another in a
 * join: `hist` reads the campaign's changes in one scan, sorts them once
 * by page, item and `seq`, the order the changes took the page's lock
 * (OPUS-30), and folds each item's changes, the page's own among them,
 * into one row. Reading each page's changes by a lookup of its own was
 * rejected: with no statistics the planner read every change of the
 * campaign again for each page. server/pages/whoKnowsPlan.itest.ts bounds
 * the rows the plan reads. Each item's row holds:
 *
 * - `gave`, `took` and `last`: the newest change that let the member read
 *   the item when the one before did not, the newest that took it away,
 *   and the newest that let them read it before it or after it, with the
 *   time and side of the two that can date an entry.
 * - `lets_at`: the stretches of `seq` in which the item let them read it,
 *   before its first change as that change found it, and from each change
 *   to its next as the change left it, so a departure, which writes no
 *   history, ends a stretch only at the next change.
 *
 * `ent` puts each item's row beside the item as it stands, a DM page, a
 * secret or a value only some read, by a group rather than a join, and
 * `paged` gives each row its page's state over a window of the page. An
 * item no longer read is listed only when its page's stretches and its own
 * overlap (M4C4-ASTRA-06), and a page with no change kept lets them read
 * it throughout as it does now. An entry's key is its page's ID, and for
 * an item the page's ID with the item's, which also orders entries that
 * share a time. What the party reads now stays out of a Player's `dated`,
 * and `tally` counts what is left. The cursor's place is found once, in `cur`, materialized
 * and joined, so a later request costs what the first does: a test for it
 * inside each row's filter reads `placed` again for every row
 * (hoard-m4-build4's OPUS-1), which server/http/whoKnows.itest.ts fails in
 * the plan, and so did `cur` inlined into a nested loop, which
 * server/pages/whoKnowsPlan.itest.ts fails. The cursor's own row comes
 * first, then those after it. Titles, audiences, a secret's words and
 * covers are read only for the rows sent, each page and item by its key
 * (docs/design/m4b-covers.md, section 5.2).
 */
export const WHO_KNOWS_SQL = `with hist as (
       select w.page_id, w.item collate "default" as item, w.secret_id, w.field_key collate "default" as field_key,
              max(w.gave) as gave, max(w.seq) filter (where w.had and not w.has) as took, max(w.last) as last,
              max(w.at) filter (where w.seq = w.gave) as gave_at, max(w.to_audience) filter (where w.seq = w.gave) as gave_via,
              max(w.at) filter (where w.seq = w.last) as last_at, bool_or(w.had and not w.has) filter (where w.seq = w.last) as last_hidden,
              max(case when w.had and not w.has then w.from_audience else w.to_audience end) filter (where w.seq = w.last) as last_via,
              coalesce(range_agg(int4range(w.seq, w.next)) filter (where w.has), '{}'::int4multirange)
                + case when bool_or(w.had) filter (where w.seq = w.first) then int4multirange(int4range(0, min(w.first))) else '{}'::int4multirange end as lets_at
         from (select c.*, lead(c.seq) over i as next, min(c.seq) over i as first,
                      max(c.seq) filter (where c.has and not c.had) over i as gave,
                      max(c.seq) filter (where c.had or c.has) over i as last
                 -- A subquery of its own, so each change's sides are worked out once rather than in every use. Its text
                 -- keys sort byte by byte, since the items need only fall together, and the window and the group then
                 -- share one sort.
                 from (select r.page_id, r.item collate "C" as item, r.secret_id, r.field_key collate "C" as field_key, r.seq, r.at, r.from_audience, r.to_audience,
                              ${LETS_READ("r.from_audience", "r.from_readers")} as had,
                              ${LETS_READ("r.to_audience", "r.to_readers")} as has
                         from reveals r
                        where r.campaign_id = $1
                       offset 0) c
               window i as (partition by c.page_id, c.item, c.secret_id, c.field_key order by c.seq rows between unbounded preceding and unbounded following)) w
        group by w.page_id, w.item, w.secret_id, w.field_key),
     ent as (
       select e.page_id, e.item, e.secret_id, e.field_key, bool_or(e.now) as now, bool_or(e.lets) as lets, bool_or(e.party) as party, bool_or(e.live) as live,
              max(e.gave) as gave, max(e.took) as took, max(e.last) as last, max(e.gave_at) as gave_at, max(e.gave_via) as gave_via,
              max(e.last_at) as last_at, bool_or(e.last_hidden) as last_hidden, max(e.last_via) as last_via, range_agg(e.lets_at) as lets_at
         from (select h.page_id, h.item, h.secret_id, h.field_key, false as now, null::boolean as lets, null::boolean as party, null::boolean as live,
                      h.gave, h.took, h.last, h.gave_at, h.gave_via, h.last_at, h.last_hidden, h.last_via, h.lets_at
                 from hist h
               union all
               select p.id, 'page', null, null, true, ${LETS_READ("p.audience", "p.readers")}, p.audience = 'party', p.trashed_at is null,
                      null, null, null, null, null, null, null, null, null
                 from pages p where p.campaign_id = $1 and p.owner_id is null
               union all
               select s.page_id, 'secret', s.id, null, true, ${LETS_READ("s.audience", "s.readers")}, s.audience = 'party', null,
                      null, null, null, null, null, null, null, null, null
                 from page_secrets s where s.campaign_id = $1
               union all
               select v.page_id, case when v.part = 'title' then 'title' else 'field' end, null, case when v.part = 'title' then null else v.part end,
                      true, ${LETS_READ("v.audience", "v.readers")}, v.audience = 'party', null,
                      null, null, null, null, null, null, null, null, null
                 from page_true_values v where v.campaign_id = $1) e
        group by e.page_id, e.item, e.secret_id, e.field_key),
     paged as (
       select e.*,
              bool_or(e.now) filter (where e.item = 'page') over g as dm_page,
              bool_or(e.live and e.lets) filter (where e.item = 'page') over g as page_reads,
              bool_or(e.live and e.party) filter (where e.item = 'page') over g as page_party,
              bool_or(not e.live) filter (where e.item = 'page') over g as page_trashed,
              range_agg(case when e.lets_at is not null then e.lets_at when e.lets then '{[0,)}'::int4multirange else '{}'::int4multirange end)
                filter (where e.item = 'page') over g as page_lets_at
         from ent e
       window g as (partition by e.page_id)),
     dated as (
       select d.*, d.reads and d.gave > coalesce(d.took, 0) as given
         from (select q.*, case when q.item = 'page' then q.live and q.lets else q.page_reads and q.lets end as reads
                 from paged q
                where q.dm_page and q.now
                  and ($2::uuid is null or not case when q.item = 'page' then q.live and q.party else q.page_party and q.party end)) d),
     placed as (
       select l.page_id, l.item, l.secret_id, coalesce(l.secret_id::text, l.field_key, '') as ikey,
              case when l.item = 'page' then l.page_id::text else l.page_id::text || '/' || l.item || '/' || coalesce(l.secret_id::text, l.field_key, '') end as entry,
              l.reads, l.page_trashed as trashed, case when l.reads then 0 else 1 end as part,
              coalesce(case when l.reads then case when l.given then l.gave_at end else l.last_at end, '-infinity'::timestamptz) as sort_at,
              case when l.reads then case when l.given then l.gave_at end else l.last_at end as at,
              case when l.reads then case when l.given then false end else l.last_hidden end as hidden,
              case when l.reads then case when l.given then l.gave_via end else l.last_via end as via
         from dated l
        where l.reads or (l.last is not null and (l.item = 'page' or l.page_lets_at && l.lets_at))),
     -- Materialized, so the join below reads its one row again for each row rather than searching placed again.
     cur as materialized (select c.part, c.sort_at, c.entry from placed c where c.entry = $3::text),
     shown as (
       select s.* from placed s left join cur c on true
        where $3::text is null
           or (c.entry is not null and (s.part > c.part or (s.part = c.part and (s.sort_at < c.sort_at or (s.sort_at = c.sort_at and s.entry >= c.entry)))))
        order by s.part, s.sort_at desc, s.entry
        limit $4),
     -- Materialized as cur is, or the join below may count the whole list again for each row it sends.
     tally as materialized (select count(*) filter (where c.reads)::int as count_reads, count(*) filter (where not c.reads)::int as count_hidden from placed c),
     -- Whether the asker is a DM and the member a Player now, in this statement, which no other list ever reaches.
     who as materialized (
       select coalesce(hoard_viewer_role() = 'dm', false) as dm,
              $2::uuid is null or exists (select 1 from campaign_members m where m.campaign_id = $1 and m.account_id = $2::uuid and m.role = 'player') as player)
select w.dm, w.player, n.*, x.*
  from who w
  cross join tally n
  left join lateral (
    select s.page_id as id, s.entry, s.item, s.ikey, ${VIEWER_TITLE("p")} as title, p.type, s.reads, s.trashed, s.at, s.hidden, s.via, ${AUDIENCE},
           case when si.id is not null then json_build_object('kind', ${SHOWN_KIND("si")}, 'readers', ${READERS_JSON("si")})
                when vi.id is not null then json_build_object('kind', ${SHOWN_KIND("vi")}, 'readers', ${READERS_JSON("vi")}) end as item_audience,
           case when vi.id is not null then ${VALUE_AT("vi")} end as value_at, case when s.item = 'field' then vi.value end as value,
           si.body as secret_body, ${COVER_COLUMNS}, s.part, s.sort_at
      from shown s
      -- Each row's page and item by its key, one lookup for each row sent. The offset keeps each a lookup: a join planned
      -- on the policies' estimate read the campaign's pages again for every row.
      cross join lateral (select p.* from pages p where p.campaign_id = $1 and p.id = s.page_id offset 0) p
      left join lateral (select si.* from page_secrets si where s.item = 'secret' and si.campaign_id = $1 and si.page_id = s.page_id and si.id = s.secret_id offset 0) si on true
      left join lateral (select vi.* from page_true_values vi
                          where s.item in ('title', 'field') and vi.campaign_id = $1 and vi.page_id = s.page_id
                            and vi.part = case when s.item = 'title' then 'title' else s.ikey end
                         offset 0) vi on true
      ${COVER("p")}
     where w.dm and w.player) x on true
 order by x.part, x.sort_at desc, x.entry`;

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
 * A type's list of readable pages outside the trash, `limit` at a time, by
 * title or by last change, newest first, each with its Status and its first
 * Other name (section 5.9). Without a type it lists what the types' lists
 * do in one (D-261225-23). Each row has its cover, joined to the rows sent after
 * the limit (docs/design/m4b-covers.md, section 5.2). `after` is the last
 * row's page ID, whose place is read under the policies, in the trash or
 * not and of any type, so neither titles nor typed text reach a URL. Ties
 * go by ID, so every page has one place. The last change is the viewer's
 * (`VIEWER_UPDATED_AT`, docs/design/m4-audiences.md, section 5.3), in the
 * order and in each row. A DM's rows also say who sees a page that is not
 * the party's, and who sees its Status where only some do (section 5.3),
 * both read for the rows sent, after the limit.
 */
export async function projectList(q: Queryable, campaignId: string, opts: { type?: PageType | undefined; sort: PageSort; after?: string | undefined; limit?: number }): Promise<ListAnswer> {
  const limit = opts.limit ?? PAGE_LIST_SIZE;
  if (opts.after !== undefined) {
    const { rowCount } = await q.query("select 1 from pages c where c.campaign_id = $1 and c.id = $2", [campaignId, opts.after]);
    if (rowCount !== 1) return "no_cursor";
  }
  const byName = opts.sort === "name";
  // The cursor's place in the same statement, so a change to it between two reads cannot skip or repeat rows.
  // By the title the viewer reads, the real name where they read it (docs/design/m4-audiences.md, section 5.10), so
  // the order and the cursor never place a page by a name its reader does not see.
  const place =
    opts.after === undefined
      ? ""
      : byName
        ? `and (${VIEWER_TITLE("p")}, p.id) > (select ${VIEWER_TITLE("c")}, c.id from pages c where c.campaign_id = $1 and c.id = $3)`
        : `and (${VIEWER_UPDATED_AT("p")}, p.id) < (select ${VIEWER_UPDATED_AT("c")}, c.id from pages c where c.campaign_id = $1 and c.id = $3)`;
  const order = (t: string, title: string, at: string) => (byName ? `${title}, ${t}.id` : `${at} desc, ${t}.id desc`);
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; other_name: string | null; updated_at: Date } & StatusAudienceRow & AudienceRow & CoverColumns>(
    `select p.id, p.title, p.type, p.status, p.other_name, p.updated_at, ${AUDIENCE}, ${STATUS_AUDIENCE_COLUMNS}, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, p.audience, p.readers, ${VIEWER_TITLE("p")} as title, p.type, ${VIEWER_STATUS("p")} as status, ${VIEWER_FIELD("p", "other_names")} ->> 0 as other_name,
                    ${VIEWER_UPDATED_AT("p")} as updated_at
               from pages p
              where p.campaign_id = $1 and ($2::text is null or p.type = $2) and p.trashed_at is null ${place}
              order by ${order("p", VIEWER_TITLE("p"), VIEWER_UPDATED_AT("p"))} limit ${limit + 1}) p
       ${STATUS_AUDIENCE("p")}
       ${COVER("p")}
      order by ${order("p", "p.title", "p.updated_at")}`,
    [campaignId, opts.type ?? null, ...(opts.after === undefined ? [] : [opts.after])],
  );
  const more = rows.length > limit;
  const pages: PageListRow[] = rows.slice(0, limit).map((r) => ({
    id: r.id,
    title: r.title,
    type: r.type,
    status: r.status,
    otherName: r.other_name,
    updatedAt: r.updated_at.toISOString(),
    cover: listCover(r),
    ...(r.audience_dm && r.audience !== "party" ? { audience: audienceOf(r) } : {}),
    ...(r.status_audience === null ? {} : { statusAudience: { kind: r.status_audience, readers: r.status_readers ?? [] } }),
  }));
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
 * The pages new labels may name, by ID, as the writer reads them under the
 * policies, in the trash or not: each one's page row title and page-wide
 * Other names, never a name of `page_true_values`. A page missing, hidden
 * or another campaign's is left out alike.
 */
export async function labelTargets(tx: Queryable, campaignId: string, ids: readonly string[]): Promise<Map<string, LabelTarget>> {
  if (ids.length === 0) return new Map();
  const { rows } = await tx.query<{ id: string; title: string; names: unknown }>(
    `select p.id, p.title, o.value as names from pages p
       left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
      where p.campaign_id = $1 and p.id = any($2::uuid[])`,
    [campaignId, ids],
  );
  return new Map(rows.map((r) => [r.id, { title: r.title, names: Array.isArray(r.names) ? r.names.filter((n): n is string => typeof n === "string") : [] }]));
}

/**
 * The target of each of a page's body rows `handles` names, null for a
 * row whose target is gone, for a save that gives a kept secret's handle
 * its own row to the same page (`sharedWithKept()` in
 * server/pages/links.ts), and for a room's store that keeps a deleted
 * secret's row in the room's handles (`rowsKept()` in
 * server/live/stores.ts). The writer reads every row of a page it writes
 * whole. Never for an answer.
 */
export async function bodyRowTargets(q: Queryable, campaignId: string, pageId: string, handles: readonly string[]): Promise<Map<string, string | null>> {
  if (handles.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; target_page_id: string | null }>(
    "select l.id, l.target_page_id from page_links l where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = 'body' and l.id = any($3::uuid[])",
    [campaignId, pageId, handles],
  );
  return new Map(rows.map((r) => [r.id, r.target_page_id]));
}

/**
 * What a properties write reads of its page's names to decide on them,
 * under the page's lock (docs/design/m4-audiences.md, section 5.10): the
 * page row title, which an alias first set keeps as the real name, and the
 * real name, the true value of `title`, with which one it is
 * (`TrueValuePart.valueAt`), or null. Never for an answer.
 */
export async function writeTitles(q: Queryable, campaignId: string, pageId: string): Promise<{ title: string; realName: string | null; realNameAt: string | null }> {
  const { rows } = await q.query<{ title: string; real_name: unknown; real_name_at: string | null }>(
    `select p.title, v.value as real_name, ${VALUE_AT("v")} as real_name_at
       from pages p left join page_true_values v on v.campaign_id = p.campaign_id and v.page_id = p.id and v.part = 'title'
      where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  return { title: row?.title ?? "", realName: typeof row?.real_name === "string" ? row.real_name : null, realNameAt: row?.real_name_at ?? null };
}

/** A page's values only some of its readers read, by part, the title's left out, as a DM writer reads them to decide a write on them. Never for an answer. */
export async function storedTruths(q: Queryable, campaignId: string, pageId: string): Promise<Map<string, unknown>> {
  const { rows } = await q.query<{ part: string; value: unknown }>("select v.part, v.value from page_true_values v where v.campaign_id = $1 and v.page_id = $2 and v.part <> 'title'", [campaignId, pageId]);
  return new Map(rows.map((r) => [r.part, r.value]));
}

/** A page's cover of one part as a move writes it again elsewhere: its image, point and description, or null. Never for an answer. */
export async function coverToMove(q: Queryable, campaignId: string, pageId: string, part: "cover" | "true_cover"): Promise<{ image: string; x: number; y: number; description: string } | null> {
  const { rows } = await q.query<{ asset_id: string; focus_x: number; focus_y: number; description: string }>(
    "select u.asset_id, u.focus_x, u.focus_y, u.description from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part = $3",
    [campaignId, pageId, part],
  );
  const use = rows[0];
  return use ? { image: use.asset_id, x: use.focus_x, y: use.focus_y, description: use.description } : null;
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
 * where it was, each link row's label, and the values only some of its
 * readers read, its real name and its true cover among them
 * (docs/design/m4-audiences.md, section 5.6). It goes only into its
 * writer's own new page, never into an answer.
 */
export type PageCopySource = {
  type: PageType;
  title: string;
  body: unknown;
  fields: Array<{ key: string; value: unknown; matchKeys: string[] | null }>;
  /** The readable target of each attached link row, or null, keyed by `linkKey()`. */
  targets: Map<string, string | null>;
  /** Each attached link row's label, a page-wide name, or null for a page link's, keyed by `linkKey()`, which the copy's row keeps (D-261206-48). */
  labels: Map<string, string | null>;
  /** The page's values only some of its readers read, the real name's among them, each copied only you (section 5.6). */
  truths: Array<{ part: string; value: unknown; keys: string[] | null }>;
  /** The IDs of the images the page's body uses, sorted, each of the page's own budget, so of its copy's. */
  images: string[];
  /** The page's secrets, by `at`, then `place`, each with its body, and the images each one uses, sorted. */
  secrets: Array<{ id: string; at: number; place: number; body: unknown; images: string[] }>;
  /** Its cover's image, point in ten-thousandths and description, as stored, or null. The image is of the page's own budget too. */
  cover: { image: string; x: number; y: number; description: string } | null;
  /** Its true cover, the face that goes with its real name, the same way, or null. */
  trueCover: { image: string; x: number; y: number; description: string } | null;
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
  const links = await q.query<{ handle: string; part: string; target: string | null; label: string | null }>(
    `select l.id as handle, l.source_part as part, t.id as target, l.label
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
  const covers = await q.query<{ part: string; asset_id: string; focus_x: number; focus_y: number; description: string }>(
    "select u.part, u.asset_id, u.focus_x, u.focus_y, u.description from asset_uses u where u.campaign_id = $1 and u.page_id = $2 and u.part in ('cover', 'true_cover')",
    [campaignId, pageId],
  );
  const truths = await q.query<{ part: string; value: unknown; keys: string[] | null }>("select v.part, v.value, v.keys from page_true_values v where v.campaign_id = $1 and v.page_id = $2 order by v.part", [campaignId, pageId]);
  const coverOf = (part: string) => {
    const use = covers.rows.find((u) => u.part === part);
    return use ? { image: use.asset_id, x: use.focus_x, y: use.focus_y, description: use.description } : null;
  };
  return {
    type: page.type,
    title: page.title,
    body: page.body,
    fields: fields.rows.map((f) => ({ key: f.key, value: f.value, matchKeys: f.match_keys })),
    targets: new Map(links.rows.map((l) => [linkKey(l.part, l.handle), l.target])),
    labels: new Map(links.rows.map((l) => [linkKey(l.part, l.handle), l.label])),
    truths: truths.rows.map((t) => ({ part: t.part, value: t.value, keys: t.keys })),
    images: uses.rows.filter((u) => u.source_secret === null).map((u) => u.asset_id),
    secrets: secrets.rows.map((r) => ({ id: r.id, at: r.at, place: r.place, body: r.body, images: uses.rows.filter((u) => u.source_secret === r.id).map((u) => u.asset_id) })),
    cover: coverOf("cover"),
    trueCover: coverOf("true_cover"),
  };
}

/**
 * Whether a pages field's kept links already name any of `ids`, so a
 * write naming one again is refused as a repeat (D-261202-38). Only a
 * yes or no leaves here, never which target, and the IDs come from the
 * write's own pages, each one its writer may read, so the answer tells the
 * writer nothing of a target they cannot read. `narrow` reads the rows of
 * the field's value only the DMs read, else the page-wide value's, since
 * both hold the same part (M4C3-OPUS-9).
 */
export async function keptLinksName(q: Queryable, campaignId: string, pageId: string, part: string, narrow: boolean, handles: readonly string[], ids: readonly string[]): Promise<boolean> {
  if (handles.length === 0 || ids.length === 0) return false;
  const { rows } = await q.query<{ named: boolean }>(
    `select exists (select 1 from page_links l
                     where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3 and (l.source_value is not null) = $6
                       and l.id = any($4::uuid[]) and l.target_page_id = any($5::uuid[])) as named`,
    [campaignId, pageId, part, handles, ids, narrow],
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
 * first, so the answer names no page its writer cannot read. `narrow`
 * reads the rows of the field's value only the DMs read, else the
 * page-wide value's, so neither takes the other's row, whose sentence its
 * readers read (M4C3-OPUS-9).
 */
export async function fieldRowsNaming(q: Queryable, campaignId: string, pageId: string, part: string, narrow: boolean, kept: readonly string[], ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; target: string }>(
    `select l.id, l.target_page_id as target from page_links l
      where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = $3 and (l.source_value is not null) = $6 and l.detached_at is null
        and not (l.id = any($4::uuid[])) and l.target_page_id = any($5::uuid[])
      order by l.id`,
    [campaignId, pageId, part, kept, ids, narrow],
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
    const { rows } = await q.query<{ id: string; title: string; page_title: string; type: PageType; status: string | null } & CoverColumns>(RECENT_PAGES_SQL, [campaignId, typed]);
    return { pages: rows.map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, name: null, text: r.page_title, cover: listCover(r) })), exact: false };
  }
  const { rows } = await q.query<{ id: string; title: string; page_title: string; type: PageType; status: string | null; names: unknown; wide_names: unknown; by_title: boolean; by_wide_title: boolean; exact: boolean } & CoverColumns>(MATCHES_SQL, [
    campaignId,
    key,
    typed,
  ]);
  return {
    pages: rows.map((r) => ({
      id: r.id,
      title: r.title,
      type: r.type,
      status: r.status,
      name: r.by_title ? null : matchedName(r.names, key),
      // What a mention picked from the row stores, a page-wide name, whichever name the viewer matched it by
      // (docs/design/m4-audiences.md, section 5.11, D-261206-49).
      text: r.by_wide_title ? r.page_title : (matchedName(r.wide_names, key) ?? r.page_title),
      cover: listCover(r),
    })),
    // An exact key sorts first, so the first row has one when any matched page does. A row's shown name cannot say it,
    // since a page whose title also matches shows none however exactly an Other name matched.
    exact: rows[0]?.exact === true,
  };
}

/**
 * The menu's 8 pages changed last, for text whose key is empty, apart so
 * the plan test reads the same text, by the viewer's last change
 * (`VIEWER_UPDATED_AT`), each with the title and Status the viewer reads
 * and its page row title, which a mention picked from it stores. `$1` is
 * the campaign and `$2` the types or null.
 */
export const RECENT_PAGES_SQL = `select l.id, l.title, l.page_title, l.type, l.status, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, ${VIEWER_TITLE("p")} as title, p.title as page_title, p.type, ${VIEWER_STATUS("p")} as status, ${VIEWER_UPDATED_AT("p")} as updated_at
               from pages p
              where p.campaign_id = $1 and p.trashed_at is null and ($2::text[] is null or p.type = any($2::text[]))
              order by ${VIEWER_UPDATED_AT("p")} desc, p.id desc limit ${MATCH_MAX}) l
       ${COVER("l")}
      order by l.updated_at desc, l.id desc`;

/**
 * The menu's matches for a key, apart so the plan test reads the same
 * text. `$1` is the campaign, `$2` the key and `$3` the types or null. The
 * order's keys are kept as columns of the limited rows, so the rows sent
 * keep their order once their covers are joined. A page matches by the
 * keys of the names its viewer reads (docs/design/m4-audiences.md, section
 * 5.10): its page row's title and page-wide Other names, and the real name
 * and true Other names only where the policies let the viewer read them,
 * so a real name or a hidden Other name never matches for a reader who
 * sees the alias. Each row carries the title and Other names the viewer
 * reads, and its page-wide ones, which a mention picked from it stores.
 */
export const MATCHES_SQL = `select l.id, l.title, l.page_title, l.type, l.status, l.names, l.wide_names, l.by_title, l.by_wide_title, l.exact, ${COVER_COLUMNS}
       from (select p.id, p.campaign_id, coalesce(tt.value #>> '{}', p.title) as title, p.title as page_title, p.type, ${VIEWER_STATUS("p")} as status,
                    coalesce(tn.value, o.value) as names, o.value as wide_names, m.by_title, m.by_wide_title, m.exact,
                    case when m.title_start then 0 when m.by_title then 1 else 2 end as title_rank, char_length(coalesce(tt.value #>> '{}', p.title)) as title_length
               from pages p
               left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
               left join page_true_values tt on tt.campaign_id = p.campaign_id and tt.page_id = p.id and tt.part = 'title'
               left join page_true_values tn on tn.campaign_id = p.campaign_id and tn.page_id = p.id and tn.part = 'other_names'
               cross join lateral (select
                 exists (select 1 from unnest(p.title_keys) k where k = $2) or exists (select 1 from unnest(tt.keys) k where k = $2)
                   or exists (select 1 from unnest(o.match_keys) k where k = $2) or exists (select 1 from unnest(tn.keys) k where k = $2) as exact,
                 coalesce(starts_with((coalesce(tt.keys, p.title_keys))[1], $2), false) as title_start,
                 exists (select 1 from unnest(p.title_keys) k where starts_with(k, $2)) or exists (select 1 from unnest(tt.keys) k where starts_with(k, $2)) as by_title,
                 exists (select 1 from unnest(p.title_keys) k where starts_with(k, $2)) as by_wide_title,
                 exists (select 1 from unnest(o.match_keys) k where starts_with(k, $2)) or exists (select 1 from unnest(tn.keys) k where starts_with(k, $2)) as by_name) m
              where p.campaign_id = $1 and p.trashed_at is null and ($3::text[] is null or p.type = any($3::text[]))
                and (m.by_title or m.by_name)
              order by m.exact desc, title_rank, title_length, title, p.id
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
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; total: number; sentence: string; sentence_at: number; sentence_len: number; generated: boolean; marks: unknown; own: string | null } & CoverColumns>(
    LINKED_FROM_SQL,
    [campaignId, pageId],
  );
  const total = rows[0]?.total ?? 0;
  const titles = await markTitles(
    q,
    campaignId,
    rows.flatMap((r) => (marksOf(r.marks) ?? []).map(([handle]) => ({ source: r.id, handle }))),
  );
  return {
    links: rows.map((r) => {
      // The sentence as the viewer reads it (docs/design/m4-audiences.md, section 5.11, OPUS-28): the link's own words,
      // a generated label, the title they read for this page, and each other mention its marks place the title they
      // read for its target, or its stored label for one they cannot read, by the link map's rule, so a page in the
      // trash keeps its stored label too. Typed link text stays as typed.
      const read = viewerSentence({ text: r.sentence, at: r.sentence_at, length: r.sentence_len }, r.generated ? r.own : null, marksOf(r.marks), titles.get(r.id) ?? new Map());
      return { pageId: r.id, title: r.title, type: r.type, status: r.status, sentence: read.text, at: read.at, length: read.length, cover: listCover(r) };
    }),
    more: Math.max(0, total - LINKED_FROM_PAGES),
  };
}

/**
 * The title the viewer reads for the target of each other mention Linked
 * from's sentences mark, by source page and handle, a target they cannot
 * read or one in the trash left out, as the link map leaves it, so its
 * mention keeps its stored label. One statement for
 * every sentence sent, apart from Linked from's own, whose plan reads the
 * target's links once.
 */
async function markTitles(q: Queryable, campaignId: string, marked: ReadonlyArray<{ source: string; handle: string }>): Promise<Map<string, Map<string, string>>> {
  const out = new Map<string, Map<string, string>>();
  if (marked.length === 0) return out;
  const { rows } = await q.query<{ source: string; handle: string; title: string }>(
    `select m.source_page_id as source, m.id as handle, ${VIEWER_TITLE("t")} as title
       from unnest($2::uuid[], $3::uuid[]) as k (source, handle)
       join page_links m on m.campaign_id = $1 and m.source_page_id = k.source and m.id = k.handle and m.detached_at is null
       join pages t on t.campaign_id = m.campaign_id and t.id = m.target_page_id and t.trashed_at is null`,
    [campaignId, marked.map((m) => m.source), marked.map((m) => m.handle)],
  );
  for (const row of rows) {
    const titles = out.get(row.source) ?? new Map<string, string>();
    titles.set(row.handle, row.title);
    out.set(row.source, titles);
  }
  return out;
}

/**
 * Linked from's statement, apart so the plan test reads the same text.
 * Each page's cover is joined once, to the pages sent, in `shown`, before
 * their sentences are, so the lookup runs once a page sent
 * (docs/design/m4b-covers.md, section 5.2).
 */
export const LINKED_FROM_SQL = `with l as materialized (
       select l.source_page_id, l.sentence, l.sentence_at, l.sentence_len, l.label is not null as generated, l.sentence_marks,
              row_number() over (partition by l.source_page_id order by l.source_part <> 'body', l.source_secret is not null, l.id) as k
         from page_links l
        where l.campaign_id = $1 and l.target_page_id = $2 and l.detached_at is null and l.source_page_id <> $2),
     src as (
       select s.id, s.campaign_id, s.title, s.type, s.status,
              row_number() over (order by s.title, s.id) as n, count(*) over () as total
         from (select distinct l.source_page_id from l) d
         cross join lateral (select p.id, p.campaign_id, ${VIEWER_TITLE("p")} as title, p.type, ${VIEWER_STATUS("p")} as status
                               from pages p where p.campaign_id = $1 and p.id = d.source_page_id and p.trashed_at is null) s),
     shown as materialized (
       select src.id, src.title, src.type, src.status, src.n, src.total, ${COVER_COLUMNS}
         from src ${COVER("src")}
        where src.n <= ${LINKED_FROM_PAGES})
select shown.id, shown.title, shown.type, shown.status, shown.total::int as total, l.sentence, l.sentence_at, l.sentence_len, l.generated,
       l.sentence_marks as marks, (select ${VIEWER_TITLE("o")} from pages o where o.campaign_id = $1 and o.id = $2 and o.trashed_at is null) as own,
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
  // Each mention in the excerpt reads as the title the viewer reads for its target by the link map's rule, a target in
  // the trash keeping its stored label (section 5.11, D-261206-35). An excerpt is words to read, never a document.
  return { title: row.title, type: row.type, status: row.status, otherNames, excerpt: excerptOf(viewerDoc(doc, await linkTitles(q, campaignId, pageId))), cover: listCover(row) };
}

/** A preview's statement, apart so the plan test reads the same text: one page, with its cover, its title, Status and Other names as its viewer reads them. */
export const PREVIEW_SQL = `select ${VIEWER_TITLE("p")} as title, p.type, p.body, ${VIEWER_STATUS("p")} as status, ${VIEWER_FIELD("p", "other_names")} as names, ${COVER_COLUMNS}
       from pages p
       ${COVER("p")}
      where p.campaign_id = $1 and p.id = $2 and p.trashed_at is null`;

/**
 * A body's start as plain text: its blocks' text joined by spaces, each
 * mention as its stored text, each run of space as one, cut to `max` code
 * points, 280 unless given, with "…" when more follows. The walk keeps its
 * own stack and stops once it has enough, however long the body.
 */
export function excerptOf(body: unknown, max: number = PREVIEW_EXCERPT_MAX): string {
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
      if (plain.length > 4 * max) {
        plain = collapse(plain);
        if ([...plain].length > max) break;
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
  return points.length > max ? `${points.slice(0, max).join("").trimEnd()}…` : plain;
}
