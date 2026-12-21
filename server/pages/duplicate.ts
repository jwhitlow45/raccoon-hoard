import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { CAMPAIGN_NAME_MAX } from "#shared/campaigns.ts";
import type { BodyJson } from "#shared/editor/check.ts";
import { linkBlocks } from "#shared/editor/handles.ts";
import { nameKeys, pageTitle, SENTENCES_MAX_BYTES, type MadeAudience } from "#shared/pages.ts";
import { fieldOf, PAGE_TYPES } from "#shared/pageTypes.ts";
import { enforceNamed, HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { insertCover, insertUses, lockImages, type SourceUse } from "./images.ts";
import { relabelDoc } from "./labels.ts";
import { documentSentences, LinksMoved } from "./links.ts";
import { checkCap, DAY, insertNewPage, lockCap, newPagesKey, storeBytes, type PageDeps } from "./pages.ts";
import { copySource, linkKey, WRITES_BY_ROLE, type PageCopySource } from "./project.ts";
import { buildAnchors, checkState, documentSources, insertSecrets } from "./secrets.ts";
import { chargeSentences, fieldSentences, type Mark, type Sentence } from "./sentences.ts";
import { lockWriter, refusedWrite, writerRole } from "./writer.ts";

/*
 * **Duplicate** (docs/design/m4-audiences.md, sections 5.6, 6 and 7,
 * D-261206-17, D-261206-45, D-261206-48, OPUS-17, OPUS-35). A writer's
 * copy of a page starts at its maker's narrowest audience and takes New
 * page's path (docs/design/m3-pages.md, section 5.2): the same refusals,
 * cap, daily budget, byte budget and free-disk stop, for the copy's
 * audience. It carries the title with " (copy)", the type, the body and
 * the fields, every link under a new handle with a row of its own, a use
 * of each image its source's body uses, its source's cover with its point
 * and description (docs/design/m4b-covers.md, section 5.5, D-261211-112),
 * and nothing else: no readers, no history and no detached links. A copy
 * is always of its source's budget, so it adds no image and its uses pass
 * the budget's rule as its source's did (docs/design/m4b-images.md,
 * section 5.7, D-261206-17). Each secret is copied with a new ID at its
 * place, only you, with its links and uses, and the copy's body gets its
 * Yjs state and anchors as a save builds them, so no reveal is copied
 * (docs/design/m4-audiences.md, section 5.6). A link
 * keeps its target only where the copier reads it, so a copy never points
 * at a page its maker cannot read, and a target deleted for good and one
 * hidden from the copier leave the same dead row.
 */

type Actor = { account: string; campaign: string };

/** The SQLSTATE of a foreign key that names a row that is gone. */
const FOREIGN_KEY = "23503";

/** What the copy's title adds to its page's. */
export const COPY_SUFFIX = " (copy)";

/**
 * The copy's title: the page's with " (copy)", the page's cut, then
 * trimmed, to fit the title's 80 code points (section 5.6). A cut never
 * splits a character, and the copy's title passes the title's rule, since
 * " (copy)" is visible and every code point kept was the stored title's.
 */
export function copyTitle(title: string): string {
  const points = [...title];
  for (let n = Math.min(points.length, CAMPAIGN_NAME_MAX - [...COPY_SUFFIX].length); n >= 0; n--) {
    const copied = pageTitle(points.slice(0, n).join("").trimEnd() + COPY_SUFFIX);
    if (copied !== null) return copied;
  }
  throw new Error("a copy's title always fits the rule");
}

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A body with a new handle in place of each mention's and page link's,
 * the same handle always taking the same new one, so a page link over
 * several text nodes stays one link. `renewed` gains each handle as the
 * walk meets it, in document order. The body passed `checkBody()` when it
 * was stored, which bounds its depth, and a UUID in place of a UUID keeps
 * its size and its shape.
 */
export function renewHandles(doc: unknown, renewed: Map<string, string>, fresh: () => string = randomUUID): unknown {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (!isPlain(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "attrs" && isPlain(item) && typeof item.link === "string") {
        let handle = renewed.get(item.link);
        if (handle === undefined) {
          handle = fresh();
          renewed.set(item.link, handle);
        }
        out[key] = { ...item, link: handle };
      } else {
        out[key] = walk(item);
      }
    }
    return out;
  };
  return walk(doc);
}

/**
 * A link row of the copy: where it sits, its new handle, the target it
 * keeps or null, its sentence and the marks of the other mentions in it,
 * its secret's new ID or null, and the source row's label, a page-wide
 * name already, null for a page link's (D-261206-48).
 */
export type CopiedLink = { part: string; handle: string; target: string | null; sentence: Sentence; marks: Mark[]; secret: string | null; label: string | null; value: string | null };

/** A value only some of the page's readers read, as the copy holds it: its new ID, its part and value, its links under new handles. */
export type CopiedTruth = { id: string; part: string; value: unknown; keys: string[] | null };

/** A secret of the copy: its new ID, its place, its body with new handles, and the images it uses. */
export type CopiedSecret = { id: string; at: number; place: number; body: unknown; images: string[] };

/** The copy's body, fields, secrets, values only some read and link rows, built from what `copySource()` read. */
export type PageCopy = { body: unknown; fields: Array<{ key: string; value: unknown; matchKeys: string[] | null }>; links: CopiedLink[]; secrets: CopiedSecret[]; truths: CopiedTruth[] };

/**
 * Builds the copy from its source: the body and each pages field with a
 * new handle for every link, and a row for each handle, the body's and the
 * fields' apart, so a body handle that was a field's dead link in the
 * source stays a body link with a dead row of its own. A row keeps the
 * source row's target when the copier reads it, else none (`copySource()`).
 * The sentences are what a save of the copy would store: the pages
 * fields' page-wide values first, in the type's order, then the public
 * body's in document order, then the secrets', then the pages fields'
 * values only the DMs read, in the type's order, charged against the
 * page's 128 KiB (docs/design/m3-pages.md, section 5.7, M4C3-OPUS-11),
 * which is a save's order by rank, since every item of a copy is only you
 * (`chargeItemSentences()`), so the copy's first save rewrites none of
 * them. Each secret gets a new ID, and its links are rows
 * of that secret, a handle the public body also holds staying the public
 * body's, as a save keeps them (`documentSentences()`,
 * docs/design/m4-audiences.md, section 5.9).
 */
export function buildCopy(source: Omit<PageCopySource, "title" | "images" | "cover" | "trueCover" | "truths" | "labels"> & Partial<Pick<PageCopySource, "labels" | "truths">>, fresh: () => string = randomUUID): PageCopy {
  const targetOf = (part: string, old: string) => source.targets.get(linkKey(part, old)) ?? null;
  const labelOf = (part: string, old: string) => source.labels?.get(linkKey(part, old)) ?? null;
  const links: CopiedLink[] = [];
  let left = SENTENCES_MAX_BYTES;
  const order = PAGE_TYPES[source.type].fields.map((f) => f.key);
  // Each value only some read takes a new ID, which its pages field's rows carry, so they read under its audience
  // alone, as the source's do (M4C3-OPUS-9).
  const truths: CopiedTruth[] = (source.truths ?? []).map((t) => ({ id: fresh(), part: t.part, value: t.value, keys: t.keys }));
  /** A pages field's list with a new handle for each entry, and a row for each, charged in order. `value` names the copy's value only the DMs read that holds them. */
  const renewEntries = (key: string, list: unknown, value: string | null): unknown => {
    const field = fieldOf(source.type, key);
    if (field?.kind !== "pages" || !Array.isArray(list)) return list;
    const entries = (list as unknown[]).map((entry) => (isPlain(entry) && typeof entry.link === "string" ? { old: entry.link, link: fresh(), text: typeof entry.text === "string" ? entry.text : "" } : null));
    const kept = entries.flatMap((e) => (e === null ? [] : [e]));
    const found = fieldSentences(field.label, kept.map((e) => e.text), kept.map((e) => e.link));
    const charged = chargeSentences(found, left);
    left = charged.left;
    kept.forEach((e, i) =>
      links.push({ part: key, handle: e.link, target: targetOf(key, e.old), sentence: charged.sentences[i]!, marks: charged.whole[i] ? found[i]!.marks : [], secret: null, label: labelOf(key, e.old), value }),
    );
    return (list as unknown[]).map((entry, i) => {
      const e = entries[i];
      return e ? { ...(entry as Record<string, unknown>), link: e.link } : entry;
    });
  };
  // The page-wide values in the type's order, as a save charges them. The values only the DMs read come after the body.
  const byOrder = [...source.fields].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  const fields: PageCopy["fields"] = byOrder.filter((f) => !order.includes(f.key));
  for (const key of order) {
    const f = byOrder.find((x) => x.key === key);
    if (f !== undefined) fields.push({ ...f, value: renewEntries(key, f.value, null) });
  }
  // A body mention whose source row holds no label, or that has no row, which only a stored text past a label's bounds
  // leaves after milestone 4c's run, takes its stored text within those bounds, as the run labels a dead row, so the
  // copy's first save keeps it.
  const storedTexts = new Map<string, string>();
  for (const doc of [source.body, ...source.secrets.map((s) => s.body)]) {
    for (const block of linkBlocks(doc)) for (const link of block.links) if (link.kind === "mention" && !storedTexts.has(link.handle)) storedTexts.set(link.handle, block.text.slice(link.from, link.to));
  }
  const bodyLabel = (old: string) => {
    const label = labelOf("body", old);
    if (label !== null) return label;
    const text = storedTexts.get(old);
    const points = text === undefined ? 0 : [...text].length;
    return text !== undefined && points >= 1 && points <= 200 ? text : null;
  };
  const renewed = new Map<string, string>();
  const labels = new Map<string, string>();
  const renewedBody = renewHandles(source.body, renewed, fresh);
  const renewedSecrets = source.secrets.map((s) => ({ id: fresh(), at: s.at, place: s.place, body: renewHandles(s.body, renewed, fresh), images: s.images }));
  for (const [old, handle] of renewed) {
    const label = bodyLabel(old);
    if (label !== null) labels.set(handle, label);
  }
  // Each mention of the copy reads its row's label, as a save would store it, so a body stored before milestone 4c's
  // labels, one handle under two texts, saves unchanged once copied (D-261206-46).
  const body = relabelDoc(renewedBody, labels).doc;
  const secrets = renewedSecrets.map((s) => ({ ...s, body: relabelDoc(s.body, labels).doc }));
  const found = documentSentences(documentSources(body as BodyJson, secrets));
  const charged = chargeSentences(found, left);
  left = charged.left;
  const sentences = new Map(found.map((l, i) => [l.handle, { sentence: charged.sentences[i]!, marks: charged.whole[i] ? l.marks : [], secret: l.secret }]));
  for (const key of order) {
    const t = truths.find((x) => x.part === key);
    if (t !== undefined) t.value = renewEntries(key, t.value, t.id);
  }
  for (const [old, handle] of renewed) {
    const at = sentences.get(handle);
    links.push({ part: "body", handle, target: targetOf("body", old), sentence: at?.sentence ?? { sentence: "", at: 0, len: 0 }, marks: at?.marks ?? [], secret: at?.secret ?? null, label: labels.get(handle) ?? null, value: null });
  }
  return { body, fields, links, secrets, truths };
}

/**
 * The page to copy, under the policies, before anything is spent: a page
 * the actor cannot read answers `404 not_found`, and one they read but do
 * not write by role `403 read_only`, before its trash state is read, so a
 * Player's copy of a page shared with them is refused as their other
 * writes are (docs/design/m4-audiences.md, section 2, Requests, OPUS-4).
 * Its owner decides the copy's audience: none for a DM page, else the
 * actor, whose own only-me page it then is.
 */
async function sourceOwner(tx: Queryable, campaignId: string, pageId: string): Promise<string | null> {
  const { rows } = await tx.query<{ owner_id: string | null; writes: boolean }>(`select p.owner_id, ${WRITES_BY_ROLE} as writes from pages p where p.campaign_id = $1 and p.id = $2`, [campaignId, pageId]);
  const row = rows[0];
  if (!row) throw new HttpError(404, "not_found");
  if (!row.writes) throw new HttpError(403, "read_only");
  return row.owner_id;
}

/**
 * **Duplicate** (section 5.6), in New page's order: the write right, the
 * page under the policies, the free disk, the daily budget for the copy's
 * audience, the campaign's lock and the role read again, then the cap's
 * lock, the page `for share` under W, so its body, fields and links come
 * from one state while a save of it waits (section 6, rule 3), and a role
 * narrowed meanwhile misses it and answers as `refusedWrite()` reads it,
 * then the page in the trash, the count, the copy, its uses and its cover,
 * each image, the cover's among them, locked in ID order in one call before
 * any use is written, and its bytes. The copy
 * of a DM page is the DMs' (`dms`), and of an only-me page the same owner's
 * (`author`), a promoted DM's included (OPUS-17, D-261206-45). Returns the
 * copy's ID and audience.
 */
export async function duplicatePage(tx: Queryable, deps: PageDeps, actor: Actor, pageId: string, log: Pick<FastifyBaseLogger, "info">): Promise<{ pageId: string; audience: MadeAudience }> {
  await writerRole(tx, actor);
  const ownerId = await sourceOwner(tx, actor.campaign, pageId);
  if (!(await deps.disk.free())) throw new HttpError(507, "storage_full");
  const audience: MadeAudience = ownerId === null ? "dms" : "author";
  enforceNamed(await deps.limits.reserve(tx, newPagesKey(audience, actor.account), DAY, deps.config.NEW_PAGES_PER_DAY), "pages:new", log, { max: deps.config.NEW_PAGES_PER_DAY });
  await lockWriter(tx, actor);
  await lockCap(tx, actor.campaign, ownerId);
  const held = await tx.query<{ trashed: boolean }>("select p.trashed_at is not null as trashed from pages p where p.campaign_id = $1 and p.id = $2 for share", [actor.campaign, pageId]);
  const row = held.rows[0];
  if (!row) throw await refusedWrite(tx, actor.campaign, pageId);
  if (row.trashed) throw new HttpError(409, "page_in_trash");
  await checkCap(tx, deps, actor.campaign, ownerId);
  const source = await copySource(tx, actor.campaign, pageId);
  if (source === null) throw new Error("a page held by its copy was not readable to its writer");
  const copy = buildCopy(source);
  // Each mention takes its row's label, which can be longer than the text a body stored before milestone 4c held, so
  // the copy meets a save's bounds before anything of it is stored (M4C3-ASTRA-04).
  checkState({ body: copy.body as BodyJson, secrets: copy.secrets.map((s) => ({ id: s.id, at: s.at, place: s.place, body: s.body as BodyJson, bytes: 0, sent: false })) });
  const copyId = randomUUID();
  // The alias stays the alias, and the real name takes " (copy)" as a title with none does, since the DM reads that
  // name as the page's (docs/design/m4-audiences.md, section 5.6, D-261206-17).
  const realName = source.truths.find((t) => t.part === "title");
  const named = typeof realName?.value === "string" ? copyTitle(realName.value) : null;
  await insertNewPage(tx, actor, { id: copyId, type: source.type, title: named === null ? copyTitle(source.title) : source.title, audience, ownerId, body: copy.body });
  for (const truth of copy.truths) {
    // Each value only some read starts only you, with no readers and no reveal (D-261206-17).
    const value = truth.part === "title" && named !== null ? named : truth.value;
    const keys = truth.part === "title" && named !== null ? nameKeys(named) : truth.keys;
    const put = await tx.query("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience) values ($1, $2, $3, $4, $5::jsonb, $6, 'dms')", [
      actor.campaign,
      copyId,
      truth.id,
      truth.part,
      JSON.stringify(value),
      keys,
    ]);
    if (put.rowCount !== 1) throw new Error("a copied value only the DMs read was not stored");
  }
  for (const field of copy.fields) {
    const put = await tx.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, $4, $5)", [actor.campaign, copyId, field.key, JSON.stringify(field.value), field.matchKeys]);
    if (put.rowCount !== 1) throw new Error("a copied field was not stored");
  }
  if (copy.secrets.length > 0) {
    // As a save of the copy would build them, so its first save and milestone 5 read the same state (D-261206-19).
    const anchors = buildAnchors(copy.body as BodyJson, copy.secrets);
    const kept = await tx.query("update pages set body_ydoc = $3 where campaign_id = $1 and id = $2", [actor.campaign, copyId, Buffer.from(anchors.state)]);
    if (kept.rowCount !== 1) throw new Error("a copy's Yjs state was not stored");
    await insertSecrets(tx, actor.campaign, copyId, copy.secrets, anchors.anchors);
  }
  await insertCopiedLinks(tx, actor.campaign, copyId, copy.links);
  const uses: SourceUse[] = [...source.images.map((id) => ({ secret: null, id })), ...copy.secrets.flatMap((s) => s.images.map((id) => ({ secret: s.id, id })))];
  await lockImages(tx, [...uses.map((u) => u.id), ...(source.cover === null ? [] : [source.cover.image]), ...(source.trueCover === null ? [] : [source.trueCover.image])]);
  await insertUses(tx, actor.campaign, copyId, uses);
  // The cover is a row of its own, so the copy keeps it once, whether its image is also in the body or not, and the
  // true cover goes with the real name.
  if (source.cover !== null) await insertCover(tx, actor.campaign, copyId, source.cover);
  if (source.trueCover !== null && named !== null) await insertCover(tx, actor.campaign, copyId, source.trueCover, "true_cover");
  await storeBytes(tx, deps, actor.campaign, { id: copyId, ownerId, textBytes: 0 });
  return { pageId: copyId, audience };
}

/**
 * The copy's link rows in one statement. A target deleted for good since
 * it was read fails the foreign key, which runs the duplicate once more
 * (`LinksMoved`, `retryIfLinksMoved()`), when that target reads as gone
 * and its row as dead.
 */
async function insertCopiedLinks(tx: Queryable, campaignId: string, copyId: string, links: readonly CopiedLink[]): Promise<void> {
  if (links.length === 0) return;
  try {
    const { rowCount } = await tx.query(
      `insert into page_links (source_page_id, id, campaign_id, source_part, source_secret, source_value, target_page_id, sentence, sentence_at, sentence_len, sentence_marks, label)
       select $2, v.id, $1, v.p, v.k, v.v, v.t, v.s, v.a, v.n, v.m::jsonb, v.l
         from (select u.id, u.p, u.k, u.v, u.t, u.s, u.a, u.n, u.m, u.l
                 from unnest($3::uuid[], $4::text[], $5::uuid[], $6::text[], $7::int[], $8::int[], $9::uuid[], $10::text[], $11::text[], $12::uuid[]) as u (id, p, t, s, a, n, k, m, l, v)) v`,
      [
        campaignId,
        copyId,
        links.map((l) => l.handle),
        links.map((l) => l.part),
        links.map((l) => l.target),
        links.map((l) => l.sentence.sentence),
        links.map((l) => l.sentence.at),
        links.map((l) => l.sentence.len),
        links.map((l) => l.secret),
        links.map((l) => JSON.stringify(l.marks)),
        links.map((l) => l.label),
        links.map((l) => l.value),
      ],
    );
    if (rowCount !== links.length) throw new Error("a copy's links were not all stored");
  } catch (err) {
    if ((err as { code?: unknown }).code === FOREIGN_KEY) throw new LinksMoved();
    throw err;
  }
}
