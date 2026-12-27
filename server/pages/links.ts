import { bodyHandles, linkBlocks } from "#shared/editor/handles.ts";
import { DETACHED_MAX } from "#shared/pages.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { newLabel, type LabelTarget } from "./labels.ts";
import { labelTargets } from "./project.ts";
import { bodySentences, marksText, utf8Bytes, type BodyLink, type Mark, type Sentence } from "./sentences.ts";

/*
 * Syncing a page's link rows with its saved body (docs/design/m3-pages.md,
 * sections 1 and 5.7, M3-ASTRA-04, OPUS-4, OPUS-22, OPUS-24). The handles
 * in the body are its mentions' and page links', and each resolves only
 * among this page's own rows, so no save's answer depends on another
 * page's handles. The plan is read first, under the page row's lock, which
 * every other write of the page's rows takes too, then the body save
 * checks the targets and the free disk against it, updates the body, and
 * applies it. A link's target is never read here: a new link's is checked
 * by the page ID the editor sent, under the policies, and a reattached
 * row keeps the one it had, which the writer may not be able to read.
 *
 * Since milestone 4c a save syncs per source (docs/design/m4-audiences.md,
 * sections 1 and 5.9): the public body and each secret the state the save
 * leaves holds, a link inside a secret being a row of the page with
 * `source_secret` set, so its row, target and sentence read under that
 * secret's audience. A handle stays unique within its page, so it moves
 * between the body and a secret with its row. A handle held by the public
 * body and a secret is the public body's, so no secret takes a row its
 * readers read in the public text. A secret the save keeps without its
 * document holding it syncs from its stored body, and a secret `deleted`
 * names takes its rows with it through their foreign key.
 *
 * Since milestone 4c's commit 3 the server sets every generated label
 * (docs/design/m4-audiences.md, section 5.11, D-261206-46, D-261206-49):
 * `planLabels()` gives each mention handle the label its row holds, or a
 * new handle the label its target gives it, and refuses any other mention
 * handle, the body save writes those labels into the documents before it
 * checks or stores anything, and each row's sentence then keeps the marks
 * of the other mentions it holds (`sentence_marks`), so the projection
 * can set each to the title its viewer reads.
 */

/** Every link row costs its sentence and this much more for the row and its index entries (section 7, D-261202-29). */
export const LINK_ROW_BYTES = 256;

/** The SQLSTATEs of a duplicate handle and of a target gone since it was read. */
const UNIQUE = "23505";
const FOREIGN_KEY = "23503";

/**
 * A row the plan expected to change was gone or moved when it was applied,
 * as a reattach that finds its row purged. The save runs once more, when
 * the handle reads as dead (`retryIfLinksMoved()`), never as `409`.
 */
export class LinksMoved extends Error {
  constructor() {
    super("a page's link rows changed while its save was syncing them");
    this.name = "LinksMoved";
  }
}

/** Runs a save's transaction, and once more when its link rows moved under it. A second move answers `429 busy`. */
export async function retryIfLinksMoved<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    if (!(err instanceof LinksMoved)) throw err;
    try {
      return await attempt();
    } catch (again) {
      if (again instanceof LinksMoved) throw new HttpError(429, "busy", { retryAfter: 2 });
      throw again;
    }
  }
}

/**
 * One of the page's link rows as the sync decides on it: never its target
 * or its sentence's text, but its label, which a save writes into the
 * documents, the bytes its label and marks count, and for a pages field's
 * value only the DMs read, that value's ID.
 */
export type LinkRow = { id: string; part: string; secret: string | null; value: string | null; detachedAt: Date | null; sentenceBytes: number; label: string | null; labelBytes: number; marksBytes: number };
type Row = LinkRow;

/**
 * A link the body keeps attached, with the sentence it stores now, the
 * marks of the other mentions in it, the secret that holds it, null for the
 * public body, and for a new row its label.
 */
type Attached = { handle: string; sentence: Sentence; marks: Mark[]; secret: string | null; label: string | null };

/** A source of a save's links, in the DM's document's order: the public body's blocks, null, or a secret by its ID, and its blocks. */
export type LinkSource = { secret: string | null; doc: unknown };

/**
 * Secrets the save does not send: those it keeps, whose stored bodies are
 * sources that make no new link but for the handles `renewed` names, each
 * with the target its old handle's row links to, null for a dead row's,
 * and those `deleted` names, whose rows go with them, but for each handle
 * `moved` names: a room's store moves that row to another document of the
 * page, by its secret, null for the public body (STORE-OPUS-4).
 */
export type HeldSecrets = { kept: ReadonlySet<string>; removed: ReadonlySet<string>; renewed?: ReadonlyMap<string, string | null>; moved?: ReadonlyMap<string, string | null> };

const NO_SECRETS: HeldSecrets = { kept: new Set(), removed: new Set() };

/** What a save does to its page's link rows, and what the rows will count once it has. */
export type LinkPlan = {
  /** Rows of the body kept attached, their sentences rewritten where they changed. */
  keep: Attached[];
  /** Detached rows of the body that the body holds again. */
  reattach: Attached[];
  /** New rows, each a handle of `newLinks` with no row here, and its target, or a kept secret's renewed handle with its old row's target, null for a dead row. */
  insert: Array<Attached & { target: string | null }>;
  /** Attached rows of the body whose handle the body no longer holds. */
  detach: string[];
  /** The bytes every link row of the page counts once the plan is applied, by `hoard_page_bytes()`'s rule. */
  bytes: number;
  /** The secrets `deleted` names, whose rows go with them once the links are applied, so the cap on detached rows leaves theirs out. */
  removed: string[];
  /** Rows of those secrets that no source holds and `held.moved` names, each detached into the document it names, the public body's with no secret. */
  move: Array<{ handle: string; secret: string | null }>;
};

/** The page's link rows, every part's and every secret's, attached or not. */
export async function linkRowsOf(tx: Queryable, campaignId: string, pageId: string): Promise<Row[]> {
  const { rows } = await tx.query<{ id: string; source_part: string; source_secret: string | null; source_value: string | null; detached_at: Date | null; sentence_bytes: number; label: string | null; label_bytes: number; marks_bytes: number }>(
    `select l.id, l.source_part, l.source_secret, l.source_value, l.detached_at, octet_length(l.sentence) as sentence_bytes, l.label,
            coalesce(octet_length(l.label), 0) as label_bytes, coalesce(octet_length(l.sentence_marks::text), 0) as marks_bytes
       from page_links l where l.campaign_id = $1 and l.source_page_id = $2`,
    [campaignId, pageId],
  );
  return rows.map((r) => ({ id: r.id, part: r.source_part, secret: r.source_secret, value: r.source_value, detachedAt: r.detached_at, sentenceBytes: r.sentence_bytes, label: r.label, labelBytes: r.label_bytes, marksBytes: r.marks_bytes }));
}

/**
 * The labels of a save (docs/design/m4-audiences.md, section 5.11,
 * D-261206-46, D-261206-49), by handle, for every mention the sources the
 * save sends hold: a handle the page stores, attached or detached, in the
 * body or a field, takes its row's label, which stays right after its
 * target is deleted for good. A new handle `newLinks` names, whose target
 * the writer reads, takes `newLabel()` of the text the save sent and the
 * target's page row title and page-wide Other names. Any other mention
 * handle is refused: one with no row and no target named, one whose
 * target the writer cannot read, and one whose row holds no label, as a
 * detached row from before milestone 4c does (M4C1-OPUS-8). A page link's
 * text was typed, so its handles take no label and stay milestone 3's.
 * A kept secret's mentions are its stored body's, which no save sends, so
 * none of them is refused here. A new page link whose target the writer
 * cannot read is refused here too, so one answer names every handle the
 * save cannot take, as milestone 3's did. A room's store passes the
 * handles its corrections renewed as `renewed`, each mention's with the
 * label its old row had, which it takes as a row's (LIVE-ASTRA-10).
 */
export async function planLabels(tx: Queryable, campaignId: string, rows: readonly Row[], sources: readonly LinkSource[], newLinks: Readonly<Record<string, string>>, kept: ReadonlySet<string>, renewed: ReadonlyMap<string, string | null> = new Map()): Promise<{ labels: Map<string, string>; refused: string[] }> {
  const reading = readLabels(rows, sources, newLinks, kept, renewed);
  return labelsRead(reading, await labelTargets(tx, campaignId, readingTargets(reading)));
}

/**
 * What `planLabels()` reads before the targets: the labels and refusals
 * the rows decide, and each new handle's target and, for a mention, the
 * text the save sent with it, at its first place. A new page link's target
 * is read too, so one refusal names every handle the save cannot link.
 */
export type LabelReading = { labels: Map<string, string>; refused: Set<string>; fresh: Map<string, { target: string; sent: string | null }> };

/**
 * `planLabels()` up to its read of the targets, in parts of its own so a
 * room's corrections run it on an edit's clock, which never runs across
 * an `await` (LIVE-ASTRA-17). `look` is called at each block and link.
 */
export function readLabels(rows: readonly Row[], sources: readonly LinkSource[], newLinks: Readonly<Record<string, string>>, kept: ReadonlySet<string>, renewed: ReadonlyMap<string, string | null>, look?: () => void): LabelReading {
  const byHandle = new Map(rows.map((r) => [r.id, r]));
  const labels = new Map<string, string>();
  const refused = new Set<string>();
  const fresh = new Map<string, { target: string; sent: string | null }>();
  for (const source of sources) {
    if (source.secret !== null && kept.has(source.secret)) continue;
    for (const block of linkBlocks(source.doc, look)) {
      for (const link of block.links) {
        look?.();
        if (labels.has(link.handle) || refused.has(link.handle)) continue;
        const known = fresh.get(link.handle);
        const row = byHandle.get(link.handle);
        if (link.kind === "pageLink") {
          // A body row with a label is a mention's, whose sentence **Linked from** sets the name in, so a page link
          // whose typed words would take that row is refused as a mention with no label is (M4C3-ASTRA-11).
          if (row?.part === "body" && row.label !== null) refused.add(link.handle);
          const target = row === undefined && known === undefined && Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle] : undefined;
          if (target !== undefined) fresh.set(link.handle, { target: target.toLowerCase(), sent: null });
          continue;
        }
        if (row !== undefined) {
          if (row.label === null) refused.add(link.handle);
          else labels.set(link.handle, row.label);
          continue;
        }
        const label = renewed.get(link.handle);
        if (label !== undefined) {
          if (label === null) refused.add(link.handle);
          else labels.set(link.handle, label);
          continue;
        }
        // A mention met again keeps the text of its first place. No handle is a page link's too (`MIXED_HANDLE`).
        if (known !== undefined) continue;
        const target = Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle] : undefined;
        if (target === undefined) refused.add(link.handle);
        else fresh.set(link.handle, { target: target.toLowerCase(), sent: block.text.slice(link.from, link.to) });
      }
    }
  }
  return { labels, refused, fresh };
}

/** The pages a reading's new handles name, each once, which `labelTargets()` reads. */
export function readingTargets(reading: LabelReading): string[] {
  return [...new Set([...reading.fresh.values()].map((f) => f.target))];
}

/** `planLabels()`'s answer from its reading and the targets read, taking the reading's sets as its own. */
export function labelsRead(reading: LabelReading, targets: ReadonlyMap<string, LabelTarget>, look?: () => void): { labels: Map<string, string>; refused: string[] } {
  const { labels, refused } = reading;
  for (const [handle, { target, sent }] of reading.fresh) {
    look?.();
    const read = targets.get(target);
    if (read === undefined) refused.add(handle);
    else if (sent !== null) labels.set(handle, newLabel(sent, read));
  }
  return { labels, refused: [...refused].sort() };
}

/**
 * Plans the sync of a body (section 5.7): a handle with an attached row of
 * the body keeps it, one with a detached row of the body is attached
 * again, one whose row is a field's is a dead link in the body, and one
 * with no row is a new link when `newLinks` names its target, else a dead
 * one. A `newLinks` entry for a handle that has a row, or that the body
 * does not hold, is ignored. Each attached link keeps its own sentence,
 * cut to its own bounds and never for another row's text
 * (`bodySentences()`). The rows the body dropped detach, and the oldest
 * detached past 500 go.
 *
 * In a DM's document the sources are the public body and each secret of
 * the state the save leaves, a kept secret with its stored body. A
 * handle's row follows the public body when the public body holds it, and
 * otherwise the one secret that does (`documentSentences()`), since no
 * document a save takes holds one handle in two secrets
 * (`SHARED_SECRET_HANDLE`) and a kept secret's that another secret holds
 * is renewed, so no audience decides which source owns a row. A kept
 * secret's handle with no row is dead, since the document sent does not
 * hold it, but for one the save renewed (`sharedWithKept()`), which
 * `held.renewed` links to the page its old row did, or to none for a dead
 * row, whose label it keeps. A row of a secret `deleted` names that no
 * source holds goes with that secret, unless `held.moved` names its handle:
 * it then stays as a row of the document `held.moved` gives, detached now,
 * with its label and target, as a row the save detached counts.
 *
 * `given` passes the rows the save already read and the labels
 * `planLabels()` gave, which each new mention's row stores, and every
 * whole sentence keeps the marks of the other mentions it holds. The rows
 * of the pages fields' values are their writes' own, and a save leaves
 * them as they are.
 */
export async function planLinks(
  tx: Queryable,
  campaignId: string,
  pageId: string,
  sources: readonly LinkSource[],
  newLinks: Readonly<Record<string, string>>,
  held: HeldSecrets = NO_SECRETS,
  given: { rows: readonly Row[]; labels: ReadonlyMap<string, string> } | null = null,
): Promise<LinkPlan> {
  const rows = given?.rows ?? (await linkRowsOf(tx, campaignId, pageId));
  const byHandle = new Map(rows.map((r) => [r.id, r]));
  const fields = rows.filter((r) => r.part !== "body");
  const links = documentSentences(sources);
  const inBody = new Set(links.map((l) => l.handle));
  const plan: LinkPlan = { keep: [], reattach: [], insert: [], detach: [], bytes: 0, removed: [...held.removed], move: [] };
  for (const link of links) {
    const row = byHandle.get(link.handle);
    const attached = { handle: link.handle, sentence: link.full, marks: link.marks, secret: link.secret };
    if (row === undefined) {
      const sent = link.secret === null || !held.kept.has(link.secret);
      // A renewed handle takes its old row's target, a dead row's null included, so its link stays as live or as dead as it was.
      const renewed = held.renewed?.has(link.handle) === true;
      const target = renewed ? held.renewed!.get(link.handle)! : sent && Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle]!.toLowerCase() : undefined;
      // A mention's new row stores its label, and a page link's none. No handle is both (`MIXED_HANDLE`, M4C3-ASTRA-11).
      const label = link.kind === "mention" ? (given?.labels.get(link.handle) ?? null) : null;
      if (target !== undefined) plan.insert.push({ ...attached, target, label });
      continue;
    }
    if (row.part !== "body") continue;
    plan[row.detachedAt === null ? "keep" : "reattach"].push({ ...attached, label: null });
  }
  // A deleted secret's row that no source holds goes with it or moves (`held.moved`), so the save never detaches it.
  const goes = (r: Row) => r.secret !== null && held.removed.has(r.secret);
  plan.move = rows.filter((r) => r.part === "body" && goes(r) && !inBody.has(r.id) && held.moved?.has(r.id) === true).map((r) => ({ handle: r.id, secret: held.moved!.get(r.id)! }));
  plan.detach = rows.filter((r) => r.part === "body" && r.detachedAt === null && !inBody.has(r.id) && !goes(r)).map((r) => r.id);
  const reattached = new Set(plan.reattach.map((l) => l.handle));
  // The detached rows once applied, newest first as the cap keeps them: the ones this save detaches or moves, then the
  // rest by when they were detached, ties by handle, as `capDetached()` orders them. A deleted secret's go with it. A row
  // detached keeps its label and loses its sentence and marks.
  const stillDetached = rows.filter((r) => r.part === "body" && r.detachedAt !== null && !reattached.has(r.id) && !goes(r));
  const detachedAfter = [
    ...[...plan.detach, ...plan.move.map((m) => m.handle)].map((id) => ({ id, at: Number.POSITIVE_INFINITY, sentenceBytes: 0, labelBytes: byHandle.get(id)?.labelBytes ?? 0 })),
    ...stillDetached.map((r) => ({ id: r.id, at: r.detachedAt!.getTime(), sentenceBytes: r.sentenceBytes + r.marksBytes, labelBytes: r.labelBytes })),
  ].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const kept = detachedAfter.slice(0, DETACHED_MAX);
  // Each row counts as `hoard_page_bytes()` counts it: its sentence, 256 bytes, its marks and its label.
  const attached = [...plan.keep, ...plan.reattach, ...plan.insert];
  const labelOf = (l: Attached) => (l.label !== null ? utf8Bytes(l.label) : (byHandle.get(l.handle)?.labelBytes ?? 0));
  plan.bytes =
    fields.reduce((sum, r) => sum + r.sentenceBytes + LINK_ROW_BYTES + r.labelBytes + r.marksBytes, 0) +
    attached.reduce((sum, l) => sum + utf8Bytes(l.sentence.sentence) + LINK_ROW_BYTES + utf8Bytes(marksText(l.marks)) + labelOf(l), 0) +
    kept.reduce((sum, r) => sum + r.sentenceBytes + LINK_ROW_BYTES + r.labelBytes, 0);
  return plan;
}

/**
 * Every distinct link of a DM's document, each with its source, the public
 * body or the secret that holds it: the public body's runs first, in
 * document order, then the secrets', in document order, read with one
 * record of the handles already met, so a handle held twice takes its
 * first place there, as `bodySentences()` has it in one body. So a handle
 * the public body holds is always the public body's, however early a
 * secret holding it too stands, and its row and sentence stay what the
 * public body's readers read (docs/design/m4-audiences.md, As built of
 * milestone 4c's commit 2). No two secrets of a document a save takes hold
 * one handle (`SHARED_SECRET_HANDLE`), so of the secrets the one that
 * holds a handle owns it, whatever its audience, and a reveal or a
 * departure never moves a row (M4C4-ASTRA-01, M4C4-FABLE-13). Two kept
 * secrets a save before that rule stored with one handle go to the first
 * in the document.
 */
export function documentSentences(sources: readonly LinkSource[]): Array<BodyLink & { secret: string | null }> {
  const seen = new Set<string>();
  const publicFirst = [...sources.filter((s) => s.secret === null), ...sources.filter((s) => s.secret !== null)];
  return publicFirst.flatMap((source) => bodySentences(source.doc, undefined, seen).map((link) => ({ ...link, secret: source.secret })));
}

/**
 * The handles each kept secret of a save holds that another secret of the
 * state the save leaves holds too (M4C2-SEC-01's follow-on, milestone 4c's
 * commit 4, M4C4-ASTRA-10), by kept secret, each with a new handle, so no
 * two secrets of the state hold one (`SHARED_SECRET_HANDLE`) and the DM's
 * next document saves. One handle in two secrets has one row, which one
 * source owns, and when their audiences do not nest, the other's readers
 * would meet a dead mention that tells them a secret they cannot read
 * holds the link. The secrets the save sends keep theirs, since the DM's
 * editor holds them, and each kept secret, which no editor holds, gives up
 * those a sent secret or a kept one before it in the document holds. That
 * holds when the public body holds the handle too, since the public body
 * owns the row only while it holds it, and a later save that drops it
 * there would leave two secrets holding it. A dead link is renewed too: it
 * stays dead under its new handle.
 */
export function sharedWithKept(sources: ReadonlyArray<LinkSource & { kept: boolean }>, fresh: () => string): Map<string, Map<string, string>> {
  const held = new Set(sources.filter((s) => s.secret !== null && !s.kept).flatMap((s) => bodyHandles(s.doc)));
  const out = new Map<string, Map<string, string>>();
  for (const source of sources) {
    if (source.secret === null || !source.kept) continue;
    const own = bodyHandles(source.doc);
    const shared = own.filter((h) => held.has(h));
    for (const h of own) held.add(h);
    if (shared.length > 0) out.set(source.secret, new Map(shared.map((h) => [h, fresh()])));
  }
  return out;
}

/** A document with each handle `renamed` names in place of its old one, its mentions' and its page links' alike. A body is at most 20 levels deep, so the walk recurses. */
export function renameHandles(value: unknown, renamed: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => renameHandles(item, renamed));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const attrs = item as { link?: unknown } | null;
    out[key] = key === "attrs" && attrs !== null && typeof attrs === "object" && typeof attrs.link === "string" && renamed.has(attrs.link) ? { ...attrs, link: renamed.get(attrs.link) } : renameHandles(item, renamed);
  }
  return out;
}

/**
 * The handles of `newLinks` whose target the writer cannot read in this
 * campaign, in the trash or not, sorted, which the save answers with
 * `400 link_refused` (section 5.12): a missing page, one the policies
 * hide and another campaign's all read the same. A kept secret's handle
 * in `renewed` is left out: its row copies its old row's target, a link
 * the writer did not make, as a kept field link keeps its target with no
 * read of it, and a refusal would name a handle the writer's document
 * does not hold, which its editor cannot remove (B4-FABLE-21).
 */
export async function refusedTargets(tx: Queryable, campaignId: string, plan: LinkPlan, renewed: ReadonlyMap<string, string | null> = new Map()): Promise<string[]> {
  // A renewed dead row's link has no target to read.
  const linked = plan.insert.filter((l): l is Attached & { target: string } => l.target !== null && !renewed.has(l.handle));
  if (linked.length === 0) return [];
  const targets = [...new Set(linked.map((l) => l.target))];
  const { rows } = await tx.query<{ id: string }>("select p.id from pages p where p.campaign_id = $1 and p.id = any($2::uuid[])", [campaignId, targets]);
  const readable = new Set(rows.map((r) => r.id));
  return linked.filter((l) => !readable.has(l.target)).map((l) => l.handle).sort();
}

/** The handles a refused insert names, `400 link_refused` (section 6, rule 4, OPUS-24). */
function refused(handles: readonly string[]): HttpError {
  return new HttpError(400, "link_refused", { extra: { links: [...handles].sort() } });
}

function isCode(err: unknown, code: string): boolean {
  return (err as { code?: unknown } | null)?.code === code;
}

/**
 * Applies a plan once the body is updated. Each statement checks that it
 * touched the rows it expected, and a reattach or a detach that finds its
 * row gone throws `LinksMoved`, so the save runs once more. A new link
 * whose target went since it was read fails its foreign key, and a handle
 * another write took meanwhile its key, and either answers
 * `400 link_refused` with the handles that failed.
 */
export async function applyLinks(tx: Queryable, campaignId: string, pageId: string, plan: LinkPlan): Promise<void> {
  if (plan.reattach.length > 0) {
    const { rowCount } = await tx.query(
      `update page_links l set detached_at = null, sentence = v.s, sentence_at = v.a, sentence_len = v.n, source_secret = v.k, sentence_marks = v.m::jsonb
         from (select u.id, u.s, u.a, u.n, u.k, u.m from unnest($3::uuid[], $4::text[], $5::int[], $6::int[], $7::uuid[], $8::text[]) as u (id, s, a, n, k, m)) v
        where l.campaign_id = $1 and l.source_page_id = $2 and l.id = v.id and l.source_part = 'body' and l.detached_at is not null`,
      [campaignId, pageId, ...columns(plan.reattach)],
    );
    if (rowCount !== plan.reattach.length) throw new LinksMoved();
  }
  if (plan.keep.length > 0) {
    // Only sentences that changed are written. The count read beside the update, from the statement's own snapshot,
    // is every row it was to keep, so a row gone meanwhile still shows.
    const { rows } = await tx.query<{ present: number }>(
      `with v as (select u.id, u.s, u.a, u.n, u.k, u.m::jsonb as m from unnest($3::uuid[], $4::text[], $5::int[], $6::int[], $7::uuid[], $8::text[]) as u (id, s, a, n, k, m)),
            changed as (
              update page_links l set sentence = v.s, sentence_at = v.a, sentence_len = v.n, source_secret = v.k, sentence_marks = v.m
                from v
               where l.campaign_id = $1 and l.source_page_id = $2 and l.id = v.id and l.source_part = 'body' and l.detached_at is null
                 and (l.sentence, l.sentence_at, l.sentence_len, l.source_secret, l.sentence_marks) is distinct from (v.s, v.a, v.n, v.k, v.m)
              returning l.id)
       select (select count(*) from page_links l join v on v.id = l.id
                where l.campaign_id = $1 and l.source_page_id = $2 and l.source_part = 'body' and l.detached_at is null)::int as present,
              (select count(*) from changed)::int as changed`,
      [campaignId, pageId, ...columns(plan.keep)],
    );
    if (rows[0]?.present !== plan.keep.length) throw new LinksMoved();
  }
  if (plan.detach.length > 0) {
    const { rowCount } = await tx.query(
      `update page_links set sentence = '', sentence_at = 0, sentence_len = 0, sentence_marks = null, detached_at = now()
        where campaign_id = $1 and source_page_id = $2 and id = any($3::uuid[]) and source_part = 'body' and detached_at is null`,
      [campaignId, pageId, plan.detach],
    );
    if (rowCount !== plan.detach.length) throw new LinksMoved();
  }
  if (plan.move.length > 0) {
    // Detached now, whenever its secret's store detached it, since a document of the page holds it now: neither the
    // cap nor the 30 days' purge then takes it before that document's next store attaches it again.
    const { rowCount } = await tx.query(
      `update page_links l set source_secret = v.k, detached_at = now(), sentence = '', sentence_at = 0, sentence_len = 0, sentence_marks = null
         from unnest($3::uuid[], $4::uuid[]) as v (id, k)
        where l.campaign_id = $1 and l.source_page_id = $2 and l.id = v.id and l.source_part = 'body'`,
      [campaignId, pageId, plan.move.map((m) => m.handle), plan.move.map((m) => m.secret)],
    );
    if (rowCount !== plan.move.length) throw new LinksMoved();
  }
  if (plan.detach.length > 0 || plan.move.length > 0) await capDetached(tx, campaignId, pageId, plan.removed);
  if (plan.insert.length > 0) await insertLinks(tx, campaignId, pageId, plan.insert);
}

/** The columns of a batch of attached links, for `unnest()`: handles, sentences, where each link's words sit, its secret, and its marks as JSON. */
function columns(links: readonly Attached[]): [string[], string[], number[], number[], Array<string | null>, string[]] {
  return [links.map((l) => l.handle), links.map((l) => l.sentence.sentence), links.map((l) => l.sentence.at), links.map((l) => l.sentence.len), links.map((l) => l.secret), links.map((l) => JSON.stringify(l.marks))];
}

/**
 * Deletes the page's oldest detached rows past 500, newest kept, ties by
 * handle (section 5.7). The rows of the secrets the save deletes are left
 * out, since they go with their secrets once the links are applied, as the
 * plan counts them.
 */
async function capDetached(tx: Queryable, campaignId: string, pageId: string, removed: readonly string[]): Promise<void> {
  await tx.query(
    `delete from page_links where campaign_id = $1 and source_page_id = $2 and id in (
       select d.id from page_links d
        where d.campaign_id = $1 and d.source_page_id = $2 and d.detached_at is not null
          and (d.source_secret is null or not (d.source_secret = any($4::uuid[])))
        order by d.detached_at desc, d.id desc offset $3)`,
    [campaignId, pageId, DETACHED_MAX, removed],
  );
}

const INSERT_LINKS = `insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, target_page_id, sentence, sentence_at, sentence_len, sentence_marks, label)
  select $2, v.id, $1, 'body', v.k, v.t, v.s, v.a, v.n, v.m::jsonb, v.l
    from (select u.id, u.t, u.s, u.a, u.n, u.k, u.m, u.l from unnest($3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[], $8::uuid[], $9::text[], $10::text[]) as u (id, t, s, a, n, k, m, l)) v`;

/**
 * Inserts the new links in one statement. When a key or a foreign key
 * refuses it, which needs another write between the plan and this one,
 * each goes again alone under a savepoint, so the refusal names only the
 * handles that failed.
 */
async function insertLinks(tx: Queryable, campaignId: string, pageId: string, links: ReadonlyArray<Attached & { target: string | null }>): Promise<void> {
  const args = (batch: ReadonlyArray<Attached & { target: string | null }>) => [campaignId, pageId, batch.map((l) => l.handle), batch.map((l) => l.target), ...columns(batch).slice(1), batch.map((l) => l.label)];
  await tx.query("savepoint new_links");
  try {
    const { rowCount } = await tx.query(INSERT_LINKS, args(links));
    if (rowCount !== links.length) throw new Error("a batch of new links did not insert every row");
    await tx.query("release savepoint new_links");
    return;
  } catch (err) {
    if (!isCode(err, UNIQUE) && !isCode(err, FOREIGN_KEY)) throw err;
    await tx.query("rollback to savepoint new_links");
  }
  const failed: string[] = [];
  for (const link of links) {
    await tx.query("savepoint new_link");
    try {
      await tx.query(INSERT_LINKS, args([link]));
      await tx.query("release savepoint new_link");
    } catch (err) {
      if (!isCode(err, UNIQUE) && !isCode(err, FOREIGN_KEY)) throw err;
      await tx.query("rollback to savepoint new_link");
      failed.push(link.handle);
    }
  }
  // Every row went in alone, as when the write that refused the batch went away before the rows were tried.
  if (failed.length === 0) return;
  throw refused(failed);
}

/** `400 link_refused` for the handles whose targets the writer cannot read. */
export function linksRefused(handles: readonly string[]): HttpError {
  return refused(handles);
}
