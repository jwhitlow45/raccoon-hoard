import { randomInt } from "node:crypto";
import * as Y from "yjs";
import { prosemirrorJSONToYXmlFragment, yXmlFragmentToProseMirrorRootNode } from "y-prosemirror";
import { BODY_MAX_BYTES, BODY_MAX_HANDLES, BODY_MAX_IMAGES, byteLength, DOCUMENT_MAX_BYTES, SECRET_MAX_BYTES, SECRETS_MAX, SECRETS_PER_CAMPAIGN_MAX, type BodyJson, type CheckedSecret } from "#shared/editor/check.ts";
import { bodyHandles, mixedHandles } from "#shared/editor/handles.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import { spliceDocument } from "#shared/editor/secrets.ts";
import { liveDoc } from "#shared/live/liveDoc.ts";
import { HttpError } from "../auth/http.ts";
import type { Queryable } from "../auth/tx.ts";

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
 * the state's bounds count, and never for an answer: the page answer reads
 * secrets through server/pages/project.ts alone
 * (server/pages/projectSource.test.ts).
 */

/** The fragment of the body's Yjs document the body lives in, which milestone 5 keeps (Appendix A). */
export const BODY_FRAGMENT = "prosemirror";

/** Each order change counts this many bytes of its page's text, as `hoard_page_bytes()` counts it (section 5.9). */
export const ORDER_CHANGE_BYTES = 64;

/** Each deleted secret's stamp counts this many bytes of its page's text, as `hoard_page_bytes()` counts it (M4C2-SEC-05). */
export const STAMP_BYTES = 64;

/**
 * Each deleted secret's ID a page keeps counts this many bytes of its text, as `hoard_page_bytes()` counts it
 * (docs/design/m5-coediting.md, section 1).
 */
export const DELETED_SECRET_BYTES = 64;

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
  /** Pairs that shared an index before and after the save and whose order it swapped, stamped with the save's content time. */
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
 * A room's store gives `places`, every secret's index and place as the
 * room holds them, which a kept secret takes in place of its old ones
 * (docs/design/m5-coediting.md, section 5.8).
 */
export function planSecrets(body: BodyJson, sent: readonly CheckedSecret[], stored: readonly StoredSecret[], deleted: ReadonlySet<string>, places: ReadonlyMap<string, { at: number; place: number }> | null = null): SecretPlan {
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
    const held = places?.get(s.id);
    const at = held?.at ?? Math.min(s.at, length);
    const place = held?.place ?? placed.get(at) ?? 0;
    placed.set(at, Math.max(placed.get(at) ?? 0, place + 1));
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
 * `400 invalid_body`, as the route answers the document sent. No handle
 * may be both a mention's and a page link's, and none two secrets', so the
 * DM's next document, the state read back, passes `checkDocument()`
 * (M4C4-ASTRA-10). It runs again on whatever a later step changes before
 * the state is stored.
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
  // A kept secret's stored mention and a page link the document sends under one handle are refused too (M4C3-ASTRA-11),
  // and so is a handle two secrets hold, which the save renews in the kept one before this runs.
  if (bodyHandles(doc).length > BODY_MAX_HANDLES || imageNodes(doc) > BODY_MAX_IMAGES || mixedHandles(doc) || sharedHandle(plan.secrets)) throw new HttpError(400, "invalid_body", { extra: { field: "doc" } });
}

/** Whether two secrets hold one handle (`SHARED_SECRET_HANDLE`), each secret's own handles counted once. */
function sharedHandle(secrets: ReadonlyArray<{ body: unknown }>): boolean {
  const held = new Set<string>();
  for (const secret of secrets) {
    const own = bodyHandles(secret.body);
    if (own.some((h) => held.has(h))) return true;
    for (const h of own) held.add(h);
  }
  return false;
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
 * The Yjs client a save builds a body as, to make its secrets' anchors.
 * Fixed, so one public body always gives the same anchors, byte for byte.
 * No state built as this client is stored any more, and a load never takes
 * one 4c or Duplicate stored, since it has no history: a room builds the
 * body again under a drawn client, so a state built as this client never
 * reaches a reader (ROOMS-FABLE-11).
 */
const BUILD_CLIENT = 1;

/** The public body's Yjs state and each secret's anchor into it, by ID. */
export type Anchors = { state: Uint8Array; anchors: Map<string, Uint8Array> };

/**
 * Builds the public body's Yjs document with `y-prosemirror` and each
 * secret's anchor, a relative position after the top-level block before
 * it, `assoc` −1, or at the start (D-261206-19, section 5.9), encoded, so
 * the JSON, the anchors and a state stored from the build hold the same
 * text (M4-SEC-11). Since milestone 5a a save stores no state, and a
 * room's first load builds the body again, each anchor from its `at`
 * (docs/design/m5-coediting.md, section 1 and Appendix J).
 * Milestone 5 resolves the anchors itself, so a block deleted around one
 * leaves it at the nearest position left (Appendix A). Built as one fixed
 * client (`BUILD_CLIENT`), the same body gives the same bytes.
 */
export function buildAnchors(body: BodyJson, secrets: ReadonlyArray<{ id: string; at: number }>): Anchors {
  const ydoc = buildDocument(body, BUILD_CLIENT);
  const anchors = anchorsIn(ydoc, secrets);
  const state = Y.encodeStateAsUpdate(ydoc);
  ydoc.destroy();
  return { state, anchors };
}

/** A stored secret's index among the public blocks and its anchor, as a save finds them. */
export type StoredAnchor = { at: number; anchor: Uint8Array };

/**
 * The least client a build draws. Every drawn client takes five bytes, so a state's size never varies with its draw,
 * and a test can tell a drawn client from a number that came from data, as one carrying a hidden byte count would
 * (ROOMS-FABLE-6).
 */
export const DRAWN_CLIENT_MIN = 2 ** 28;

/** A build's client, drawn at random from `DRAWN_CLIENT_MIN` up (D-261222-152). */
export function drawClient(): number {
  return randomInt(DRAWN_CLIENT_MIN, 2 ** 32);
}

/**
 * A document built from its JSON as `clientId`, with garbage collection on
 * (docs/design/m5-coediting.md, section 1): a room's under a client drawn
 * at random for that build (Appendix J, D-261222-152), and the anchors'
 * under `BUILD_CLIENT`. Throws for JSON the schema refuses. Once built it
 * takes a fresh client, so the build's drawn client never stays the
 * room's, and nothing written into the document later stands under the
 * build's client (EDIT-FABLE-47).
 */
export function buildDocument(json: BodyJson, clientId: number): Y.Doc {
  const ydoc = liveDoc({ gc: true });
  ydoc.clientID = clientId;
  try {
    prosemirrorJSONToYXmlFragment(editorSchema, json, ydoc.getXmlFragment(BODY_FRAGMENT));
  } catch (err) {
    ydoc.destroy();
    throw err;
  }
  let fresh = clientId;
  while (fresh === clientId) fresh = drawClient();
  ydoc.clientID = fresh;
  return ydoc;
}

/**
 * Whether a document holds exactly the stored JSON beside it, read back
 * through the editor's schema. Bytes can decode and still hold other text,
 * as a single changed byte often does, so a room checks each stored state
 * it loads, and the JSON, the record, wins where they differ
 * (docs/design/m5-coediting.md, Appendix J).
 *
 * The conversion repairs what it converts: it deletes a node the schema
 * refuses from the document itself, so a state with one more block than
 * its JSON can convert equal, and an anchor counted in its bytes would sit
 * a block off. So before converting, the fragment must hold as many blocks
 * as the JSON and no structs or deletions waiting on others, and a
 * conversion that changed the document refuses it (STORED-DOCS-OPUS-9).
 * A refused document is destroyed and built again from the JSON, so the
 * repair never reaches a room. ProseMirror's own equality reads attributes
 * by key, so y-prosemirror's attributes, which have no prototype, compare
 * equal to the JSON's.
 *
 * The JSON is compared as the shared document can hold it. y-prosemirror
 * keeps marks on text alone, so a mention or a line break made bold, which
 * the editor allows, holds no mark in any build, and comparing with the
 * mark would refuse every build of such a page and give it a new history
 * at each load (ROOMS-OPUS-1, MENTION-MARKS).
 */
export function documentHolds(ydoc: Y.Doc, json: BodyJson): boolean {
  const fragment = ydoc.getXmlFragment(BODY_FRAGMENT);
  if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) return false;
  if (fragment.length !== (json.content?.length ?? 0)) return false;
  let repaired = false;
  const repair = () => {
    repaired = true;
  };
  ydoc.on("update", repair);
  try {
    const node = yXmlFragmentToProseMirrorRootNode(fragment, editorSchema);
    return !repaired && node.eq(editorSchema.nodeFromJSON(textMarksOnly(json)));
  } catch {
    return false;
  } finally {
    ydoc.off("update", repair);
  }
}

type JsonNode = { type?: unknown; marks?: unknown; content?: unknown[] };

/** A node and its children with the marks of every node but text taken off, as a build from it holds them. */
function textMarksOnly<T>(node: T): T {
  const { marks, content, ...rest } = node as JsonNode;
  return { ...rest, ...(marks !== undefined && rest.type === "text" ? { marks } : {}), ...(content !== undefined ? { content: content.map(textMarksOnly) } : {}) } as T;
}

/**
 * Each secret's anchor into a body's stored state, by ID, which a save
 * that leaves the body's JSON as it is keeps, with its history, so every
 * anchor resolves in the state a room then loads (docs/design/m5-coediting.md,
 * section 1, D-261225-6). A stored secret keeps its stored anchor while its
 * `at` stays and that anchor still resolves to it there. A room can leave
 * an anchor on a deleted block that resolves to its index, where a new one
 * would sit on the live block before it, so a save that changed only
 * secrets a reader cannot read would send that reader other bytes for a
 * secret it reads (DOCSTORE-SOL-04, STORED-DOCS-OPUS-7). Throws for bytes
 * that do not apply.
 */
export function anchorsInState(state: Uint8Array, secrets: ReadonlyArray<{ id: string; at: number }>, stored: ReadonlyMap<string, StoredAnchor> = new Map()): Map<string, Uint8Array> {
  const ydoc = liveDoc();
  try {
    Y.applyUpdate(ydoc, state);
    const anchors = anchorsIn(ydoc, secrets);
    for (const s of secrets) {
      const old = stored.get(s.id);
      if (old !== undefined && old.at === s.at && indexIn(ydoc, old.anchor) === s.at) anchors.set(s.id, old.anchor);
    }
    return anchors;
  } finally {
    ydoc.destroy();
  }
}

/** The page's stored secrets' indexes and anchors, by ID, which a save that keeps the body's state keeps where they still hold. */
export async function storedAnchors(tx: Queryable, campaignId: string, pageId: string): Promise<Map<string, StoredAnchor>> {
  const { rows } = await tx.query<{ id: string; at: number; anchor: Buffer }>("select id, at, anchor from page_secrets where campaign_id = $1 and page_id = $2", [campaignId, pageId]);
  return new Map(rows.map((r) => [r.id, { at: r.at, anchor: new Uint8Array(r.anchor) }]));
}

/** Each secret's anchor into a body's document, by ID, encoded: a relative position after the top-level block before it, `assoc` −1. */
export function anchorsIn(body: Y.Doc, secrets: ReadonlyArray<{ id: string; at: number }>): Map<string, Uint8Array> {
  const fragment = body.getXmlFragment(BODY_FRAGMENT);
  const anchors = new Map<string, Uint8Array>();
  for (const s of secrets) anchors.set(s.id, Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(fragment, s.at, -1)));
  return anchors;
}

/** The top-level index an anchor resolves to in a body's Yjs state, or null when it resolves nowhere: what milestone 5 reads, and the tests. */
export function anchorIndex(state: Uint8Array, anchor: Uint8Array): number | null {
  const ydoc = liveDoc();
  try {
    Y.applyUpdate(ydoc, state);
    return indexIn(ydoc, anchor);
  } finally {
    ydoc.destroy();
  }
}

/** The top-level index an anchor resolves to in a body's document, or null when it resolves nowhere or does not decode. */
export function indexIn(body: Y.Doc, anchor: Uint8Array): number | null {
  // Defined before the position resolves, so a fragment applied from bytes has its own type, not a placeholder.
  const fragment = body.getXmlFragment(BODY_FRAGMENT);
  try {
    const at = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(anchor), body);
    return at !== null && at.type === fragment ? at.index : null;
  } catch {
    return null;
  }
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/**
 * What a room's store writes of its secrets beside their rows
 * (docs/design/m5-coediting.md, section 5.8): the state and struct count of
 * each secret it stores, each document's last accepted change time, which
 * a secret it adds takes, the history the room gave each secret it adds,
 * and for each stored secret it writes or places the times a change of
 * its body or index moves its time to the later of: its own last change no
 * store wrote, and the body's last change where the body's change moved
 * it. Either may be null, and a secret with neither keeps its time, so no
 * store gives a secret its own time or that of a document its readers may
 * not know of (STORE-OPUS-6, STORE-FABLE-13). `moved` is its last move no
 * store wrote, where the store places it anew, which alone stamps a pair
 * whose order it swapped (STORE-OPUS-17).
 */
export type RoomSecrets = {
  /**
   * Each written document's state and struct count, and the history the state begins, null where it keeps the stored
   * one: a secret stored for the first time and a document built again from its JSON (compaction) begin one, and the
   * state's struct count is then its build count (D-261222-149, D-261222-40).
   */
  states: ReadonlyMap<string, { state: Uint8Array; structs: number; history: string | null }>;
  times: ReadonlyMap<string, string>;
  secretTimes: ReadonlyMap<string, { own: string | null; body: string | null; moved: string | null }>;
};

/**
 * Writes the state's secrets once the page's row is updated (section 5.9):
 * each new one inserted, only you, with no readers, and each stored one
 * the save sent or kept given its place and anchor, its body when sent.
 * A stored secret's time moves when its body or its index among the
 * public blocks changes, never for its order among secrets at one index or
 * its audience (M4D-ASTRA-07, M4-SEC-12), to the save's content time `at`
 * (server/pages/time.ts). Deleting comes later, once the links and images
 * it takes are settled (`deleteSecrets()`).
 *
 * A room's store (`room`) writes each secret's state where the room gives
 * one and keeps every history but the one a state begins, and a time that
 * moves goes to the latest of
 * the row's and those `room.secretTimes` gives it, staying where it gives
 * none, so no store's time reaches a reader and none moves back past a
 * write between (docs/design/m5-coediting.md, section 5.8).
 */
export async function writeSecrets(tx: Queryable, campaignId: string, pageId: string, plan: SecretPlan, anchors: Map<string, Uint8Array>, at: string, room: RoomSecrets | null = null): Promise<void> {
  const added = new Set(plan.added);
  const fresh = plan.secrets.filter((s) => added.has(s.id));
  await insertSecrets(tx, campaignId, pageId, fresh, anchors, at, room?.times);
  if (room !== null && fresh.length > 0) {
    // A new secret's history begins with the state it is first stored with, so that state's count is its build count.
    const { rowCount } = await tx.query(
      `update page_secrets s set ydoc = v.y, ydoc_id = v.h, ydoc_structs = v.n, ydoc_build_structs = v.n
         from unnest($3::uuid[], $4::bytea[], $5::uuid[], $6::int[]) as v (id, y, h, n)
        where s.campaign_id = $1 and s.page_id = $2 and s.id = v.id`,
      [campaignId, pageId, fresh.map((s) => s.id), fresh.map((s) => Buffer.from(roomState(room, s.id).state)), fresh.map((s) => historyBegun(room, s.id)), fresh.map((s) => roomState(room, s.id).structs)],
    );
    if (rowCount !== fresh.length) throw new Error("a page's new secrets were not all stored");
  }
  const anchorOf = (id: string) => hex(anchorFor(anchors, id));
  const stays = plan.secrets.filter((s) => !added.has(s.id));
  if (stays.length === 0) return;
  if (room !== null) {
    const { rowCount } = await tx.query(
      `update page_secrets s
          set body = coalesce(v.b::jsonb, s.body), anchor = decode(v.a, 'hex'), at = v.at, place = v.place,
              ydoc = coalesce(v.y, s.ydoc), ydoc_structs = coalesce(v.n, s.ydoc_structs),
              ydoc_id = coalesce(v.h, s.ydoc_id), ydoc_build_structs = case when v.h is null then s.ydoc_build_structs else v.n end,
              updated_at = case when (v.b is not null and s.body is distinct from v.b::jsonb) or s.at <> v.at then greatest(s.updated_at, v.o::timestamptz, v.t::timestamptz) else s.updated_at end
         from unnest($3::uuid[], $4::text[], $5::text[], $6::int[], $7::int[], $8::bytea[], $9::int[], $10::text[], $11::text[], $12::uuid[]) as v (id, b, a, at, place, y, n, o, t, h)
        where s.campaign_id = $1 and s.page_id = $2 and s.id = v.id`,
      [
        campaignId,
        pageId,
        stays.map((s) => s.id),
        stays.map((s) => (s.sent || s.renewed ? JSON.stringify(s.body) : null)),
        stays.map((s) => anchorOf(s.id)),
        stays.map((s) => s.at),
        stays.map((s) => s.place),
        stays.map((s) => {
          const state = room.states.get(s.id);
          return state === undefined ? null : Buffer.from(state.state);
        }),
        stays.map((s) => room.states.get(s.id)?.structs ?? null),
        stays.map((s) => room.secretTimes.get(s.id)?.own ?? null),
        stays.map((s) => room.secretTimes.get(s.id)?.body ?? null),
        stays.map((s) => room.states.get(s.id)?.history ?? null),
      ],
    );
    if (rowCount !== stays.length) throw new Error("a page's secrets changed while its store held the page");
    return;
  }
  // A kept secret's body is null here and stays as stored, but for one whose shared handles the save renewed, whose
  // time stays since its text did not change. The comparison reads the row as it was before this statement, as an
  // update's expressions do. A secret whose stored body the save changes loses its state and counts in the same
  // statement, so no load takes a state older than its JSON, and takes a new history, so a tab holding its old text
  // hears that it changed. One whose body stays equal keeps them, so no reader of it hears of a save that changed
  // another document (docs/design/m5-coediting.md, section 1, D-261225-6).
  const { rowCount } = await tx.query(
    `update page_secrets s
        set body = coalesce(v.b::jsonb, s.body), anchor = decode(v.a, 'hex'), at = v.at, place = v.place,
            ydoc = case when v.b is null or s.body = v.b::jsonb then s.ydoc end,
            ydoc_id = case when v.b is null or s.body = v.b::jsonb then s.ydoc_id else gen_random_uuid() end,
            ydoc_structs = case when v.b is null or s.body = v.b::jsonb then s.ydoc_structs end,
            ydoc_build_structs = case when v.b is null or s.body = v.b::jsonb then s.ydoc_build_structs end,
            updated_at = case when (v.sent and s.body is distinct from v.b::jsonb) or s.at <> v.at then $9::timestamptz else s.updated_at end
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
      at,
    ],
  );
  if (rowCount !== stays.length) throw new Error("a page's secrets changed while its save held the page");
}

function roomState(room: RoomSecrets, id: string): { state: Uint8Array; structs: number } {
  const state = room.states.get(id);
  if (state === undefined) throw new Error("a room's new secret was stored without its state");
  return state;
}

function historyBegun(room: RoomSecrets, id: string): string {
  const history = room.states.get(id)?.history;
  if (history === undefined || history === null) throw new Error("a room's new secret was stored without its history");
  return history;
}

function anchorFor(anchors: Map<string, Uint8Array>, id: string): Uint8Array {
  const anchor = anchors.get(id);
  if (anchor === undefined) throw new Error("a secret was written without its anchor");
  return anchor;
}

/** The constraint name `hoard_secrets_capped()` raises under past the campaign's cap. */
const SECRETS_CAP = "page_secrets_per_campaign";

/**
 * Inserts new secrets of a page, each only you with no readers, the
 * audience every secret starts at, a copied one included (D-261206-17),
 * each with the write's content time `at`, or the transaction's for a new
 * page's copies, which no one read before. Every path that adds a secret
 * comes here, so each meets the database's bound of 50,100, which the
 * insert's trigger counts under the campaign's secrets lock
 * (`hoard_secrets_capped()`), as `409 secret_limit`. Each caller then asks
 * `holdSecretsCap()` once its deletions are done (server/pages/secretCap.test.ts).
 */
export async function insertSecrets(tx: Queryable, campaignId: string, pageId: string, secrets: ReadonlyArray<{ id: string; at: number; place: number; body: unknown }>, anchors: Map<string, Uint8Array>, at: string | null = null, times: ReadonlyMap<string, string> = new Map()): Promise<void> {
  if (secrets.length === 0) return;
  let rowCount: number | null;
  try {
    ({ rowCount } = await tx.query(
      `insert into page_secrets (campaign_id, page_id, id, audience, body, anchor, at, place, updated_at)
       select $1, $2, v.id, 'dms', v.b::jsonb, decode(v.a, 'hex'), v.at, v.place, coalesce(v.t::timestamptz, $8::timestamptz, now())
         from unnest($3::uuid[], $4::text[], $5::text[], $6::int[], $7::int[], $9::text[]) as v (id, b, a, at, place, t)`,
      [campaignId, pageId, secrets.map((s) => s.id), secrets.map((s) => JSON.stringify(s.body)), secrets.map((s) => hex(anchorFor(anchors, s.id))), secrets.map((s) => s.at), secrets.map((s) => s.place), at, secrets.map((s) => times.get(s.id) ?? null)],
    ));
  } catch (err) {
    const { code, constraint } = err as { code?: unknown; constraint?: unknown };
    if (code === "23514" && constraint === SECRETS_CAP) throw new HttpError(409, "secret_limit", { extra: { max: SECRETS_PER_CAMPAIGN_MAX } });
    throw err;
  }
  if (rowCount !== secrets.length) throw new Error("a page's new secrets were not all stored");
}

/**
 * The route's bound on a campaign's secrets, 50,000 (D-261223-43): a
 * write that added more secrets than it deleted, once its deletions are
 * done, counts the campaign's secrets under the lock its insert's trigger
 * took and still holds, and is refused past the cap as `409
 * secret_limit`. So a save that swaps secrets at the cap, or deletes more
 * than it adds, passes, and a refused one rolls back whole. A write that
 * adds no more than it deletes asks nothing, since it leaves the campaign
 * no larger. Anything but a clear yes refuses.
 */
export async function holdSecretsCap(tx: Queryable, added: number, deleted: number): Promise<void> {
  if (added <= deleted) return;
  const { rows } = await tx.query<{ within: boolean | null }>("select hoard_secrets_within_cap() as within");
  if (rows[0]?.within !== true) throw new HttpError(409, "secret_limit", { extra: { max: SECRETS_PER_CAMPAIGN_MAX } });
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
 * stamped with the save's content time `at`. So a swap moves a reader's
 * page time only when the reader reads both secrets, which the rows' read
 * policy decides. A room's store (`room`) stamps a pair with the later of
 * its two secrets' last moves the store writes instead, the change that
 * swapped them, never a typing's time nor the newest of the store, and
 * `at` only where neither has one, which no room's store meets: only a
 * secret's move changes its order against another's, and a store places a
 * secret anew only where it writes the secret's move, the body's store
 * each move, an edit stored first's store its edit's own, and another
 * store the moves of the secrets it writes, keeping every other secret's
 * stored place (`restack()` in server/live/stores.ts). No stamp moves back
 * past a write between (STORE-FABLE-13, STORE-OPUS-13, STORE-OPUS-17).
 */
export async function writeOrderChanges(tx: Queryable, campaignId: string, pageId: string, plan: Pick<SecretPlan, "sharing" | "swapped">, at: string, room: Pick<RoomSecrets, "secretTimes"> | null = null): Promise<void> {
  await tx.query(
    `delete from secret_order_changes o
      where o.campaign_id = $1 and o.page_id = $2
        and not exists (select 1 from unnest($3::uuid[], $4::uuid[]) as k (f, s) where k.f = o.first_id and k.s = o.second_id)`,
    [campaignId, pageId, plan.sharing.map((p) => p[0]), plan.sharing.map((p) => p[1])],
  );
  if (plan.swapped.length === 0) return;
  const movedOf = (id: string) => room?.secretTimes.get(id)?.moved ?? null;
  await tx.query(
    `insert into secret_order_changes (campaign_id, page_id, first_id, second_id, changed_at)
     select $1, $2, k.f, k.s, coalesce(greatest(k.a::timestamptz, k.b::timestamptz), $5::timestamptz)
       from unnest($3::uuid[], $4::uuid[], $6::text[], $7::text[]) as k (f, s, a, b)
     on conflict (page_id, first_id, second_id) do update set changed_at = greatest(secret_order_changes.changed_at, excluded.changed_at)`,
    [campaignId, pageId, plan.swapped.map((p) => p[0]), plan.swapped.map((p) => p[1]), at, plan.swapped.map((p) => movedOf(p[0])), plan.swapped.map((p) => movedOf(p[1]))],
  );
}
