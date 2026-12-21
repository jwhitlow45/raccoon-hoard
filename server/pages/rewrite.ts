import { BODY_MAX_BYTES, byteLength, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, type BodyJson } from "#shared/editor/check.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { SENTENCES_MAX_BYTES } from "#shared/pages.ts";
import { fieldOf, PAGE_TYPES, type PageType } from "#shared/pageTypes.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { relabelDoc, relabelEntries } from "./labels.ts";
import { documentSentences } from "./links.ts";
import type { PageDeps } from "./pages.ts";
import { buildAnchors, documentSources } from "./secrets.ts";
import { chargeSentences, fieldSentences, type Mark, type Sentence } from "./sentences.ts";

/*
 * Hiding a name (docs/design/m4-audiences.md, section 5.11, D-261206-43,
 * D-261206-47): a write that sets or changes an alias, or moves Other
 * names into a list only the DMs read, sets the label of every link row
 * that targets the page, attached or detached, to its page-wide title,
 * and with it each mention's text and each pages field entry's in every
 * source's body, secrets and fields, in the same transaction, raising no
 * revision and no time. So a stored label is always a page-wide name of
 * its target, whoever reads it and whatever is hidden later. A source with
 * a Yjs state gets it and its anchors built again, and every attached row
 * of each source its sentence and marks, since a sentence carries its
 * neighbors' labels, so a row stored before milestone 4c gets its marks
 * then (M4-SEC-10). An only-me page is left as its author wrote it, and
 * the DM's transaction could not write it.
 *
 * The write holds the campaign's lock exclusively, so no save in flight
 * can write an older label back, and takes its sources 100 at a time,
 * and no more than 16 MiB of their counted bytes at a time.
 * Each rewritten source is checked as a save is, its public body, each
 * secret and its whole document against their limits, `400 page_too_big`
 * with `part: "links"`, and its growth against the free-disk stop and the
 * DMs' budget, `409 page_space` with `part: "links"`. Any one refuses the
 * whole write, so no name is stored half hidden or oversized and no label
 * is cut to fit (M4D-ASTRA-13). The page whose name is hidden is never
 * refused for its own bytes (OPUS-32), so its growth is taken off the
 * DMs' total before the budget's check: its growth as a source of its own
 * links, and when the write only hides, all it grew in this write
 * (M4C3-SOL-01).
 */

/** Sources rewritten in one round of reads and writes (section 5.11). */
export const REWRITE_BATCH = 100;
/**
 * The counted bytes of the sources one round reads at most, past its
 * first, so a round of large documents holds a bounded part of them in
 * memory at once, whatever their number (B3-FABLE-3).
 */
export const REWRITE_BATCH_BYTES = 16 * 1_048_576;

type SourcePage = { id: string; type: PageType; body: BodyJson; hasYdoc: boolean };
type SourceSecret = { pageId: string; id: string; at: number; place: number; body: BodyJson };
type SourceRow = { pageId: string; id: string; part: string; label: string | null; detached: boolean; value: string | null };

/** A row's sentence as the rewrite stores it. */
type RowSentence = { pageId: string; handle: string; sentence: Sentence; marks: Mark[] };

const tooBig = () => new HttpError(400, "page_too_big", { extra: { part: "links" } });

/**
 * Sets every label that links to `pageId` to `title`, its page row title,
 * and rewrites what each source holds of them (see above). `ownBefore` is
 * the page's counted bytes before the write, where its own budget was not
 * checked, else null, so only its growth as a source here is spared.
 * Answers how many sources' stored text changed, for the `alias set` line.
 */
export async function rewriteLabels(tx: Queryable, deps: PageDeps, campaignId: string, pageId: string, title: string, ownBefore: number | null): Promise<number> {
  const own = async () => {
    const { rows: held } = await tx.query<{ text_bytes: string }>("select p.text_bytes from pages p where p.campaign_id = $1 and p.id = $2", [campaignId, pageId]);
    return Number(held[0]?.text_bytes ?? 0);
  };
  const ownFrom = ownBefore ?? (await own());
  // Each source's count moves by what its labels grow or shrink, which the batches add to the rest of its change.
  const { rows: relabeled } = await tx.query<{ id: string; delta: string }>(
    `select l.source_page_id as id, sum(octet_length($3::text) - octet_length(l.label))::text as delta
       from page_links l join pages p on p.campaign_id = l.campaign_id and p.id = l.source_page_id
      where l.campaign_id = $1 and l.target_page_id = $2 and l.label is not null and l.label is distinct from $3 and p.owner_id is null
      group by 1`,
    [campaignId, pageId, title],
  );
  await tx.query(
    `update page_links l set label = $3 from pages p
      where l.campaign_id = $1 and l.target_page_id = $2 and l.label is not null and l.label is distinct from $3
        and p.campaign_id = l.campaign_id and p.id = l.source_page_id and p.owner_id is null`,
    [campaignId, pageId, title],
  );
  const labelDeltas = new Map(relabeled.map((r) => [r.id, Number(r.delta)]));
  const { rows } = await tx.query<{ id: string; bytes: number }>(
    `select p.id, p.text_bytes as bytes from pages p
      where p.campaign_id = $1 and p.owner_id is null
        and exists (select 1 from page_links l where l.campaign_id = p.campaign_id and l.source_page_id = p.id and l.target_page_id = $2 and l.label is not null)
      order by 1`,
    [campaignId, pageId],
  );
  const batches = rewriteBatches(rows);
  let rewritten = 0;
  let grew = 0;
  // A batch's write is one statement, which the server runs while the next batch is rewritten here. Its reads come
  // once that write is stored, so the connection never holds two statements at once.
  let stored = batches.length > 0 ? await readBatch(tx, campaignId, batches[0]!) : null;
  let writing: Promise<Map<string, number>> | null = null;
  try {
    for (let b = 0; b < batches.length; b++) {
      const planned = planBatch(stored!);
      rewritten += planned.rewritten;
      if (writing !== null) grew += await moved(writing, deps, pageId);
      writing = null;
      stored = b + 1 < batches.length ? await readBatch(tx, campaignId, batches[b + 1]!) : null;
      writing = writeBatch(tx, campaignId, batches[b]!, planned, labelDeltas);
    }
    if (writing !== null) grew += await moved(writing, deps, pageId);
  } catch (err) {
    // A refusal while a write is out waits for it, so the transaction's rollback follows it on the connection.
    await writing?.catch(() => undefined);
    throw err;
  }
  if (grew > 0) {
    const { rows: budget } = await tx.query<{ bytes: string }>("select b.bytes from page_bytes b where b.campaign_id = $1 and b.owner_id is null", [campaignId]);
    const spared = Math.max(0, (await own()) - ownFrom);
    if (Number(budget[0]?.bytes ?? 0) - spared > deps.config.PAGE_BYTES_DMS) throw new HttpError(409, "page_space", { extra: { max: deps.config.PAGE_BYTES_DMS, cap: "campaign", part: "links" } });
  }
  return rewritten;
}

/** The sources in rounds, in order: each up to REWRITE_BATCH of them and REWRITE_BATCH_BYTES of their counted bytes, and at least one. */
export function rewriteBatches(sources: ReadonlyArray<{ id: string; bytes: number }>): string[][] {
  const batches: string[][] = [];
  let bytes = 0;
  for (const source of sources) {
    const last = batches.at(-1);
    if (last === undefined || last.length >= REWRITE_BATCH || bytes + source.bytes > REWRITE_BATCH_BYTES) {
      batches.push([source.id]);
      bytes = source.bytes;
    } else {
      last.push(source.id);
      bytes += source.bytes;
    }
  }
  return batches;
}

/** What a batch's sources hold: their pages, secrets, fields, values only some read that are lists, and link rows. */
export type StoredBatch = {
  pages: Array<{ id: string; type: PageType; body: BodyJson; has_ydoc: boolean }>;
  secrets: Array<{ page_id: string; id: string; at: number; place: number; body: BodyJson }>;
  fields: Array<{ page_id: string; key: string; value: unknown }>;
  truths: Array<{ page_id: string; id: string; part: string; value: unknown }>;
  links: Array<{ source_page_id: string; id: string; source_part: string; label: string | null; detached: boolean; source_value: string | null }>;
};

/** What a batch writes, and how many of its sources' stored text changed. */
type PlannedBatch = {
  rewritten: number;
  /** Each body written, with how many bytes its stored text grew by when that is known here, else null. */
  bodies: Array<{ id: string; body: string | null; grew: number | null; ydoc: Buffer | null }>;
  secrets: Array<{ pageId: string; id: string; body: string | null; grew: number | null; anchor: string | null }>;
  fields: Array<{ pageId: string; key: string; value: string }>;
  /** Each pages field's value only some read whose entries' texts changed, by its ID (section 5.10). */
  truths: Array<{ pageId: string; id: string; value: string }>;
  sentences: RowSentence[];
};

/** Reads one batch of sources. */
async function readBatch(tx: Queryable, campaignId: string, ids: readonly string[]): Promise<StoredBatch> {
  const pages = await tx.query<StoredBatch["pages"][number]>("select p.id, p.type, p.body, p.body_ydoc is not null as has_ydoc from pages p where p.campaign_id = $1 and p.id = any($2::uuid[]) order by p.id", [campaignId, ids]);
  const secrets = await tx.query<StoredBatch["secrets"][number]>("select s.page_id, s.id, s.at, s.place, s.body from page_secrets s where s.campaign_id = $1 and s.page_id = any($2::uuid[]) order by s.page_id, s.at, s.place", [campaignId, ids]);
  const fields = await tx.query<StoredBatch["fields"][number]>("select f.page_id, f.key, f.value from page_fields f where f.campaign_id = $1 and f.page_id = any($2::uuid[])", [campaignId, ids]);
  // A pages field's value only some read holds entries as its page-wide value does, so it takes their labels too.
  const truths = await tx.query<StoredBatch["truths"][number]>(
    "select v.page_id, v.id, v.part, v.value from page_true_values v where v.campaign_id = $1 and v.page_id = any($2::uuid[]) and v.part <> 'other_names' and jsonb_typeof(v.value) = 'array'",
    [campaignId, ids],
  );
  const links = await tx.query<StoredBatch["links"][number]>(
    "select l.source_page_id, l.id, l.source_part, l.label, l.detached_at is not null as detached, l.source_value from page_links l where l.campaign_id = $1 and l.source_page_id = any($2::uuid[])",
    [campaignId, ids],
  );
  return { pages: pages.rows, secrets: secrets.rows, fields: fields.rows, truths: truths.rows, links: links.rows };
}

/** Rewrites one batch's documents and fields with its rows' labels, checks each against its limits, and plans their sentences and Yjs states. */
export function planBatch(stored: StoredBatch): PlannedBatch {
  const secretsOf = groupBy(stored.secrets.map((r): SourceSecret => ({ pageId: r.page_id, id: r.id, at: r.at, place: r.place, body: r.body })), (s) => s.pageId);
  const fieldsOf = groupBy(stored.fields, (f) => f.page_id);
  const truthsOf = groupBy(stored.truths, (t) => t.page_id);
  const rowsOf = groupBy(
    stored.links.map((r): SourceRow => ({ pageId: r.source_page_id, id: r.id, part: r.source_part, label: r.label, detached: r.detached, value: r.source_value })),
    (r) => r.pageId,
  );
  const planned: PlannedBatch = { rewritten: 0, bodies: [], secrets: [], fields: [], truths: [], sentences: [] };
  for (const row of stored.pages) {
    const page: SourcePage = { id: row.id, type: row.type, body: row.body, hasYdoc: row.has_ydoc };
    const rows = rowsOf.get(page.id) ?? [];
    const labels = new Map(rows.flatMap((r) => (r.label === null ? [] : [[r.id, r.label] as const])));
    const body = relabelDoc(page.body, labels);
    const own = (secretsOf.get(page.id) ?? []).map((s) => ({ ...s, next: relabelDoc(s.body, labels) }));
    const values = (fieldsOf.get(page.id) ?? []).map((f) => ({ key: f.key, next: relabelEntries(f.value, labels) }));
    const truths = (truthsOf.get(page.id) ?? []).filter((t) => fieldOf(page.type, t.part)?.kind === "pages").map((t) => ({ id: t.id, key: t.part, next: relabelEntries(t.value, labels) }));
    const state = { body: body.doc as BodyJson, secrets: own.map((s) => ({ id: s.id, at: s.at, place: s.place, body: s.next.doc as BodyJson })) };
    // Checked as a save checks the state it leaves, after the labels are set and before anything is stored (D-261206-47).
    if (byteLength(JSON.stringify(state.body)) > BODY_MAX_BYTES) throw tooBig();
    for (const s of state.secrets) if (byteLength(JSON.stringify(s.body)) > SECRET_MAX_BYTES) throw tooBig();
    if (state.secrets.length > 0 && byteLength(JSON.stringify(spliceDocument(state.body, state.secrets))) > DOCUMENT_MAX_BYTES) throw tooBig();
    const changed = body.changed || own.some((s) => s.next.changed) || values.some((v) => v.next.changed) || truths.some((t) => t.next.changed);
    if (changed) planned.rewritten++;
    planned.sentences.push(...sourceSentences(page, state, values.map((v) => ({ key: v.key, value: v.next.value })), truths.map((t) => ({ id: t.id, key: t.key, value: t.next.value })), rows));
    // A Yjs state and its anchors follow the public body alone, so one the rewrite leaves as it was keeps both (B3-FABLE-14).
    const anchors = page.hasYdoc && body.changed ? buildAnchors(state.body, state.secrets) : null;
    if (body.changed || anchors !== null) planned.bodies.push({ id: page.id, body: body.changed ? JSON.stringify(state.body) : null, grew: body.changed ? body.grew : 0, ydoc: anchors === null ? null : Buffer.from(anchors.state) });
    for (const s of own) {
      const anchor = anchors?.anchors.get(s.id);
      if (s.next.changed || anchor !== undefined) {
        planned.secrets.push({ pageId: page.id, id: s.id, body: s.next.changed ? JSON.stringify(s.next.doc) : null, grew: s.next.changed ? s.next.grew : 0, anchor: anchor === undefined ? null : Buffer.from(anchor).toString("hex") });
      }
    }
    for (const v of values) if (v.next.changed) planned.fields.push({ pageId: page.id, key: v.key, value: JSON.stringify(v.next.value) });
    for (const t of truths) if (t.next.changed) planned.truths.push({ pageId: page.id, id: t.id, value: JSON.stringify(t.next.value) });
  }
  return planned;
}

/** How much a batch's writes grew its pages, the page whose name is hidden left out (OPUS-32), stopped when the disk is short. */
async function moved(writing: Promise<Map<string, number>>, deps: PageDeps, hidden: string): Promise<number> {
  let grew = 0;
  for (const [id, delta] of await writing) if (id !== hidden) grew += Math.max(0, delta);
  if (grew > 0 && !(await deps.disk.free())) throw new HttpError(507, "storage_full");
  return grew;
}

/**
 * Every attached row's sentence in one source as a save stores it, from
 * its documents and fields with the labels set: the pages fields' first,
 * in the type's order, each field's page-wide value before its value only
 * the DMs read, then the public body's and the secrets', as
 * `documentSentences()` orders them, each charged against what is left of
 * the page's 128 KiB, and each sentence kept whole keeping its marks. A
 * field's entry is its row's only where the row is of that value
 * (M4C3-OPUS-9).
 */
function sourceSentences(
  page: SourcePage,
  state: { body: BodyJson; secrets: ReadonlyArray<{ id: string; at: number; body: unknown }> },
  values: ReadonlyArray<{ key: string; value: unknown }>,
  truths: ReadonlyArray<{ id: string; key: string; value: unknown }>,
  rows: readonly SourceRow[],
): RowSentence[] {
  const attached = new Map(rows.filter((r) => !r.detached).map((r) => [r.id, r]));
  const found: Array<{ handle: string; words: string; full: Sentence; marks: Mark[] }> = [];
  const entriesOf = (label: string, key: string, value: unknown, held: string | null) => {
    if (!Array.isArray(value)) return;
    const listed = value.filter((e): e is { link: string; text: string } => typeof e?.link === "string" && typeof e?.text === "string");
    const handles = listed.map((e) => e.link);
    fieldSentences(label, listed.map((e) => e.text), handles).forEach((sentence, i) => {
      const row = attached.get(handles[i]!);
      if (row?.part === key && row.value === held) found.push({ handle: row.id, ...sentence });
    });
  };
  for (const field of PAGE_TYPES[page.type].fields) {
    if (field.kind !== "pages") continue;
    entriesOf(field.label, field.key, values.find((v) => v.key === field.key)?.value, null);
    const truth = truths.find((t) => t.key === field.key);
    if (truth !== undefined) entriesOf(field.label, field.key, truth.value, truth.id);
  }
  for (const link of documentSentences(documentSources(state.body, state.secrets))) if (attached.get(link.handle)?.part === "body") found.push(link);
  const charged = chargeSentences(found, SENTENCES_MAX_BYTES);
  return found.map((l, i) => ({ pageId: page.id, handle: l.handle, sentence: charged.sentences[i]!, marks: charged.whole[i] ? l.marks : [] }));
}

/**
 * Writes a batch's rewritten bodies, Yjs states, secrets, fields and
 * sentences in one statement, touching no time and no revision, and moves
 * each page's counted bytes by what it changed, by `hoard_page_bytes()`'s
 * own rule, so the page and the DMs' total agree with it after. Counting
 * each change as it is written reads each value once, where counting the
 * page again would read every part of it through the policies a second
 * time, which Appendix A's worst case cannot afford. Every part of the
 * statement reads the rows as they stood before it, so each change is
 * counted against the old value, or by the growth of the labels it
 * replaced where the plan knows it, so no body is written out as text
 * twice to be counted. One statement goes out at once, so the
 * next batch is rewritten while the server stores this one. Answers each
 * page's change.
 */
async function writeBatch(tx: Queryable, campaignId: string, ids: readonly string[], planned: PlannedBatch, labelDeltas: ReadonlyMap<string, number>): Promise<Map<string, number>> {
  const { bodies, secrets, fields, truths, sentences } = planned;
  const written = new Map(bodies.map((b) => [b.id, b]));
  // The documents go as one JSON list each and the Yjs states as one binary value with each one's place in it, so no
  // large text is escaped into an array literal on the way and parsed out of one on the server.
  const states = ids.map((id) => written.get(id)?.ydoc ?? null);
  const offsets: number[] = [];
  let at = 0;
  for (const state of states) {
    offsets.push(at);
    at += state?.length ?? 0;
  }
  const { rows } = await tx.query<{ id: string; d: string }>(
    `with s as (
       update page_secrets s set body = coalesce(v.j, s.body), anchor = coalesce(v.a, s.anchor)
         from (select u.page_id, u.id, nullif(e.j, 'null'::jsonb) as j, decode(u.a, 'hex') as a, u.g, case when u.g is null then octet_length(o.body::text) end as was
                 from unnest($9::uuid[], $10::uuid[], $12::text[], $13::bigint[]) with ordinality as u (page_id, id, a, g, n)
                 join jsonb_array_elements($11::jsonb) with ordinality as e (j, n) on e.n = u.n
                 join page_secrets o on o.campaign_id = $1 and o.page_id = u.page_id and o.id = u.id) v
        where s.campaign_id = $1 and s.page_id = v.page_id and s.id = v.id
        returning s.page_id as id, coalesce(v.g, octet_length(s.body::text) - v.was) as d),
     f as (
       update page_fields f set value = v.value::jsonb
         from (select u.page_id, u.key, u.value, octet_length(o.value::text) as was
                 from unnest($14::uuid[], $15::text[], $16::text[]) as u (page_id, key, value)
                 join page_fields o on o.campaign_id = $1 and o.page_id = u.page_id and o.key = u.key) v
        where f.campaign_id = $1 and f.page_id = v.page_id and f.key = v.key
        returning f.page_id as id, octet_length(f.value::text) - v.was as d),
     t as (
       update page_true_values t set value = v.value::jsonb
         from (select u.page_id, u.id, u.value, octet_length(o.value::text) as was
                 from unnest($23::uuid[], $24::uuid[], $25::text[]) as u (page_id, id, value)
                 join page_true_values o on o.campaign_id = $1 and o.page_id = u.page_id and o.id = u.id) v
        where t.campaign_id = $1 and t.page_id = v.page_id and t.id = v.id
        returning t.page_id as id, octet_length(t.value::text) - v.was as d),
     l as (
       update page_links l set sentence = v.s, sentence_at = v.a, sentence_len = v.n, sentence_marks = v.m
         from (select u.page_id, u.id, u.s, u.a, u.n, u.m::jsonb as m, octet_length(o.sentence) + coalesce(octet_length(o.sentence_marks::text), 0) as was
                 from unnest($17::uuid[], $18::uuid[], $19::text[], $20::int[], $21::int[], $22::text[]) as u (page_id, id, s, a, n, m)
                 join page_links o on o.campaign_id = $1 and o.source_page_id = u.page_id and o.id = u.id) v
        where l.campaign_id = $1 and l.source_page_id = v.page_id and l.id = v.id and l.detached_at is null
          and (l.sentence, l.sentence_at, l.sentence_len, l.sentence_marks) is distinct from (v.s, v.a, v.n, v.m)
        returning l.source_page_id as id, octet_length(l.sentence) + coalesce(octet_length(l.sentence_marks::text), 0) - v.was as d),
     moved as (select m.id, sum(m.d) as d from (select id, d from s union all select id, d from f union all select id, d from t union all select id, d from l) m group by m.id),
     u as materialized (
       select x.id, nullif(e.j, 'null'::jsonb) as j, case when x.yl < 0 then null else substring($4::bytea from x.yo + 1 for x.yl) end as y, x.d, x.g
         from unnest($2::uuid[], $5::int[], $6::int[], $7::bigint[], $8::bigint[]) with ordinality as x (id, yo, yl, d, g, n)
         join jsonb_array_elements($3::jsonb) with ordinality as e (j, n) on e.n = x.n),
     v as materialized (
       select u.id, u.j, u.y, u.d + coalesce(moved.d, 0)
                + case when u.j is null then 0 when u.g is not null then u.g else octet_length(u.j::text) - octet_length(o.body::text) end
                + case when u.y is null then 0 else octet_length(u.y) - coalesce(octet_length(o.body_ydoc), 0) end as delta
         from u join pages o on o.campaign_id = $1 and o.id = u.id left join moved on moved.id = u.id)
     update pages p set body = coalesce(v.j, p.body), body_ydoc = coalesce(v.y, p.body_ydoc), text_bytes = p.text_bytes + v.delta
       from v
      where p.campaign_id = $1 and p.id = v.id and (v.j is not null or v.y is not null or v.delta <> 0)
      returning p.id, v.delta::text as d`,
    [
      campaignId,
      ids,
      `[${ids.map((id) => written.get(id)?.body ?? "null").join(",")}]`,
      Buffer.concat(states.flatMap((state) => (state === null ? [] : [state]))),
      offsets,
      states.map((state) => state?.length ?? -1),
      ids.map((id) => labelDeltas.get(id) ?? 0),
      ids.map((id) => written.get(id)?.grew ?? null),
      secrets.map((x) => x.pageId),
      secrets.map((x) => x.id),
      `[${secrets.map((x) => x.body ?? "null").join(",")}]`,
      secrets.map((x) => x.anchor),
      secrets.map((x) => x.grew),
      fields.map((x) => x.pageId),
      fields.map((x) => x.key),
      fields.map((x) => x.value),
      sentences.map((r) => r.pageId),
      sentences.map((r) => r.handle),
      sentences.map((r) => r.sentence.sentence),
      sentences.map((r) => r.sentence.at),
      sentences.map((r) => r.sentence.len),
      sentences.map((r) => JSON.stringify(r.marks)),
      truths.map((x) => x.pageId),
      truths.map((x) => x.id),
      truths.map((x) => x.value),
    ],
  );
  return new Map(rows.map((r) => [r.id, Number(r.d)]));
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const list = out.get(key(item));
    if (list === undefined) out.set(key(item), [item]);
    else list.push(item);
  }
  return out;
}
