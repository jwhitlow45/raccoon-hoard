import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { CAMPAIGN_NAME_MAX } from "#shared/campaigns.ts";
import { pageTitle, SENTENCES_MAX_BYTES, type MadeAudience } from "#shared/pages.ts";
import { fieldOf, PAGE_TYPES } from "#shared/pageTypes.ts";
import { enforceNamed, HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { insertCover, insertUses, lockImages } from "./images.ts";
import { LinksMoved } from "./links.ts";
import { checkCap, DAY, insertNewPage, lockCap, newPagesKey, storeBytes, type PageDeps } from "./pages.ts";
import { copySource, linkKey, WRITES_BY_ROLE, type PageCopySource } from "./project.ts";
import { bodySentences, chargeSentences, fieldSentences, type Sentence } from "./sentences.ts";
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
 * section 5.7, D-261206-17). A link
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

/** A link row of the copy: where it sits, its new handle, the target it keeps or null, and its sentence. */
export type CopiedLink = { part: string; handle: string; target: string | null; sentence: Sentence };

/** The copy's body, fields and link rows, built from what `copySource()` read. */
export type PageCopy = { body: unknown; fields: Array<{ key: string; value: unknown; matchKeys: string[] | null }>; links: CopiedLink[] };

/**
 * Builds the copy from its source: the body and each pages field with a
 * new handle for every link, and a row for each handle, the body's and the
 * fields' apart, so a body handle that was a field's dead link in the
 * source stays a body link with a dead row of its own. A row keeps the
 * source row's target when the copier reads it, else none (`copySource()`).
 * The sentences are what a save of the copy would store: the pages
 * fields' first, in the type's order, then the body's in document order,
 * charged against the page's 128 KiB (docs/design/m3-pages.md, section
 * 5.7), so the copy's first save rewrites none of them.
 */
export function buildCopy(source: Omit<PageCopySource, "title" | "images" | "cover">, fresh: () => string = randomUUID): PageCopy {
  const targetOf = (part: string, old: string) => source.targets.get(linkKey(part, old)) ?? null;
  const links: CopiedLink[] = [];
  let left = SENTENCES_MAX_BYTES;
  const order = PAGE_TYPES[source.type].fields.map((f) => f.key);
  const byOrder = [...source.fields].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  const fields = byOrder.map((f) => {
    const field = fieldOf(source.type, f.key);
    if (field?.kind !== "pages" || !Array.isArray(f.value)) return f;
    const entries = (f.value as unknown[]).map((entry) => (isPlain(entry) && typeof entry.link === "string" ? { old: entry.link, link: fresh(), text: typeof entry.text === "string" ? entry.text : "" } : null));
    const kept = entries.flatMap((e) => (e === null ? [] : [e]));
    const charged = chargeSentences(fieldSentences(field.label, kept.map((e) => e.text)), left);
    left = charged.left;
    kept.forEach((e, i) => links.push({ part: f.key, handle: e.link, target: targetOf(f.key, e.old), sentence: charged.sentences[i]! }));
    const value = (f.value as unknown[]).map((entry, i) => {
      const e = entries[i];
      return e ? { ...(entry as Record<string, unknown>), link: e.link } : entry;
    });
    return { ...f, value };
  });
  const renewed = new Map<string, string>();
  const body = renewHandles(source.body, renewed, fresh);
  const found = bodySentences(body);
  const charged = chargeSentences(found, left);
  const sentences = new Map(found.map((l, i) => [l.handle, charged.sentences[i]!]));
  for (const [old, handle] of renewed) links.push({ part: "body", handle, target: targetOf("body", old), sentence: sentences.get(handle) ?? { sentence: "", at: 0, len: 0 } });
  return { body, fields, links };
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
  const copyId = randomUUID();
  await insertNewPage(tx, actor, { id: copyId, type: source.type, title: copyTitle(source.title), audience, ownerId, body: copy.body });
  for (const field of copy.fields) {
    const put = await tx.query("insert into page_fields (campaign_id, page_id, key, value, match_keys) values ($1, $2, $3, $4, $5)", [actor.campaign, copyId, field.key, JSON.stringify(field.value), field.matchKeys]);
    if (put.rowCount !== 1) throw new Error("a copied field was not stored");
  }
  await insertCopiedLinks(tx, actor.campaign, copyId, copy.links);
  await lockImages(tx, source.cover === null ? source.images : [...source.images, source.cover.image]);
  await insertUses(tx, actor.campaign, copyId, source.images);
  // The cover is a row of its own, so the copy keeps it once, whether its image is also in the body or not.
  if (source.cover !== null) await insertCover(tx, actor.campaign, copyId, source.cover);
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
      `insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len)
       select $2, v.id, $1, v.p, v.t, v.s, v.a, v.n
         from (select u.id, u.p, u.t, u.s, u.a, u.n from unnest($3::uuid[], $4::text[], $5::uuid[], $6::text[], $7::int[], $8::int[]) as u (id, p, t, s, a, n)) v`,
      [
        campaignId,
        copyId,
        links.map((l) => l.handle),
        links.map((l) => l.part),
        links.map((l) => l.target),
        links.map((l) => l.sentence.sentence),
        links.map((l) => l.sentence.at),
        links.map((l) => l.sentence.len),
      ],
    );
    if (rowCount !== links.length) throw new Error("a copy's links were not all stored");
  } catch (err) {
    if ((err as { code?: unknown }).code === FOREIGN_KEY) throw new LinksMoved();
    throw err;
  }
}
