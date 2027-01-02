import { z } from "zod";
import { SECRETS_MAX } from "../editor/check.ts";
import type { PageImage } from "../images.ts";
import type { LinkMap } from "../pages.ts";
import { MAX_FRAME_BYTES } from "./limits.ts";

/**
 * The live socket's messages (docs/design/m5-coediting.md, section 4 and
 * Appendix A): JSON text frames, each checked against a closed union of
 * strict objects with explicit bounds. Milestone 5a's first commit holds
 * the socket's own messages, `hello` and `ping` from the client and
 * `welcome` and `pong` from the server. Its second adds `open` and `close`
 * of a page, and `opened`, `update`, `mode` and `closed`, which carry a
 * page's access, and its third gives `opened` each document's history
 * and state, with `reset`. Each later commit adds the types it builds. A
 * type outside the union closes the socket `4003`.
 */

/** A lowercase version 4 UUID, as every ID on the socket is written. */
export const LiveId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

/** The first message, once, within 10 seconds: the protocol's version, the session the tab holds and the tab's own ID. */
export const HelloMessage = z.strictObject({ t: z.literal("hello"), v: z.number().int().min(1).max(1_000_000), session: LiveId, tab: LiveId });

export const PingMessage = z.strictObject({ t: z.literal("ping") });

/** Who a DM's preview reads as: the party, or one Player by account ID (docs/design/m4-audiences.md, section 5.4). */
export const LivePreview = z.union([z.literal("party"), LiveId]);

/**
 * The tab's own number for an open, which the `opened` or `closed` that
 * answers it carries, and the `closed` that later ends its subscription,
 * so an answer already on its way when the tab opened the page again, as
 * a preview or back as itself, never reads as the new open's (D-261225-1).
 */
export const OpenNumber = z.number().int().min(0).max(2_147_483_647);

/** A document on the socket: `body`, or a secret by its ID. */
export const LiveDoc = z.union([z.literal("body"), LiveId]);

/** The most documents a page holds: its body and its secrets. */
export const DOCS_A_PAGE = SECRETS_MAX + 1;

/**
 * The most `{`, `[` and `,` a frame or a joined edit holds, counted over the frame, and over a join's slices as they
 * come, before `JSON.parse` builds anything, since what a parse builds follows them and not the bytes: 8 MiB of nested arrays parse to 232 MiB of heap,
 * against 16 MiB for an honest edit of that size (FABLE-1, OPUS-5). No string the schema takes holds one, each being an
 * ID, `body`, a type or base64, so an honest message counts only its own structure: an edit 2,230 with every list at
 * its bound, an `open` with `have` for every document of a page 308, and 4,096 leaves room for lists to come.
 */
export const STRUCTURE_MAX = 4096;

/** The `{`, `[` and `,` of `text`, in a plain loop, since no parse of it may run first. */
export function structureOf(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 123 || c === 91 || c === 44) n++;
  }
  return n;
}

/**
 * A list of at most `max` entries, an array or a record, counted before zod reads any entry: zod reads every entry of a
 * list before it looks at its count, so a frame of thousands of one-letter keys would cost the thread a check and an
 * issue for each before the bound refused it. A value of another kind passes the count for `list` to refuse.
 */
export function counted<T extends z.ZodType>(max: number, list: T) {
  return z.custom<unknown>((value) => !pastCount(value, max)).pipe(list);
}

function pastCount(value: unknown, max: number): boolean {
  if (Array.isArray(value)) return value.length > max;
  if (typeof value !== "object" || value === null) return false;
  let n = 0;
  for (const key in value) if (Object.hasOwn(value, key) && ++n > max) return true;
  return false;
}

/** The most bytes of one state vector, base64: 4 KiB, far past the few clients a document's history holds. */
export const STATE_VECTOR_MAX = 4096;

/** The most streams a copy's edit names: past that its tab counts the oldest as another's. */
export const STREAMS_MAX = 8;

/**
 * Opens a page, as the socket's own viewer or, from a DM's socket only, as
 * a preview, with `have`, each document's history and state vector the
 * tab holds, so `opened` sends only what it lacks of a document of the
 * same history (docs/design/m5-coediting.md, section 5.3).
 *
 * An `open` also names the tab's stream, an ID each of a tab's page objects draws for itself, and a copy's edit the
 * streams its steps came from, so the guard tells a secret action of the edit's own streams from another's.
 */
export const OpenMessage = z.strictObject({
  t: z.literal("open"),
  page: LiveId,
  o: OpenNumber,
  preview: LivePreview.optional(),
  stream: LiveId.optional(),
  have: counted(DOCS_A_PAGE, z.record(LiveDoc, z.strictObject({ history: LiveId, sv: z.string().max(STATE_VECTOR_MAX).base64() }))).optional(),
});

export type OpenMessage = z.infer<typeof OpenMessage>;

/** What a tab holds of a document, as `have` names it: its history and its state vector, base64. */
export type HeldDoc = { history: string; sv: string };

/**
 * The `open` a tab sends, whose `have` names as many of the documents it holds as fit in one frame of
 * `MAX_FRAME_BYTES`: the body first, then the secrets in the order given, which is the page's, up to the first that
 * does not fit. It counts the frame's own bytes, never a number of documents, since a state vector grows with every
 * client that ever wrote in its document, so a page many people edited still fits. A document left out, or one whose
 * state vector passes `STATE_VECTOR_MAX`, comes whole, as with no `have`. The frame's bound of 64 KiB, raised for
 * edits with a cap on received bytes across the server, holds every document of an ordinary page, and only a page of
 * many documents many people wrote meets the rule (ROOMS-OPUS-13, D-261225-60).
 */
export function openMessage(open: { page: string; o: number; preview?: z.infer<typeof LivePreview>; stream?: string }, held: ReadonlyArray<readonly [string, HeldDoc]>): OpenMessage {
  // Every field but `have` is in the frame the count starts from, the stream among them.
  const base: OpenMessage = { t: "open", page: open.page, o: open.o, ...(open.preview === undefined ? {} : { preview: open.preview }), ...(open.stream === undefined ? {} : { stream: open.stream }) };
  const have: Record<string, HeldDoc> = {};
  const ordered = [...held.filter(([doc]) => doc === "body"), ...held.filter(([doc]) => doc !== "body")];
  let bytes = utf8Bytes(JSON.stringify({ ...base, have: {} }));
  let named = 0;
  for (const [doc, h] of ordered) {
    if (h.sv.length > STATE_VECTOR_MAX) continue;
    const entry = utf8Bytes(JSON.stringify(doc)) + 1 + utf8Bytes(JSON.stringify({ history: h.history, sv: h.sv })) + (named > 0 ? 1 : 0);
    if (bytes + entry > MAX_FRAME_BYTES) break;
    have[doc] = { history: h.history, sv: h.sv };
    bytes += entry;
    named++;
  }
  return named > 0 ? { ...base, have } : base;
}

const encoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return encoder.encode(text).length;
}

export const CloseMessage = z.strictObject({ t: z.literal("close"), page: LiveId });

/** The most an edit carries of each list (Appendix A): its secrets added, deleted and moved, and the new links' targets. */
export const EDIT_BOUNDS = { links: 500, add: SECRETS_MAX, delete: 200, move: SECRETS_MAX } as const;

/** The most bytes of an anchor, a relative position into the body: far past what one names. */
export const ANCHOR_MAX_BYTES = 64;

/**
 * The most of one slice of an edit in pieces, in characters of the edit's JSON, and the most bytes of the whole edit
 * joined (section 5.6). A slice leaves a frame room for its piece's other fields and the escapes of its quotes, and 8
 * MiB is 171 pieces, inside the frames' burst of 200 (D-261225-60).
 */
export const EDIT_SLICE_MAX = 48 * 1024;
export const EDIT_JOINED_MAX = 8 * 1024 * 1024;

/** A number the tab or the server counts: an edit's, a mode's, a relay's or a revision. */
const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Yjs bytes, base64: an update, a state, a snapshot or a relative position. Each is decoded and encoded again before use. */
const YBytes = z.string().base64();

/** The bytes padded base64 holds. */
function base64Bytes(text: string): number {
  return (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
}

/** An anchor, base64 of at most `ANCHOR_MAX_BYTES`. */
const Anchor = z
  .string()
  .max(Math.ceil(ANCHOR_MAX_BYTES / 3) * 4)
  .base64()
  .refine((text) => base64Bytes(text) <= ANCHOR_MAX_BYTES);

/**
 * A document's update under the history the tab holds it as. A secret the
 * same edit adds comes with its first state alone, and a part for it
 * answers `invalid` (Appendix L step 1).
 */
export const EditPart = z.strictObject({ doc: LiveDoc, history: LiveId, update: YBytes });

/**
 * The IDs of the secrets the sender holds, in its order, as the edit leaves them. Past the page's own bound by an
 * edit's adds: two writers who each add the hundredth secret at once leave a tab showing 101, whose next edit then
 * meets the page's bound, `too_many_secrets`, and not the frame's.
 */
const SecretOrder = counted(SECRETS_MAX + EDIT_BOUNDS.add, z.array(LiveId));

/**
 * The row changes an edit makes with its updates (section 5.5): each new
 * secret with its anchor and its first state, each secret deleted by
 * **Delete secret**, each moved anchor, and with an `add` or a `move` the
 * order all of them leave. An edit that joins several changes names the
 * newest order alone, since places out of orders of different ages say
 * nothing of each other.
 */
export const EditSecrets = z
  .strictObject({
    add: counted(EDIT_BOUNDS.add, z.array(z.strictObject({ id: LiveId, anchor: Anchor, state: YBytes }))).optional(),
    delete: counted(EDIT_BOUNDS.delete, z.array(LiveId)).optional(),
    move: counted(EDIT_BOUNDS.move, z.array(z.strictObject({ id: LiveId, anchor: Anchor }))).optional(),
    order: SecretOrder.optional(),
  })
  .refine((s) => s.order !== undefined || ((s.add ?? []).length === 0 && (s.move ?? []).length === 0), "an order with an add or a move");

/**
 * An edit (sections 5.5 and 5.6, Appendix A): the tab's number for it, the
 * subscription's mode number, each document's update and the row changes
 * made with them. A live edit names `seen`, the lowest stamp of its
 * changes, and a copy's edit, made under a subscription that is gone,
 * names in its place the `rev` its oldest waiting change was made under,
 * `base`, each document's state vector and delete set just before its
 * oldest change the room does not hold, and `own`, the delete set of every
 * ID its changes since then deleted, the children of a deleted block among
 * them (EDIT-OPUS-50), each an encoded Yjs snapshot, the
 * second's state vector naming each client those changes wrote, the only
 * clients whose structs the guard counts as the copy's own (EDIT-OPUS-32).
 * Each part of a copy's edit has its `base` and its `own`, and a copy's
 * `delete` of a secret the page holds comes with that secret's part, or
 * the edit door answers it `invalid`. A copy's edit names in `streams` the streams
 * its steps came from, each once, at most 8. Its parts hold only what the room lacks. `typed`, on either, says no change in it
 * came from a paste, a drop, undo, redo, **Keep my version** or device
 * text without the flag, and each put at most one word into Yjs, a run
 * with no white space of at most 40 letters, or 10 in a script written
 * without spaces, whatever it deleted, formatted or added empty
 * (D-261225-37). Such an edit leaves the guard's mark where it is. It is
 * never `false`: an edit without it counts as one that may bring words
 * back, and a device copy keeps the flag of each change beside `base` and
 * `own`. A live edit carries `own` too when its delete set holds more
 * than the person deleted (D-261225-49).
 */
export const EditMessage = z
  .strictObject({
    t: z.literal("edit"),
    page: LiveId,
    n: Count,
    m: Count,
    seen: Count.optional(),
    rev: Count.optional(),
    base: counted(DOCS_A_PAGE, z.record(LiveDoc, YBytes)).optional(),
    own: counted(DOCS_A_PAGE, z.record(LiveDoc, YBytes)).optional(),
    streams: counted(STREAMS_MAX, z.array(LiveId)).optional(),
    typed: z.literal(true).optional(),
    parts: counted(DOCS_A_PAGE, z.array(EditPart)),
    links: counted(EDIT_BOUNDS.links, z.record(LiveId, LiveId)).optional(),
    secrets: EditSecrets.optional(),
  })
  .refine((e) => (e.seen === undefined ? e.rev !== undefined && e.base !== undefined && e.own !== undefined : e.rev === undefined && e.base === undefined && e.streams === undefined), "seen, or rev with base and own")
  .refine((e) => e.streams === undefined || new Set(e.streams).size === e.streams.length, "each stream once")
  .refine((e) => new Set(e.parts.map((p) => p.doc)).size === e.parts.length, "one part a document");

export type EditMessage = z.infer<typeof EditMessage>;

/**
 * A piece of an edit past one frame (section 5.6): its index and count, the
 * histories of the documents it touches on the first piece alone, so the
 * subscription meets step 1 before anything is kept, and a slice of the
 * whole edit's JSON, which the server joins and parses as one `edit`.
 */
export const EditPieceMessage = z
  .strictObject({
    t: z.literal("edit"),
    page: LiveId,
    n: Count,
    m: Count,
    piece: z.strictObject({ i: z.number().int().min(0), of: z.number().int().min(2).max(Math.ceil(EDIT_JOINED_MAX / EDIT_SLICE_MAX)) }),
    histories: counted(DOCS_A_PAGE, z.record(LiveDoc, LiveId)).optional(),
    slice: z.string().max(EDIT_SLICE_MAX),
  })
  .refine((e) => e.piece.i < e.piece.of, "a piece within its count")
  .refine((e) => (e.piece.i === 0) === (e.histories !== undefined), "histories on the first piece alone");

export type EditPieceMessage = z.infer<typeof EditPieceMessage>;

/** What a client sends: an edit whole or in pieces, whose `t` is the same, beside the socket's and the pages' own. */
export const ClientMessage = z.union([z.discriminatedUnion("t", [HelloMessage, PingMessage, OpenMessage, CloseMessage]), EditPieceMessage, EditMessage]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** The socket's answer to `hello`: the version, the member's account ID, display name and color, one of 8 by account ID. */
export type WelcomeMessage = { t: "welcome"; v: number; member: string; name: string; color: number };
export type PongMessage = { t: "pong" };

/** Read, or edit: W, no preview and the page outside the trash (D-261222-150). */
export type LiveMode = "read" | "edit";

/** A secret the subscription's viewer reads, in the viewer's order: its ID and its anchor into the body's state, base64. */
export type LiveSecret = { id: string; anchor: string };

/**
 * A document as a subscription takes it (Appendix A): its history, the
 * state vector of what the server holds, for a writer the state vector of
 * what is stored, which a device copy takes as its first base and no
 * reader receives (D-261222-24), and the state, base64, or with `diff`
 * only what the tab's `have` lacked. A document with no usable state has
 * its state null, and its reader keeps the JSON it read until a writer's
 * open loads it and sends `reset`. Its history, null for one no write has
 * changed since its history last went, names the JSON a write last gave
 * it, so a recheck that reads another closes the subscription `busy`
 * (ROOMS-ASTRA-01).
 */
export type LiveDocState = { history: string | null; sv: string; storedSv?: string; state: string | null; diff?: true };

/**
 * A secret on the socket: its ID, its anchor and its document. The anchor
 * comes only where the subscription holds the body's state, since it says
 * nothing without the state it points into (STORED-DOCS-OPUS-11).
 */
export type LiveSecretDoc = Omit<LiveSecret, "anchor"> & { anchor?: string } & LiveDocState;

/** What a viewer reads of a page's links and images, as `projectLinks()` and `projectImages()` answer it, and for a writer the stored labels. */
export type LiveFacts = { links: LinkMap; images: PageImage[]; labels?: Record<string, string> };

/**
 * A page opened: the open's number, its mode and the mode's number, which
 * each `mode` raises, the page's revision for a writer, the body's
 * document, the secrets the viewer reads with theirs, and the page's facts.
 */
export type OpenedMessage = { t: "opened"; page: string; o: number; mode: LiveMode; m: number; rev?: number; actionRev?: number; body: LiveDocState; secrets: LiveSecretDoc[]; facts: LiveFacts };

/** A document's change in an `update`: `body` or a secret's ID, and the room's emitted update, base64. */
export type UpdatePart = { doc: string; update: string };

/**
 * One of two kinds, never both in one message.
 *
 * A relay: what an accepted edit, a secret action or the room's own
 * correction changed in the documents this subscription holds (`parts`),
 * with a secret action's change to its list (`secrets`), the page's
 * revision for a writer after a secret action (`rev`), and for its sender
 * alone the handles and images a correction removed (`removed`). Every
 * relay carries `no`, its number on this subscription, the first after
 * `opened` 1 and each next one more, and the guard keeps its record under
 * that number (D-261225-36). The tab stamps each change with the last `no`
 * it applied, so the two sides never count for themselves.
 *
 * An access change: the secrets a subscription gained or lost, each gained
 * with its document, its new list in the viewer's order, the new anchors
 * of those it reads that a build of the body or a save moved, sent only
 * while it holds the body's state, and the page's whole facts as the
 * viewer now reads them (D-261223-138), which an update that only moves
 * anchors leaves out, since no access changed. One that follows a `reset`
 * carries them where the document's change moved them (ROOMS-ASTRA-02).
 * It has no `no` and no record.
 *
 * A relay of an edit also names, in `unseen`, per document, what the
 * edit's apply deleted of words the room held beyond its sender's own
 * deletions, an encoded snapshot of a delete set, only the documents with
 * a range that this subscription reads (D-261225-49). To its sender alone
 * it names, in `edits`, the numbers of the edits it came from, and nobody
 * else's relay names any.
 */
export type UpdateMessage = {
  t: "update";
  page: string;
  no?: number;
  parts?: UpdatePart[];
  unseen?: Record<string, string>;
  edits?: number[];
  secrets?: { add?: LiveSecretDoc[]; remove?: string[]; order: string[]; anchors?: Record<string, string> };
  facts?: LiveFacts;
  rev?: number;
  removed?: { handles?: string[]; images?: string[] };
};

/**
 * The page's links, images or labels changed for this viewer, projected
 * for it, as a store that added handles or images, or a rename, changes
 * them. Each field present comes whole, as in `opened`, and an absent
 * field did not change.
 */
export type FactsMessage = { t: "facts"; page: string; links?: LinkMap; images?: PageImage[]; labels?: Record<string, string> };

/**
 * A document's history changed, as a build from JSON changes it, and the
 * subscription takes its new state whole. `rebase` is true only for a
 * compaction's, and only where the subscription was sent every change the
 * old document held (Appendix J, Appendix K).
 */
export type ResetMessage = { t: "reset"; page: string; doc: string; history: string; state: string; rebase: boolean };

/**
 * Why a viewer reads a page rather than writes it: the page went to the
 * trash, the campaign was archived, or the viewer's role writes no such
 * page, as for a Player, a Viewer or a preview. The subscription keeps it
 * for every reader, and a `mode` carries it when it changes.
 */
export type ModeWhy = "trashed" | "archived" | "role";

/**
 * A subscription's mode or its reason changed: the new mode, its number
 * and its reason, with the page's revision for a writer and its whole
 * facts as the viewer now reads them, since a mode follows a change of
 * who reads what (D-261223-138).
 */
export type ModeMessage = { t: "mode"; page: string; mode: LiveMode; m: number; why?: ModeWhy; rev?: number; facts: LiveFacts };

/**
 * A page's subscription ended, or an open refused: `gone` for any page its
 * viewer may not read, for whatever reason, `busy` with the seconds to
 * wait, and `too_many_pages` (Appendix B).
 */
export type ClosedWhy = "gone" | "busy" | "too_many_pages";

/** Carries the number of the open it refuses, or of the open whose subscription it ends. */
export type ClosedMessage = { t: "closed"; page: string; o: number; why: ClosedWhy; retry?: number };

/**
 * An edit applied, by its number, and for a secret action once its store
 * committed, which stores it. `stored` comes when no document the edit
 * names held changes no store took as it was applied, as for an edit that
 * changed nothing the room did not hold already, a copy sent again after
 * a reconnect: no `stored` would name its number, so the tab takes it as
 * stored at once. It goes after the sender's own relay of the edit, and
 * any `stored` of it after both. For a copy's edit, `blocks` gives, per
 * document its sender reads, the lines the words `unseen` names stood
 * in, as the editor's JSON from the room's document before the apply
 * (D-261225-49).
 */
export type AcceptedMessage = { t: "accepted"; page: string; n: number; stored?: true; blocks?: Record<string, unknown[]> };

/** The bound a `too_big` refusal names (Appendix B). */
export type RefusedPart = "body" | "secret" | "document" | "history";

/**
 * Why an edit was refused (Appendix B): the edit's own refusals, and for a
 * secret action the store's. Every one but `busy` drops the subscription's
 * later edits until the tab opens the page again.
 */
export type EditRefusal = "invalid" | "too_big" | "too_many_secrets" | "stale" | "gone" | "read_only" | "busy" | "page_space" | "storage_full" | "secret_limit" | "campaign_archived" | "page_in_trash";

/**
 * An edit refused, by its number, each field coming with one reason alone.
 * `part` comes with `too_big`. `doc` comes with `gone`: the document's ID
 * as the edit named it, `body` or a secret's, which the tab takes out of
 * its copy before it sends the rest (D-261222-155), and which tells the
 * sender nothing it did not send. From commit 4 it also names a deleted
 * secret an edit's `add` names, nothing of that edit applied, which the
 * tab reads as the secret's removal (D-261222-15). `max` comes with
 * `secret_limit`, the campaign's cap on secrets, as a save's `409` has it.
 * `retry` comes with `busy`, in seconds, and `m`, the subscription's mode
 * number from then on: every later edit under an older one answers `busy`
 * too, so none overtakes an edit told to wait, and the tab sends again
 * what waits, oldest first, under `m`. `waiting` comes only with a
 * `stale` of the waiting kind, a structure or deletion waiting on another
 * or a relay above `seen` whose record is gone, after which the tab keeps
 * its documents and stamps, opens the page again and sends its changes
 * once more as a copy's edit. Any other `stale` drops the change.
 */
export type RefusedMessage = { t: "refused"; page: string; n: number } & (
  | { why: "too_big"; part: RefusedPart }
  | { why: "gone"; doc: string }
  | { why: "busy"; retry: number; m: number }
  | { why: "secret_limit"; max: number }
  | { why: "stale"; waiting?: true }
  | { why: Exclude<EditRefusal, "too_big" | "gone" | "busy" | "secret_limit" | "stale"> }
);

/**
 * A store committed: the page's revision and, for each document it wrote,
 * its state vector and the tab's watermark, its highest edit number such
 * that the store holds that document's changes from every edit of the tab
 * up to it. It goes to each edit-mode subscription holding a document the
 * store wrote, with only those documents.
 */
export type StoredMessage = { t: "stored"; page: string; rev: number; docs: Record<string, { sv: string; n?: number }> };

/**
 * Why a document's store is refused while its writer may still write it
 * (section 5.8): the budget or the disk. A part's bound never refuses a
 * room's store, which takes what the room accepted (LIVE-ASTRA-09).
 */
export type UnstoredWhy = "page_space" | "storage_full";

/** A document's store refused, sent to each edit-mode subscription holding it until its `stored`. */
export type UnstoredMessage = { t: "unstored"; page: string; doc: string; why: UnstoredWhy };

/** What the server sends. `facts` joins with the stores that change a page's links and images for its readers. */
export type ServerMessage = WelcomeMessage | PongMessage | OpenedMessage | UpdateMessage | ModeMessage | ResetMessage | ClosedMessage | StoredMessage | UnstoredMessage | AcceptedMessage | RefusedMessage;

/**
 * How the client reads a server message: the types it knows, loosely,
 * since a newer server's extra field is no reason to drop the socket.
 * Only the socket's own messages: the client hands each message about a
 * page to that page as it comes, and drops a type it knows nowhere.
 */
export const ServerMessageIn = z.discriminatedUnion("t", [
  z.object({ t: z.literal("welcome"), v: z.number().int(), member: z.string(), name: z.string(), color: z.number().int() }),
  z.object({ t: z.literal("pong") }),
]);
