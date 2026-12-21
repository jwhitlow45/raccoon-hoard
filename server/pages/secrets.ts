import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment } from "y-prosemirror";
import { BODY_MAX_BYTES, BODY_MAX_HANDLES, BODY_MAX_IMAGES, byteLength, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, SECRETS_MAX, type BodyJson, type CheckedSecret } from "#shared/editor/check.ts";
import { bodyHandles, mixedHandles } from "#shared/editor/handles.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { DMS_RANK, type ChargeRanks } from "../audiences/ranks.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";
import { bySecret, chargeItemSentences, documentSentences, rankedSources, type LinkRow, type NarrowSentences } from "./links.ts";
import { marksText, utf8Bytes, type Mark, type Sentence } from "./sentences.ts";

/*
 * A save's secrets (docs/design/m4-audiences.md, sections 1, 5.9, 6 and 7,
 * D-261206-18 to D-261206-21, M4D-ASTRA-05, M4D-ASTRA-07, M4-SEC-11,
 * M4-SEC-12). The route checks the DM's whole document and splits it
 * (`checkDocument()`), and under the page's lock this file decides what
 * the save leaves: each secret the document holds at its new place, each
 * stored secret it leaves out kept at its old index cut to the body's
 * length and after the others there, and each stored secret `deleted`
 * names gone, so no save, a stale or broken one included, deletes a
 * secret by leaving it out (D-261206-20). It checks that state against the
 * page's bounds, builds the public body's Yjs state with each secret's
 * anchor, writes the secrets, and records the order changes of pairs at
 * one index, so a reader's page time moves only for what they read.
 *
 * It reads a stored secret's body only for a secret the save keeps, which
 * the state's bounds count, and for the properties route and the audience
 * route, which charge the items' link sentences again (`chargeItemsAgain()`), and never
 * for an answer: the page answer reads secrets through
 * server/pages/project.ts alone (server/pages/projectSource.test.ts).
 */

/** The fragment of the body's Yjs document the body lives in, which milestone 5 keeps (Appendix A). */
export const BODY_FRAGMENT = "prosemirror";

/** Each order change counts this many bytes of its page's text, as `hoard_page_bytes()` counts it (section 5.9). */
export const ORDER_CHANGE_BYTES = 64;

/** Each deleted secret's stamp counts this many bytes of its page's text, as `hoard_page_bytes()` counts it (M4C2-SEC-05). */
export const STAMP_BYTES = 64;

/**
 * A stored secret as the save decides on it: its ID and place, the bytes
 * its stored body counts, and its body only when the save keeps it
 * unchanged.
 */
export type StoredSecret = { id: string; at: number; place: number; storedBytes: number; body: BodyJson | null };

/**
 * A secret of the state a save leaves: its ID, its place, its body, its
 * size, whether the document sent it, and for a kept one whether the save
 * gave a handle it shared a new one, so its body is written too.
 */
export type StateSecret = { id: string; at: number; place: number; body: BodyJson; bytes: number; sent: boolean; renewed?: boolean };

/** What a save does to its page's secrets. */
export type SecretPlan = {
  /** The public body, as the document sent it. */
  body: BodyJson;
  /** Every secret the save leaves, by `at`, then `place`. */
  secrets: StateSecret[];
  /** Secrets the document holds that the page does not: inserted, only you. */
  added: string[];
  /** Stored secrets the save keeps without its document holding them. */
  kept: string[];
  /** The bytes the kept secrets' stored bodies count, by `hoard_page_bytes()`'s rule. */
  keptBytes: number;
  /** Stored secrets `deleted` names, which go with their links, uses, order changes and history. */
  removed: string[];
  /** Pairs of secrets, each first by ID, that share an index after the save, whose order change rows may stay. */
  sharing: Array<[string, string]>;
  /** Pairs that shared an index before and after the save and whose order it swapped, stamped now. */
  swapped: Array<[string, string]>;
};

/**
 * The page's stored secrets, under the policies, which give a DM writer
 * every one: each one's ID and place, and the body of each the save keeps,
 * so the state's bounds count it. A secret the document sends or `deleted`
 * names has its body read by no one here.
 */
export async function storedSecrets(tx: Queryable, campaignId: string, pageId: string, notKept: readonly string[]): Promise<StoredSecret[]> {
  const { rows } = await tx.query<{ id: string; at: number; place: number; stored_bytes: number; body: BodyJson | null }>(
    `select s.id, s.at, s.place, octet_length(s.body::text) as stored_bytes, case when s.id = any($3::uuid[]) then null else s.body end as body
       from page_secrets s where s.campaign_id = $1 and s.page_id = $2
      order by s.at, s.place, s.id`,
    [campaignId, pageId, notKept],
  );
  return rows.map((r) => ({ id: r.id, at: r.at, place: r.place, storedBytes: r.stored_bytes, body: r.body }));
}

/** The number of top-level blocks of a body. */
function blocksOf(body: BodyJson): number {
  return Array.isArray(body.content) ? body.content.length : 0;
}

/**
 * The state a save leaves (section 5.9): the document's secrets at their
 * places, then each stored secret it leaves out and `deleted` does not
 * name at its old index cut to the public body's length, after the
 * document's secrets there and in its old order, and the pairs whose order
 * changed. A pure function of what the save sent and what was stored.
 */
export function planSecrets(body: BodyJson, sent: readonly CheckedSecret[], stored: readonly StoredSecret[], deleted: ReadonlySet<string>): SecretPlan {
  const before = new Map(stored.map((s) => [s.id, s]));
  const sentIds = new Set(sent.map((s) => s.id));
  const length = blocksOf(body);
  const secrets: StateSecret[] = sent.map((s) => ({ id: s.id, at: s.at, place: s.place, body: s.body, bytes: s.bytes, sent: true }));
  const placed = new Map<number, number>();
  for (const s of secrets) placed.set(s.at, Math.max(placed.get(s.at) ?? 0, s.place + 1));
  const kept: string[] = [];
  let keptBytes = 0;
  const removed: string[] = [];
  for (const s of stored) {
    if (sentIds.has(s.id)) continue;
    if (deleted.has(s.id)) {
      removed.push(s.id);
      continue;
    }
    if (s.body === null) throw new Error("a kept secret's body was not read");
    const at = Math.min(s.at, length);
    const place = placed.get(at) ?? 0;
    placed.set(at, place + 1);
    secrets.push({ id: s.id, at, place, body: s.body, bytes: byteLength(JSON.stringify(s.body)), sent: false });
    kept.push(s.id);
    keptBytes += s.storedBytes;
  }
  secrets.sort((a, b) => a.at - b.at || a.place - b.place);
  const sharing: Array<[string, string]> = [];
  const swapped: Array<[string, string]> = [];
  for (let i = 0; i < secrets.length; i++) {
    for (let j = i + 1; j < secrets.length && secrets[j]!.at === secrets[i]!.at; j++) {
      const [a, b] = secrets[i]!.id < secrets[j]!.id ? [secrets[i]!, secrets[j]!] : [secrets[j]!, secrets[i]!];
      sharing.push([a.id, b.id]);
      const was = { a: before.get(a.id), b: before.get(b.id) };
      if (was.a === undefined || was.b === undefined || was.a.at !== was.b.at) continue;
      if (Math.sign(was.a.place - was.b.place) !== Math.sign(a.place - b.place)) swapped.push([a.id, b.id]);
    }
  }
  return { body, secrets, added: sent.filter((s) => !before.has(s.id)).map((s) => s.id), kept, keptBytes, removed, sharing, swapped };
}

/** The whole document the state is, its secrets spliced in, as a DM's next read gives it. */
export function stateDocument(plan: Pick<SecretPlan, "body" | "secrets">): BodyJson {
  return spliceDocument(plan.body, plan.secrets);
}

/** The image nodes a body holds, counted as `checkBody()` counts them. */
function imageNodes(doc: unknown): number {
  let n = 0;
  const stack: unknown[] = [doc];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node !== "object" || node === null || Array.isArray(node)) continue;
    const { type, content } = node as { type?: unknown; content?: unknown };
    if (type === "image") n++;
    if (Array.isArray(content)) stack.push(...content);
  }
  return n;
}

/**
 * The bounds on the state a save leaves (section 7, M4D-ASTRA-05): 100
 * secrets, the public body's 256 KiB, each secret's 64 KiB, the whole
 * document's 512 KiB, 500 handles and 100 images across it, so saves that
 * keep leaving out the secrets they replace cannot grow past them. A size
 * answers `400 page_too_big` naming its part, and the rest
 * `400 invalid_body`, as the route answers the document sent. It runs
 * again on whatever a later step changes before the state is stored.
 */
export function checkState(plan: Pick<SecretPlan, "body" | "secrets">): void {
  if (plan.secrets.length > SECRETS_MAX) throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
  const bodyBytes = byteLength(JSON.stringify(plan.body));
  if (bodyBytes > BODY_MAX_BYTES) throw new HttpError(400, "page_too_big", { extra: { bytes: bodyBytes, max: BODY_MAX_BYTES } });
  for (const s of plan.secrets) {
    const bytes = byteLength(JSON.stringify(s.body));
    if (bytes > SECRET_MAX_BYTES) throw new HttpError(400, "page_too_big", { extra: { bytes, max: SECRET_MAX_BYTES, part: "secret" } });
  }
  const doc = stateDocument(plan);
  const bytes = byteLength(JSON.stringify(doc));
  if (bytes > DOCUMENT_MAX_BYTES) throw new HttpError(400, "page_too_big", { extra: { bytes, max: DOCUMENT_MAX_BYTES, part: "document" } });
  // A kept secret's stored mention and a page link the document sends under one handle are refused too (M4C3-ASTRA-11).
  if (bodyHandles(doc).length > BODY_MAX_HANDLES || imageNodes(doc) > BODY_MAX_IMAGES || mixedHandles(doc)) throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
}

/** A source of a document's links and images: the public body's blocks, null, or a secret by its ID, and its blocks. */
export type DocumentSource = { secret: string | null; doc: unknown };

/**
 * The sources of a DM's document in document order: the public blocks
 * before the first secret, that secret, the blocks up to the next, and so
 * on, so a walk source by source meets every link in the order the
 * document holds it. `secrets` is by `at`, then `place`.
 */
export function documentSources(body: BodyJson, secrets: ReadonlyArray<{ id: string; at: number; body: unknown }>): DocumentSource[] {
  if (secrets.length === 0) return [{ secret: null, doc: body }];
  const blocks = Array.isArray(body.content) ? body.content : [];
  const sources: DocumentSource[] = [];
  let next = 0;
  for (const secret of secrets) {
    if (secret.at > next) sources.push({ secret: null, doc: { type: "doc", content: blocks.slice(next, secret.at) } });
    next = Math.max(next, secret.at);
    sources.push({ secret: secret.id, doc: secret.body });
  }
  if (next < blocks.length) sources.push({ secret: null, doc: { type: "doc", content: blocks.slice(next) } });
  return sources;
}

/**
 * The Yjs client the server builds a body's state as. Fixed, so one public
 * body always gives the same state and the same anchors, byte for byte,
 * and the bytes a page counts never depend on chance. Each build is a new
 * document, and in this milestone the state never leaves the server, so
 * no two documents built as this client ever meet.
 */
const BUILD_CLIENT = 1;

/** The public body's Yjs state and each secret's anchor into it, by ID. */
export type Anchors = { state: Uint8Array; anchors: Map<string, Uint8Array> };

/**
 * Builds the public body's Yjs document with `y-prosemirror` and each
 * secret's anchor, a relative position after the top-level block before
 * it, `assoc` −1, or at the start (D-261206-19, section 5.9), encoded, so
 * the JSON, `body_ydoc` and the anchors hold the same text (M4-SEC-11).
 * Milestone 5 resolves the anchors itself, so a block deleted around one
 * leaves it at the nearest position left (Appendix A). Built as one fixed
 * client (`BUILD_CLIENT`), the same body gives the same bytes.
 */
export function buildAnchors(body: BodyJson, secrets: ReadonlyArray<{ id: string; at: number }>): Anchors {
  const ydoc = new Y.Doc();
  ydoc.clientID = BUILD_CLIENT;
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  prosemirrorJSONToYXmlFragment(editorSchema, body, fragment);
  const anchors = new Map<string, Uint8Array>();
  for (const s of secrets) anchors.set(s.id, Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment, s.at, -1)));
  const state = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return { state, anchors };
}

/** The top-level index an anchor resolves to in a body's Yjs state, or null when it resolves nowhere: what milestone 5 reads, and the tests. */
export function anchorIndex(state: Uint8Array, anchor: Uint8Array): number | null {
  const ydoc = new Y.Doc();
  Y.applyUpdate(ydoc, state);
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(anchor), ydoc);
  const index = at !== null && at.type === fragment ? at.index : null;
  ydoc.destroy();
  return index;
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/**
 * Writes the state's secrets once the page's row is updated (section 5.9):
 * each new one inserted, only you, with no readers, and each stored one
 * the save sent or kept given its place and anchor, its body when sent.
 * A stored secret's time moves when its body or its index among the
 * public blocks changes, never for its order among secrets at one index or
 * its audience (M4D-ASTRA-07, M4-SEC-12). Deleting comes later, once the
 * links and images it takes are settled (`deleteSecrets()`).
 */
export async function writeSecrets(tx: Queryable, campaignId: string, pageId: string, plan: SecretPlan, anchors: Map<string, Uint8Array>): Promise<void> {
  const added = new Set(plan.added);
  await insertSecrets(
    tx,
    campaignId,
    pageId,
    plan.secrets.filter((s) => added.has(s.id)),
    anchors,
  );
  const anchorOf = (id: string) => hex(anchorFor(anchors, id));
  const stays = plan.secrets.filter((s) => !added.has(s.id));
  if (stays.length > 0) {
    // A kept secret's body is null here and stays as stored, but for one whose shared handles the save renewed, whose
    // time stays since its text did not change. The comparison reads the row as it was before this statement, as an
    // update's expressions do.
    const { rowCount } = await tx.query(
      `update page_secrets s
          set body = coalesce(v.b::jsonb, s.body), anchor = decode(v.a, 'hex'), at = v.at, place = v.place,
              updated_at = case when (v.sent and s.body is distinct from v.b::jsonb) or s.at <> v.at then now() else s.updated_at end
         from unnest($3::uuid[], $4::text[], $5::text[], $6::int[], $7::int[], $8::boolean[]) as v (id, b, a, at, place, sent)
        where s.campaign_id = $1 and s.page_id = $2 and s.id = v.id`,
      [
        campaignId,
        pageId,
        stays.map((s) => s.id),
        stays.map((s) => (s.sent || s.renewed ? JSON.stringify(s.body) : null)),
        stays.map((s) => anchorOf(s.id)),
        stays.map((s) => s.at),
        stays.map((s) => s.place),
        stays.map((s) => s.sent),
      ],
    );
    if (rowCount !== stays.length) throw new Error("a page's secrets changed while its save held the page");
  }
}

function anchorFor(anchors: Map<string, Uint8Array>, id: string): Uint8Array {
  const anchor = anchors.get(id);
  if (anchor === undefined) throw new Error("a secret was written without its anchor");
  return anchor;
}

/**
 * Inserts new secrets of a page, each only you with no readers, the
 * audience every secret starts at, a copied one included (D-261206-17).
 */
export async function insertSecrets(tx: Queryable, campaignId: string, pageId: string, secrets: ReadonlyArray<{ id: string; at: number; place: number; body: unknown }>, anchors: Map<string, Uint8Array>): Promise<void> {
  if (secrets.length === 0) return;
  const { rowCount } = await tx.query(
    `insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place)
     select $1, $2, v.id, 'dms', v.b::jsonb, decode(v.a, 'hex'), v.at, v.place
       from unnest($3::uuid[], $4::text[], $5::text[], $6::int[], $7::int[]) as v (id, b, a, at, place)`,
    [campaignId, pageId, secrets.map((s) => s.id), secrets.map((s) => JSON.stringify(s.body)), secrets.map((s) => hex(anchorFor(anchors, s.id))), secrets.map((s) => s.at), secrets.map((s) => s.place)],
  );
  if (rowCount !== secrets.length) throw new Error("a page's new secrets were not all stored");
}

/**
 * Deletes the secrets `deleted` names, with their links, image uses, order
 * changes and history through their foreign keys. Their trigger,
 * `hoard_lock_history()`, takes the campaign's `history_bytes` row before
 * the cascade reaches a history row (section 6, rule 6, M4D-ASTRA-16), and
 * the caller has locked every image a use of theirs names, in ID order,
 * before this (docs/design/m4b-images.md, section 6, rule 1).
 */
export async function deleteSecrets(tx: Queryable, campaignId: string, pageId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const { rowCount } = await tx.query("delete from page_secrets where campaign_id = $1 and page_id = $2 and id = any($3::uuid[])", [campaignId, pageId, ids]);
  if (rowCount !== ids.length) throw new Error("a page's secrets changed while its save held the page");
}

/**
 * Keeps the page's order changes (section 5.9, M4-SEC-12): a pair no
 * longer at one index loses its row, since the secret that moved has a
 * newer time of its own, and a pair whose order the save swapped is
 * stamped now. So a swap moves a reader's page time only when the reader
 * reads both secrets, which the rows' read policy decides.
 */
export async function writeOrderChanges(tx: Queryable, campaignId: string, pageId: string, plan: Pick<SecretPlan, "sharing" | "swapped">): Promise<void> {
  await tx.query(
    `delete from secret_order_changes o
      where o.campaign_id = $1 and o.page_id = $2
        and not exists (select 1 from unnest($3::uuid[], $4::uuid[]) as k (f, s) where k.f = o.first_id and k.s = o.second_id)`,
    [campaignId, pageId, plan.sharing.map((p) => p[0]), plan.sharing.map((p) => p[1])],
  );
  if (plan.swapped.length === 0) return;
  await tx.query(
    `insert into secret_order_changes (campaign_id, page_id, first_id, second_id)
     select $1, $2, k.f, k.s from unnest($3::uuid[], $4::uuid[]) as k (f, s)
     on conflict (page_id, first_id, second_id) do update set changed_at = excluded.changed_at`,
    [campaignId, pageId, plan.swapped.map((p) => p[0]), plan.swapped.map((p) => p[1])],
  );
}

/** The secrets' link sentences a write cuts: each row's new sentence and marks, by handle and secret, and how many bytes the page's rows change by, sentences and marks together. */
export type SecretSentences = { rows: Array<{ handle: string; secret: string; sentence: Sentence; marks: Mark[] }>; delta: number };

/**
 * The page's items' link sentences charged again against `left`, what its
 * 128 KiB of sentences has once its page-wide fields and its public body
 * are charged (docs/design/m3-pages.md, section 7): its secrets' and its
 * pages fields' values only some read, by their audiences' ranks, widest
 * first (`chargeItemSentences()`), so the narrowest are cut first, to
 * their own words and then to nothing, and no reader learns from a cut
 * sentence that text they cannot read took the room (docs/design/m4-audiences.md,
 * As built of milestone 4c's commits 2 and 4, M4C3-OPUS-11). The
 * properties route needs it once a pages field grows, and the audience
 * route once an item's audience moves it among the others. The secrets'
 * links are in the order a save takes them, the first secret by rank
 * holding a handle owning it (`documentSentences()`), each sentence the one
 * a save would store, from its secret's stored body, and a row its
 * secret's body does not hold, which no save leaves, is emptied, as the
 * next save would detach it. Unless `always`, the secrets keep their
 * stored sentences when those and every value's whole ones fit, whatever
 * their order, so the common write reads no secret. `always` is for a
 * write that moved an item or left the items more room, so a sentence cut
 * for room takes it back (M4C3-SOL-06), and a page with no secret's row
 * still reads no secret. `written` holds the values a properties write
 * sets, by key. Answers the secrets' cut, null when they keep their stored
 * sentences, the values' sentences, the written values' by key, and what
 * is left.
 */
export async function chargeItemsAgain(
  tx: Queryable,
  campaignId: string,
  pageId: string,
  left: number,
  rows: readonly LinkRow[],
  ranks: ChargeRanks,
  opts: { always: boolean; written?: ReadonlyMap<string, ReadonlyArray<{ words: string; full: Sentence; marks: Mark[] }>> },
): Promise<{ cut: SecretSentences | null; values: NarrowSentences; written: Map<string, { sentences: Sentence[]; whole: boolean[] }>; left: number }> {
  const held = rows.filter((r) => r.part === "body" && r.secret !== null && r.detachedAt === null);
  const stored = held.reduce((sum, r) => sum + r.sentenceBytes, 0);
  if (!opts.always && stored <= left) {
    // When nothing need be cut, whatever the order, the secrets keep what they store and only the values are charged.
    const values = await chargeItemSentences(tx, campaignId, pageId, left - stored, [], rows, ranks, opts.written);
    if (!values.cut) return { cut: null, values: values.stored, written: values.written, left: values.left };
  }
  const secrets =
    held.length === 0 ? [] : (await tx.query<{ id: string; body: BodyJson }>("select s.id, s.body from page_secrets s where s.campaign_id = $1 and s.page_id = $2 order by s.at, s.place, s.id", [campaignId, pageId])).rows;
  const ownerOf = new Map(held.map((r) => [r.id, r.secret]));
  // By the secrets' ranks, as the save that stored the rows took them, so each handle's sentence is its owner's.
  const found = documentSentences(rankedSources(secrets.map((s) => ({ secret: s.id, doc: s.body })), ranks)).filter((l) => l.secret !== null && ownerOf.get(l.handle) === l.secret);
  const charged = await chargeItemSentences(tx, campaignId, pageId, left, bySecret(found).map(([id, links]) => ({ rank: ranks.secrets.get(id) ?? DMS_RANK, kind: 0, links })), rows, ranks, opts.written);
  const met = new Set(found.map((l) => l.handle));
  const orphans = held.filter((r) => !met.has(r.id)).map((r) => ({ handle: r.id, secret: r.secret!, sentence: { sentence: "", at: 0, len: 0 }, marks: [] as Mark[] }));
  const cut = found.map((l) => {
    const at = charged.secrets.get(l)!;
    return { handle: l.handle, secret: l.secret!, sentence: at.sentence, marks: at.whole ? l.marks : [] };
  });
  const marksBefore = held.reduce((sum, r) => sum + r.marksBytes, 0);
  return {
    cut: {
      rows: [...cut, ...orphans],
      delta: cut.reduce((sum, c) => sum + utf8Bytes(c.sentence.sentence), 0) - stored + [...cut, ...orphans].reduce((sum, r) => sum + utf8Bytes(marksText(r.marks)), 0) - marksBefore,
    },
    values: charged.stored,
    written: charged.written,
    left: charged.left,
  };
}

/** Writes the secrets' sentences `chargeItemsAgain()` gave, those that changed. The page's row lock holds every row since it read them. */
export async function writeSecretSentences(tx: Queryable, campaignId: string, pageId: string, cut: SecretSentences): Promise<void> {
  if (cut.rows.length === 0) return;
  await tx.query(
    `update page_links l set sentence = v.s, sentence_at = v.a, sentence_len = v.n, sentence_marks = v.m::jsonb
       from unnest($3::uuid[], $4::uuid[], $5::text[], $6::int[], $7::int[], $8::text[]) as v (id, k, s, a, n, m)
      where l.campaign_id = $1 and l.source_page_id = $2 and l.id = v.id and l.source_part = 'body' and l.source_secret = v.k and l.detached_at is null
        and (l.sentence, l.sentence_at, l.sentence_len, l.sentence_marks) is distinct from (v.s, v.a, v.n, v.m::jsonb)`,
    [campaignId, pageId, cut.rows.map((r) => r.handle), cut.rows.map((r) => r.secret), cut.rows.map((r) => r.sentence.sentence), cut.rows.map((r) => r.sentence.at), cut.rows.map((r) => r.sentence.len), cut.rows.map((r) => JSON.stringify(r.marks))],
  );
}
