import { linkBlocks } from "#shared/editor/handles.ts";
import { DETACHED_MAX, SENTENCES_MAX_BYTES } from "#shared/pages.ts";
import { PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { newLabel } from "./labels.ts";
import { labelTargets } from "./project.ts";
import { bodySentences, chargeSentences, fieldSentences, marksText, utf8Bytes, type BodyLink, type Mark, type Sentence } from "./sentences.ts";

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
 * sources that make no new link, and those `deleted` names, whose rows go
 * with them.
 */
export type HeldSecrets = { kept: ReadonlySet<string>; removed: ReadonlySet<string> };

const NO_SECRETS: HeldSecrets = { kept: new Set(), removed: new Set() };

/** What a save does to its page's link rows, and what the rows will count once it has. */
export type LinkPlan = {
  /** Rows of the body kept attached, their sentences rewritten where they changed. */
  keep: Attached[];
  /** Detached rows of the body that the body holds again. */
  reattach: Attached[];
  /** New rows, each a handle of `newLinks` with no row here, and its target. */
  insert: Array<Attached & { target: string }>;
  /** Attached rows of the body whose handle the body no longer holds. */
  detach: string[];
  /** The bytes every link row of the page counts once the plan is applied, by `hoard_page_bytes()`'s rule. */
  bytes: number;
  /** The secrets `deleted` names, whose rows go with them once the links are applied, so the cap on detached rows leaves theirs out. */
  removed: string[];
  /** The sentences of the rows of the values only the DMs read, charged after the body's (`chargeNarrowSentences()`). */
  narrow: NarrowSentences;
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
 * save cannot take, as milestone 3's did.
 */
export async function planLabels(tx: Queryable, campaignId: string, rows: readonly Row[], sources: readonly LinkSource[], newLinks: Readonly<Record<string, string>>, kept: ReadonlySet<string>): Promise<{ labels: Map<string, string>; refused: string[] }> {
  const byHandle = new Map(rows.map((r) => [r.id, r]));
  const labels = new Map<string, string>();
  const refused = new Set<string>();
  /**
   * Each new handle's target and, for a mention, the text the save sent
   * with it, at its first place. A new page link's target is read here
   * too, so one refusal names every handle the save cannot link.
   */
  const fresh = new Map<string, { target: string; sent: string | null }>();
  for (const source of sources) {
    if (source.secret !== null && kept.has(source.secret)) continue;
    for (const block of linkBlocks(source.doc)) {
      for (const link of block.links) {
        if (labels.has(link.handle) || refused.has(link.handle)) continue;
        const known = fresh.get(link.handle);
        const row = byHandle.get(link.handle);
        if (link.kind === "pageLink") {
          const target = row === undefined && known === undefined && Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle] : undefined;
          if (target !== undefined) fresh.set(link.handle, { target: target.toLowerCase(), sent: null });
          continue;
        }
        if (row !== undefined) {
          if (row.label === null) refused.add(link.handle);
          else labels.set(link.handle, row.label);
          continue;
        }
        if (known !== undefined) {
          // A handle held by a page link and a mention is a mention, which takes a label.
          if (known.sent === null) fresh.set(link.handle, { ...known, sent: block.text.slice(link.from, link.to) });
          continue;
        }
        const target = Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle] : undefined;
        if (target === undefined) refused.add(link.handle);
        else fresh.set(link.handle, { target: target.toLowerCase(), sent: block.text.slice(link.from, link.to) });
      }
    }
  }
  const targets = await labelTargets(tx, campaignId, [...new Set([...fresh.values()].map((f) => f.target))]);
  for (const [handle, { target, sent }] of fresh) {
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
 * does not hold, is ignored. Each attached link's sentence is charged
 * after the fields' sentences, in document order. The rows the body
 * dropped detach, and the oldest detached past 500 go.
 *
 * In a DM's document the sources are the public body and each secret of
 * the state the save leaves, in document order, a kept secret with its
 * stored body. A handle's row follows the public body when the public body
 * holds it, and otherwise the first secret that does, as a handle twice in
 * a body takes its first place (`documentSentences()`), so a handle copied
 * into a secret never hides the public link its readers read. The
 * sentences are charged in that order too, the public body's before the
 * secrets', so no secret's sentence cuts one a reader of the public body
 * sees in Linked from. A kept secret's handle with no row is dead, since
 * the document sent does not hold it. A row of a secret `deleted` names
 * that no source holds goes with that secret.
 *
 * `given` passes the rows the save already read and the labels
 * `planLabels()` gave, which each new mention's row stores, and every
 * sentence kept whole keeps the marks of the other mentions it holds.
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
  // A handle a page link and a mention both hold is a mention, which takes a label, wherever the mention stands: the
  // sentence is its first place's, a page link's words included (M4C3-ASTRA-05, B3-FABLE-12).
  const mentioned = new Set(sources.flatMap((s) => linkBlocks(s.doc).flatMap((b) => b.links.filter((l) => l.kind === "mention").map((l) => l.handle))));
  const live: Array<{ handle: string; words: string; full: Sentence; marks: Mark[]; secret: string | null; kind: "keep" | "reattach" | "insert"; target?: string; label: string | null }> = [];
  for (const link of links) {
    const row = byHandle.get(link.handle);
    if (row === undefined) {
      const sent = link.secret === null || !held.kept.has(link.secret);
      const target = sent && Object.hasOwn(newLinks, link.handle) ? newLinks[link.handle] : undefined;
      const label = mentioned.has(link.handle) ? (given?.labels.get(link.handle) ?? null) : null;
      if (target !== undefined) live.push({ ...link, kind: "insert", target: target.toLowerCase(), label });
      continue;
    }
    if (row.part !== "body") continue;
    live.push({ ...link, kind: row.detachedAt === null ? "keep" : "reattach", label: null });
  }
  // A value only the DMs read is charged after everything a wider audience reads, the public body and the secrets
  // included, so whether a sentence a Player reads is cut never turns on it (M4C3-OPUS-11).
  const fieldBytes = fields.reduce((sum, r) => sum + (r.value === null ? r.sentenceBytes : 0), 0);
  const { sentences, whole, left } = chargeSentences(live, SENTENCES_MAX_BYTES - fieldBytes);
  const narrow = await chargeNarrowSentences(tx, campaignId, pageId, left, rows);
  const plan: LinkPlan = { keep: [], reattach: [], insert: [], detach: [], bytes: 0, removed: [...held.removed], narrow: narrow.stored };
  live.forEach((link, i) => {
    const sentence = sentences[i]!;
    // A sentence cut to its own words holds no other mention.
    const marks = whole[i] ? link.marks : [];
    if (link.kind === "insert") plan.insert.push({ handle: link.handle, sentence, marks, secret: link.secret, target: link.target!, label: link.label });
    else plan[link.kind].push({ handle: link.handle, sentence, marks, secret: link.secret, label: null });
  });
  const goes = (r: Row) => r.secret !== null && held.removed.has(r.secret);
  plan.detach = rows.filter((r) => r.part === "body" && r.detachedAt === null && !inBody.has(r.id) && !goes(r)).map((r) => r.id);
  const reattached = new Set(plan.reattach.map((l) => l.handle));
  // The detached rows once applied, newest first as the cap keeps them: the ones this save detaches, then the rest by
  // when they were detached, ties by handle, as `capDetached()` orders them. A deleted secret's go with it. A row
  // detached keeps its label and loses its sentence and marks.
  const stillDetached = rows.filter((r) => r.part === "body" && r.detachedAt !== null && !reattached.has(r.id) && !goes(r));
  const detachedAfter = [
    ...plan.detach.map((id) => ({ id, at: Number.POSITIVE_INFINITY, sentenceBytes: 0, labelBytes: byHandle.get(id)?.labelBytes ?? 0 })),
    ...stillDetached.map((r) => ({ id: r.id, at: r.detachedAt!.getTime(), sentenceBytes: r.sentenceBytes + r.marksBytes, labelBytes: r.labelBytes })),
  ].sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
  const kept = detachedAfter.slice(0, DETACHED_MAX);
  // Each row counts as `hoard_page_bytes()` counts it: its sentence, 256 bytes, its marks and its label.
  const attached = [...plan.keep, ...plan.reattach, ...plan.insert];
  const labelOf = (l: Attached) => (l.label !== null ? utf8Bytes(l.label) : (byHandle.get(l.handle)?.labelBytes ?? 0));
  plan.bytes =
    fields.reduce((sum, r) => sum + r.sentenceBytes + LINK_ROW_BYTES + r.labelBytes + r.marksBytes, 0) +
    narrow.stored.delta +
    attached.reduce((sum, l) => sum + utf8Bytes(l.sentence.sentence) + LINK_ROW_BYTES + utf8Bytes(marksText(l.marks)) + labelOf(l), 0) +
    kept.reduce((sum, r) => sum + r.sentenceBytes + LINK_ROW_BYTES + r.labelBytes, 0);
  return plan;
}

/** The sentences of the rows of a page's values only the DMs read, by handle, and how many bytes their sentences and marks change by. */
export type NarrowSentences = { rows: Array<{ handle: string; sentence: Sentence; marks: Mark[] }>; delta: number };

/** A row of a pages field's value only the DMs read, as `chargeNarrowSentences()` reads it. */
export type NarrowRow = Pick<LinkRow, "id" | "part" | "value" | "detachedAt" | "sentenceBytes" | "marksBytes">;

/**
 * The link sentences of a page's pages fields' values only the DMs read
 * (docs/design/m4-audiences.md, section 5.10, M4C3-OPUS-11), charged after
 * every sentence a wider audience reads, each page-wide field's, the public
 * body's and the secrets', against `left`, what the page's 128 KiB holds
 * once those are charged, in the type's field order, so they are the first
 * cut when a later save or field write needs the room, as
 * `chargeSecretSentences()` cuts the secrets', and take it back when it is
 * free. Each sentence is the one a write of the value would store, from
 * its stored entries, and a row its value does not hold is emptied, as the
 * next write of the value would delete it. `written` holds the sentences
 * of the values a properties write sets, by key, charged in their key's
 * place, whose stored rows the write replaces. `rows` are the page's link
 * rows, of which only those of a value only the DMs read count here.
 */
export async function chargeNarrowSentences(
  tx: Queryable,
  campaignId: string,
  pageId: string,
  left: number,
  rows: readonly NarrowRow[],
  written: ReadonlyMap<string, ReadonlyArray<{ words: string; full: Sentence; marks: Mark[] }>> = new Map(),
): Promise<{ stored: NarrowSentences; written: Map<string, { sentences: Sentence[]; whole: boolean[] }> }> {
  const narrow = rows.filter((r) => r.value !== null && r.detachedAt === null && !written.has(r.part));
  const none = { stored: { rows: [], delta: 0 }, written: new Map<string, { sentences: Sentence[]; whole: boolean[] }>() };
  if (narrow.length === 0 && written.size === 0) return none;
  const ids = [...new Set(narrow.map((r) => r.value!))];
  const { rows: values } = await tx.query<{ type: PageType; id: string | null; part: string | null; value: unknown }>(
    `select p.type, v.id, v.part, v.value from pages p left join page_true_values v on v.campaign_id = p.campaign_id and v.page_id = p.id and v.id = any($3::uuid[])
      where p.campaign_id = $1 and p.id = $2`,
    [campaignId, pageId, ids],
  );
  const type = values[0]?.type;
  if (type === undefined) return none;
  const byId = new Map(narrow.map((r) => [r.id, r]));
  const found: Array<{ handle: string | null; key: string; words: string; full: Sentence; marks: Mark[] }> = [];
  for (const field of PAGE_TYPES[type].fields) {
    if (field.kind !== "pages") continue;
    const sent = written.get(field.key);
    if (sent !== undefined) {
      for (const s of sent) found.push({ handle: null, key: field.key, ...s });
      continue;
    }
    const value = values.find((v) => v.part === field.key && v.id !== null);
    if (value === undefined || !Array.isArray(value.value)) continue;
    const listed = value.value.filter((e): e is { link: string; text: string } => typeof e?.link === "string" && typeof e?.text === "string");
    const handles = listed.map((e) => e.link);
    fieldSentences(field.label, listed.map((e) => e.text), handles).forEach((sentence, i) => {
      const row = byId.get(handles[i]!);
      if (row?.part === field.key && row.value === value.id) found.push({ handle: row.id, key: field.key, ...sentence });
    });
  }
  const charged = chargeSentences(found, left);
  const out = none.written;
  const stored: NarrowSentences["rows"] = [];
  found.forEach((f, i) => {
    const sentence = charged.sentences[i]!;
    const whole = charged.whole[i]!;
    if (f.handle !== null) {
      stored.push({ handle: f.handle, sentence, marks: whole ? f.marks : [] });
      return;
    }
    const at = out.get(f.key) ?? { sentences: [], whole: [] };
    at.sentences.push(sentence);
    at.whole.push(whole);
    out.set(f.key, at);
  });
  const met = new Set(stored.map((r) => r.handle));
  for (const r of narrow) if (!met.has(r.id)) stored.push({ handle: r.id, sentence: { sentence: "", at: 0, len: 0 }, marks: [] });
  const before = narrow.reduce((sum, r) => sum + r.sentenceBytes + r.marksBytes, 0);
  const after = stored.reduce((sum, r) => sum + utf8Bytes(r.sentence.sentence) + utf8Bytes(marksText(r.marks)), 0);
  return { stored: { rows: stored, delta: after - before }, written: out };
}

/** Writes the sentences `chargeNarrowSentences()` gave the stored rows, those that changed. The page's row lock holds every row since they were read. */
export async function writeNarrowSentences(tx: Queryable, campaignId: string, pageId: string, cut: NarrowSentences): Promise<void> {
  if (cut.rows.length === 0) return;
  await tx.query(
    `update page_links l set sentence = v.s, sentence_at = v.a, sentence_len = v.n, sentence_marks = v.m::jsonb
       from unnest($3::uuid[], $4::text[], $5::int[], $6::int[], $7::text[]) as v (id, s, a, n, m)
      where l.campaign_id = $1 and l.source_page_id = $2 and l.id = v.id and l.source_value is not null and l.detached_at is null
        and (l.sentence, l.sentence_at, l.sentence_len, l.sentence_marks) is distinct from (v.s, v.a, v.n, v.m::jsonb)`,
    [campaignId, pageId, cut.rows.map((r) => r.handle), cut.rows.map((r) => r.sentence.sentence), cut.rows.map((r) => r.sentence.at), cut.rows.map((r) => r.sentence.len), cut.rows.map((r) => JSON.stringify(r.marks))],
  );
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
 * milestone 4c's commit 2). This order is also the order a page's
 * sentences are charged in, after its fields'.
 */
export function documentSentences(sources: readonly LinkSource[]): Array<BodyLink & { secret: string | null }> {
  const seen = new Set<string>();
  const publicFirst = [...sources.filter((s) => s.secret === null), ...sources.filter((s) => s.secret !== null)];
  return publicFirst.flatMap((source) => bodySentences(source.doc, undefined, seen).map((link) => ({ ...link, secret: source.secret })));
}

/**
 * The handles of `newLinks` whose target the writer cannot read in this
 * campaign, in the trash or not, sorted, which the save answers with
 * `400 link_refused` (section 5.12): a missing page, one the policies
 * hide and another campaign's all read the same.
 */
export async function refusedTargets(tx: Queryable, campaignId: string, plan: LinkPlan): Promise<string[]> {
  if (plan.insert.length === 0) return [];
  const targets = [...new Set(plan.insert.map((l) => l.target))];
  const { rows } = await tx.query<{ id: string }>("select p.id from pages p where p.campaign_id = $1 and p.id = any($2::uuid[])", [campaignId, targets]);
  const readable = new Set(rows.map((r) => r.id));
  return plan.insert.filter((l) => !readable.has(l.target)).map((l) => l.handle).sort();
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
  await writeNarrowSentences(tx, campaignId, pageId, plan.narrow);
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
    await capDetached(tx, campaignId, pageId, plan.removed);
  }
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
async function insertLinks(tx: Queryable, campaignId: string, pageId: string, links: ReadonlyArray<Attached & { target: string }>): Promise<void> {
  const args = (batch: ReadonlyArray<Attached & { target: string }>) => [campaignId, pageId, batch.map((l) => l.handle), batch.map((l) => l.target), ...columns(batch).slice(1), batch.map((l) => l.label)];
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
