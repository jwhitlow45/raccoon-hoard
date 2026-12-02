import { PAGE_LIST_SIZE, type Audience, type FieldValue, type LinkMap, type Page, type PageCounts, type PageListRow, type PageProperties, type PageSort } from "#shared/pages.ts";
import { PAGE_TYPE_KEYS, type PageType } from "#shared/pageTypes.ts";
import type { Queryable } from "../auth/tx.ts";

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
  audience: Audience;
  body: unknown;
  body_rev: number;
  updated_at: Date;
  trashed: boolean;
  can_edit: boolean;
};

/**
 * W, who writes a page (section 2, Appendix D), as the pages_change policy
 * writes it, so `canEdit` says what an update would do. In this milestone
 * a reader writes exactly when `hoard_can_write()` holds, and milestone 4,
 * which widens R alone, keeps this apart from it.
 */
const CAN_EDIT = `((select hoard_can_write())
       and ((p.audience = 'dms' and (select hoard_role(hoard_campaign_id())) = 'dm')
         or (p.audience = 'author' and p.owner_id = (select hoard_account_id()))))`;

/** A page as its reader receives it, or null when the scope reads no such page in this campaign: missing, unreadable or another campaign's alike. */
export async function projectPage(q: Queryable, campaignId: string, pageId: string): Promise<Page | null> {
  const { rows } = await q.query<PageRow>(
    `select p.id, p.type, p.title, p.audience, p.body, p.body_rev, p.updated_at, p.trashed_at is not null as trashed, ${CAN_EDIT} as can_edit
       from pages p where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    audience: row.audience,
    fields: await projectFields(q, campaignId, pageId),
    body: row.body,
    bodyRev: row.body_rev,
    links: await projectLinks(q, campaignId, pageId),
    updatedAt: row.updated_at.toISOString(),
    canEdit: row.can_edit,
    trashed: row.trashed,
  };
}

/** A page's properties and link map without its body, as a write of them answers, or null when the scope reads no such page. */
export async function projectProperties(q: Queryable, campaignId: string, pageId: string): Promise<{ properties: PageProperties; links: LinkMap } | null> {
  const { rows } = await q.query<Pick<PageRow, "id" | "type" | "title" | "updated_at">>("select p.id, p.type, p.title, p.updated_at from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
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
 * title, type and Status and the part that holds the handle. A null,
 * unreadable or trashed target drops out, so its link reads as text.
 */
export async function projectLinks(q: Queryable, campaignId: string, pageId: string): Promise<LinkMap> {
  const { rows } = await q.query<{ handle: string; page_id: string; title: string; type: PageType; status: string | null; part: string }>(
    `select l.id as handle, t.id as page_id, t.title, t.type, s.value #>> '{}' as status, l.source_part as part
       from page_links l
       join pages t on t.campaign_id = l.campaign_id and t.id = l.target_page_id and t.trashed_at is null
       left join page_fields s on s.campaign_id = t.campaign_id and s.page_id = t.id and s.key = 'status'
      where l.campaign_id = $1 and l.source_page_id = $2 and l.detached_at is null
      order by l.id`,
    [campaignId, pageId],
  );
  const links: LinkMap = {};
  for (const row of rows) links[row.handle] = { pageId: row.page_id, title: row.title, type: row.type, status: row.status, part: row.part };
  return links;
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
 * Other name (section 5.9). `after` is the last row's page ID, whose place
 * is read under the policies, in the trash or not and of any type, so
 * neither titles nor typed text reach a URL. Ties go by ID, so every page
 * has one place.
 */
export async function projectList(q: Queryable, campaignId: string, opts: { type: PageType; sort: PageSort; after?: string | undefined }): Promise<ListAnswer> {
  if (opts.after !== undefined) {
    const { rowCount } = await q.query("select 1 from pages c where c.campaign_id = $1 and c.id = $2", [campaignId, opts.after]);
    if (rowCount !== 1) return "no_cursor";
  }
  const byName = opts.sort === "name";
  // The cursor's place in the same statement, so a change to it between two reads cannot skip or repeat rows.
  const place = opts.after === undefined ? "" : byName ? "and (p.title, p.id) > (select c.title, c.id from pages c where c.campaign_id = $1 and c.id = $3)" : "and (p.updated_at, p.id) < (select c.updated_at, c.id from pages c where c.campaign_id = $1 and c.id = $3)";
  const order = byName ? "p.title, p.id" : "p.updated_at desc, p.id desc";
  const { rows } = await q.query<{ id: string; title: string; type: PageType; status: string | null; other_name: string | null; updated_at: Date }>(
    `select p.id, p.title, p.type, s.value #>> '{}' as status, o.value ->> 0 as other_name, p.updated_at
       from pages p
       left join page_fields s on s.campaign_id = p.campaign_id and s.page_id = p.id and s.key = 'status'
       left join page_fields o on o.campaign_id = p.campaign_id and o.page_id = p.id and o.key = 'other_names'
      where p.campaign_id = $1 and p.type = $2 and p.trashed_at is null ${place}
      order by ${order} limit ${PAGE_LIST_SIZE + 1}`,
    opts.after === undefined ? [campaignId, opts.type] : [campaignId, opts.type, opts.after],
  );
  const more = rows.length > PAGE_LIST_SIZE;
  const pages = rows.slice(0, PAGE_LIST_SIZE).map((r) => ({ id: r.id, title: r.title, type: r.type, status: r.status, otherName: r.other_name, updatedAt: r.updated_at.toISOString() }));
  return { pages, after: more ? (pages.at(-1)?.id ?? null) : null };
}
