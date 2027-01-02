import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { RefusedMessage } from "#shared/live/messages.ts";
import { secretAction, type DeleteSet, type SecretAction } from "#shared/live/secretAction.ts";
import { bodyImages } from "../pages/images.ts";
import { BODY_FRAGMENT, indexIn } from "../pages/secrets.ts";
import { checkPart, checkWhole, convertPart, editCount, measureWhole, weighPart, type BoundsRefusal, type PartFacts } from "./bounds.ts";
import type { HistoryCount } from "./compact.ts";
import { ApplyClock, APPLY_CPU_MS, ApplyPastClock, clocked, lookAtClock } from "./conflicts.ts";
import { correctJson, handleKinds, ScratchMismatch, writeCorrected, type ChangedPart, type CorrectionPlan, type HandleKinds } from "./corrections.ts";
import { actionDocs, checkCopy, GuardRecords, markAfter, readersKept, readMark, tookDocs, type DocMark, type MarkReading } from "./guard.ts";
import { BASE_RANGES_MAX, countSnapshot, countUpdate, deleteSetOf, SCRATCH_RANGES_MAX, SCRATCH_STRUCTS_MAX, type Counted } from "./preflight.ts";
import { countFor, docOf, type Room, type RoomDoc, type Rooms } from "./rooms.ts";
import { cleanedUp, linesOf, wordsGone } from "./gone.ts";
import { collect, deletedSince, heldStructs, makeScratch, sameAsRoom, type Scratch } from "./scratch.ts";
import { placeAsSent, sentOrder } from "./secretOrder.ts";
import { takeEdit } from "./take.ts";
import { checkAnchor, walkPasses, type CheckedAnchor } from "./walk.ts";

/*
 * The edit door (docs/design/m5-coediting.md, Appendix L): the one way the edit's wiring reaches a room's documents.
 * The wiring names a page and its documents, never holds one, and every value that passes the door is bytes, a string,
 * a number or plain JSON, so no Yjs document or type leaks into the code that reads sockets and subscriptions. Each
 * call is awaited, and each may answer that the room went, so the door's work can move out of the thread without a
 * change to its callers.
 *
 * One edit's calls, from `check()` to `take()`, are one task of the campaign's executor, the wiring's reads of the
 * database between them included, so nothing else changes the room meanwhile. `finish()` and `take()` throw where a
 * document of the room is no longer as `check()` saw it, which shows a caller that broke that rule. It is a diagnosis
 * and no lock: a moved anchor or a relay's record in between passes it.
 *
 * `check()` runs the edit check's steps on the documents up to the corrections: step 1's part that reads the page's
 * documents, once the wiring has checked the subscription's mode, the preflight of step 2, the scratches of step 3, the
 * walk, the anchors and the secrets' order of step 4, and step 5's conversion and count. It keeps what it made under a
 * ticket, which the later calls take, and answers the JSON of each part the edit changes, which the wiring's
 * corrections read under the editor's scope between `check()` and the next call. `drop()` throws a ticket away.
 *
 * `finish()` runs the rest of the check (Appendix L steps 5 to 7): D-261225-49's read of the words the edit's apply
 * deleted that its sender never saw, the corrections the wiring planned written into the scratches, the merge-loss
 * guard with the room's records and marks, and the bounds. It answers whether the edit is stored before the room takes
 * it, what each reader is told of the words gone, and what a correction removed.
 *
 * One clock covers everything one edit causes, its updates, its new secrets' first states and the conversion among
 * them. A room's state applies on a clock of its own, answering `rebuild`, as the scratch does, and a state built from
 * JSON that has taken no edit since applies on none.
 */

/** A document's part of an edit, as the wire gives it: the history it was made under and its update. */
export type PartIn = { doc: string; history: string; update: Uint8Array };

/** A secret an edit moves: its ID and its new anchor into the body. */
export type MoveIn = { id: string; anchor: Uint8Array };

/** A secret an edit adds: placed as a moved one is, with its first state. */
export type AddIn = MoveIn & { state: Uint8Array };

/**
 * A live edit's `seen` and the last relay number its subscription was sent, with its `own` by document where its delete
 * set holds more than the person deleted (D-261225-49), and its tab's stream, the one its subscription's open named.
 */
export type LiveBy = { seen: number; last: number; own: ReadonlyMap<string, Uint8Array>; stream?: string };

/** A copy's edit's `rev`, and its `base` and `own`, each an encoded snapshot by document, and the streams its steps came from. */
export type CopyBy = { rev: number; base: ReadonlyMap<string, Uint8Array>; own: ReadonlyMap<string, Uint8Array>; streams?: readonly string[] };

/** An edit as the door reads it: the message's fields decoded, and who sent it. */
export type EditIn = {
  /** The sending subscription's key and its tab's room number, which the guard reads. */
  sub: number;
  from: number;
  /** Whether it is a live edit or a copy's, with what the guard reads of each. */
  by: { live: LiveBy } | { copy: CopyBy };
  typed: boolean;
  parts: readonly PartIn[];
  add: readonly AddIn[];
  delete: readonly string[];
  move: readonly MoveIn[];
  /**
   * The sender's order of the secrets it holds, as the edit leaves them, which places the secrets it moves and adds among
   * those at their gaps and no other (STORE-FABLE-9, server/live/secretOrder.ts). Empty for an edit that does neither.
   */
  order: readonly string[];
  /**
   * The secrets the sender's subscription reads, a deleted one among them until its tab heard the removal: every answer
   * naming a secret it does not read is the answer for one the page never held.
   */
  reads: ReadonlySet<string>;
};

/**
 * A refusal the door answers, as `refused` carries it without its page and number. Never `busy`, whose `m` is the
 * subscription's and whose answer the wiring gives.
 */
export type Refusal = Exclude<RefusedMessage extends infer M ? (M extends { t: "refused"; page: string; n: number } ? Omit<M, "t" | "page" | "n"> : never) : never, { why: "busy" }>;

/** What `check()` answers: a ticket with the parts' JSON for the corrections, or a refusal, or the room gone. */
export type Checked =
  | {
      ok: true;
      ticket: number;
      /** Each part the edit changes with its JSON, a secret it adds among them, in the page's order. */
      changed: ChangedPart[];
      /** The body and every secret the page holds after the edit, in page order. */
      order: string[];
      /** The handle kinds of each document the edit leaves unchanged. */
      unchanged: Map<string, HandleKinds>;
      /** Each secret a `delete` or `move` names that is deleted already, whose removal the wiring sends. */
      removed: string[];
    }
  | { ok: false; refused: Refusal }
  /** A room's state past its conflict bound or its clock, which the room builds again from its JSON (D-261225-34). */
  | { ok: false; rebuild: string }
  | { ok: false; gone: true };

/** What the wiring gives `finish()`: the corrections it planned, and each secret's readers as the policies read them. */
export type FinishIn = {
  plans: ReadonlyMap<string, CorrectionPlan>;
  /** A key alike for secrets with equal sets of effective readers, for a whole-block move between secrets (D-261222-37). */
  readers: ReadonlyMap<string, string>;
};

/** What `finish()` answers for an edit the guard and the bounds passed, the ticket now ready to take. */
export type Finished =
  | {
      ok: true;
      /** Whether the room stores the edit before it takes it: a secret action, an `add`, or a change of the body's top-level blocks (D-261222-17, D-261222-24). */
      first: boolean;
      /** A secret action's documents it takes blocks from and the secrets it deletes, null for any other edit. */
      action: { takes: string[]; deletes: string[] } | null;
      /** By document, the words the apply deleted that the room held beyond the sender's own deletions, an encoded snapshot of a delete set. */
      unseen: Map<string, Uint8Array>;
      /** For a copy's edit, by document, the lines those words stood in, as the editor's JSON from the room's document before the apply. */
      blocks: Map<string, unknown[]>;
      /** What the corrections removed from the edit's own parts and the secrets it adds, for the sender. */
      removed: { handles: string[]; images: string[] };
      /** Each document the edit puts an image into that the room's document did not hold, which stores at once (section 5.8). */
      imaged: string[];
      /** Whether the room wrote into a scratch, a correction or the conversion's own write, so the relay is news to its sender too. */
      roomWrote: boolean;
      /**
       * Whether the edit changes nothing of the room's documents and secrets (Appendix L step 3). The door never sees
       * the edit's `links`, so the wiring reads them beside this: one that gives a handle a target the room does not
       * hold is news all the same.
       */
      nothing: boolean;
      /**
       * The documents the corrected edit really changes, those a renewal lands in among them, which alone are relayed,
       * numbered, recorded and stored: a part that changes nothing names no document of the room.
       */
      changed: string[];
    }
  /**
   * A refusal. `rebuild` names a room's document past its conflict bound or its clock, which only a renewal's scratch
   * meets here, for the room to build again from its JSON (D-261225-34). It is the wiring's alone and never goes out on
   * the socket: the sender may not read that secret, and hears the waiting `stale` beside it.
   */
  | { ok: false; refused: Refusal; rebuild?: string }
  | { ok: false; gone: true };

/** What `take()` answers: what each document emitted, in order, for the relay, and each secret moved, or a refusal, or the room gone, dropped where its own apply threw part way. */
export type Taken =
  | { ok: true; emitted: Array<{ doc: string; updates: Uint8Array[] }>; moved: Array<{ id: string; anchor: Uint8Array }> }
  | { ok: false; refused: Refusal }
  | { ok: false; gone: true };

/** A document of the edit as the door reads it, each thing read once: a part's, a secret the edit adds, or a renewal's. */
type EditDoc = {
  doc: string;
  /** The room's document, null for a secret the edit adds. */
  held: RoomDoc | null;
  /** What the scratch took after the room's state: the part's update, a new secret's first state, or nothing for a renewal's. */
  update: Uint8Array;
  scratch: Scratch;
  /** Its JSON, once converted and then corrected, null before the conversion. */
  json: BodyJson | null;
  /** The update's own delete set. */
  deletes: DeleteSet;
  /** What its person deleted: a live edit's `own` for the document where it names one and its delete set otherwise, or a copy's `own`. */
  own: DeleteSet;
  /** For a part of a copy's edit, its `base` and the clients its `own` names, else null. */
  copy: { base: Y.Snapshot; mine: ReadonlySet<number> } | null;
  /** Whether it is a part of the edit, not a secret the edit adds or a renewal's. */
  part: boolean;
  /** Whether the scratch holds a struct the room's document did not, read before any correction writes one. */
  gains: boolean;
};

/** What a ticket holds between the door's calls: what `check()` leaves, and what `finish()` adds to an edit it passed. */
type Ticket = {
  room: Room;
  edit: EditIn;
  clock: ApplyClock;
  /** Each document of the edit, its parts in the edit's order, then the secrets it adds, then any renewal's. */
  docs: Map<string, EditDoc>;
  /** Where the page's secrets stand after the edit, null before `check()` read the anchors. */
  placement: Placement | null;
  /** Whether the conversion wrote into a scratch. */
  converted: boolean;
  /** The room's documents as `check()` left them, null before it ended. */
  saw: ReadonlyMap<string, Saw> | null;
  /** What `finish()` read of an edit it passed, which `take()` acts on, null before. */
  passed: Passed | null;
};

/**
 * Where the page's secrets stand after an edit, read once: every one the page then holds, in page order, with its
 * anchor, and each the edit moved to another gap or to another order at its own. An added secret's anchor and a moved
 * one's are the server's own encoding of what the edit named, never the client's bytes, which can carry anything after
 * the position and would reach the store and every reader of the secret (D-261222-135).
 */
type Placement = { order: Array<{ id: string; anchor: Uint8Array }>; moved: string[] };

/** One state of a room's document: its Yjs document, its count, which names one history in one load of the room, and that count's changes. */
type Saw = { ydoc: Y.Doc; count: HistoryCount | null; changes: number };

/** What `finish()` read of an edit it passed. */
type Passed = {
  first: boolean;
  nothing: boolean;
  /** The documents the corrected edit really changes (`Finished.changed`). */
  changed: string[];
  roomWrote: boolean;
  action: SecretAction | null;
  /** The guard's reading of each part's mark, made before the apply (Appendix L step 6). */
  marks: Map<string, MarkReading>;
  /** Each document's canonical JSON and facts as the bounds read them, which its room document holds once taken. */
  read: Map<string, { json: BodyJson; facts: PartFacts }>;
};

/** A document's mark with the history its state vector names, which a compaction or a document built again replaces. */
type HeldMark = DocMark & { history: string };

/** A room's guard, on the door's side with its documents, since `finish()` reads it: the relays' records and each document's mark. */
type Guard = { records: GuardRecords; marks: Map<string, HeldMark> };

/**
 * A room document as the door reads it, its canonical JSON, facts and handle kinds, the kinds read from the JSON once
 * asked, kept for one state of it: named by its count and that count's changes, since a compaction gives the document
 * a count of its own that starts again at 0.
 */
type Read = { of: HistoryCount | null; changes: number; json: BodyJson; facts: PartFacts; kinds: HandleKinds | null };
const READS = new WeakMap<RoomDoc, Read>();

export type DoorDeps = {
  rooms: Rooms;
  /** The edit's clock, in milliseconds of the thread's CPU time. */
  clockMs?: number;
  log: { error(fields: Record<string, unknown>, msg: string): void };
};

export class EditDoor {
  readonly #d: DoorDeps;
  readonly #tickets = new Map<number, Ticket>();
  readonly #guards = new WeakMap<Room, Guard>();
  #next = 0;

  constructor(deps: DoorDeps) {
    this.#d = deps;
  }

  /** The tickets held, for the tests: each is taken or dropped, never left. */
  get held(): number {
    return this.#tickets.size;
  }

  /**
   * The edit check up to the corrections (Appendix L steps 1 and 3 to 5, and step 2's preflight), in this order:
   *
   * - The lists: two parts of one document, two adds or two moves of one secret, one secret in two of `add`, `delete`
   *   and `move`, or a copy's edit without `base` and `own` for each of its parts answer `invalid`. A secret `delete`
   *   names twice is deleted once. A copy's `delete` of a secret the page holds with no part of it is `invalid` too,
   *   after every `gone`. An `add` on a page with an owner is `invalid`: such a page holds no secret (section 2).
   * - Each `add`, right after the mode check and the lists, before anything else: one naming a deleted secret answers
   *   `gone` with its ID, and one naming a secret the page holds answers `stale` of the waiting kind, or `gone` where
   *   the sender does not read that secret (EDIT-OPUS-56, EDIT-FABLE-79, EDIT-FABLE-81). Nothing of such an edit
   *   applies.
   * - Each part: one of a secret the edit adds answers `invalid`, since that secret comes with its first state alone,
   *   one of a document never on the page or of a secret the sender does not read `gone` with its ID, and one of a
   *   deleted secret or under another history `stale`. A `delete` or `move` of a secret the sender does not read or
   *   the page never held answers `gone` with its ID, and one of a deleted secret is left out and its removal sent.
   * - A `delete` of a secret deleted already, as two people who delete one at once send it, or a copy sent again: its
   *   part is left out with it. Where the edit adds a secret or another part gains, it answers `stale` instead, the
   *   secret's part with it or not, since the words it moved out of that secret would come back.
   * - The preflight of each update, each added secret's state and each snapshot, `invalid` for bytes no honest tab
   *   sends, and `too_big` with `history` past the most structs or ranges one document takes.
   * - Each scratch, the room's state and then the update, or a new secret's first state alone: an update that does not
   *   apply is `invalid`, a room's state past its bound or clock `rebuild`, read as `stale` of the waiting kind, and
   *   structs or deletions left waiting `stale` of the waiting kind. A scratch holding more structs than the
   *   preflight's bound is `invalid`, logged, since it means the preflight is wrong.
   * - The walk of each scratch, then each anchor of an `add` and of a `move` of a secret the page holds into the
   *   scratch's body: `invalid` for one that resolves nowhere, `stale` of the waiting kind for one beside an item the
   *   body does not hold yet, and for an `add` beside a block the body's stored state lacks while the body's store is
   *   refused, that refusal (M5-ANCHOR-UNSTORED).
   * - The conversion and count of each part (`weighPart()`).
   */
  async check(campaign: string, page: string, sent: EditIn): Promise<Checked> {
    const room = this.#d.rooms.get(campaign, page);
    if (room === null) return { ok: false, gone: true };
    // A secret deleted twice in one edit is deleted once, as a tab that recorded its deletion twice sends it.
    const once: EditIn = { ...sent, delete: [...new Set(sent.delete)] };
    // `#documents()` reads the edit with the parts left out here, so a secret its sender does not read answers as ever.
    const edit: EditIn = { ...once, parts: once.parts.filter((p) => !deletedAlready(room, once, p.doc)) };
    const removed = [...edit.delete, ...edit.move.map((m) => m.id)].filter((id) => room.deleted.has(id));
    const ticket: Ticket = { room, edit, clock: new ApplyClock(this.#d.clockMs ?? APPLY_CPU_MS), docs: new Map(), placement: null, converted: false, saw: null, passed: null };
    const made = stepped(ticket, () => {
      this.#documents(room, once);
      this.#made(ticket);
      return this.#checked(ticket);
    });
    if ("ending" in made) {
      destroy(ticket);
      return { ok: false, ...made.ending };
    }
    return { ok: true, ticket: this.#hold(ticket), ...made.value, removed };
  }

  /** Keeps a ticket whose check ended with nothing left that can throw, so none stays held that its caller never heard of. */
  #hold(ticket: Ticket): number {
    const id = ++this.#next;
    this.#tickets.set(id, ticket);
    return id;
  }

  /** What `check()` answers of an edit whose documents it made, and the room as it saw it. */
  #checked(ticket: Ticket): Pick<Extract<Checked, { ok: true }>, "changed" | "order" | "unchanged"> {
    const { room } = ticket;
    const order = ["body", ...ticket.placement!.order.map((s) => s.id)];
    const changed = order.flatMap((doc) => {
      const d = ticket.docs.get(doc);
      return d === undefined ? [] : [{ doc, json: d.json! }];
    });
    const unchanged = new Map<string, HandleKinds>();
    for (const doc of order) {
      const held = ticket.docs.has(doc) ? undefined : docOf(room, doc);
      if (held !== undefined) unchanged.set(doc, kindsOf(held, doc === "body"));
    }
    ticket.saw = sawOf(room);
    return { changed, order, unchanged };
  }

  /**
   * The rest of the check (Appendix L steps 5 to 7), on the ticket `check()` gave, in this order:
   *
   * - D-261225-49's read, before the corrections' writer, whose joins delete and write words anew: each word, a text's
   *   letter or a mention, the room held alive that the scratch holds deleted beyond the edit's own deletions, a live
   *   edit's `own` for its document where it names one and its delete set otherwise, or a copy's `own`, by ID alone.
   *   A copy's sender also gets the lines they stood in, the innermost line around each and never the list, quote or
   *   table around it (BROWSER-FABLE-4).
   * - The room's own writes so far: the conversion's, and a cleanup's of a text's marks that deleted items the edit
   *   did not (EDIT-FABLE-28).
   * - The corrections the wiring planned, written into each scratch, a part the edit leaves that a renewal lands in
   *   through a scratch of its own.
   * - The secret action, from what each part deleted and whether it gained before any correction wrote into it.
   * - Each part's mark, read before the apply.
   * - The guard: a whole-block move between secrets whose readers differ answers `stale`, a live edit meets the relays'
   *   records and a copy's edit `checkCopy()`. A copy's edit that changes nothing skips it, and a live one still asks
   *   its question, since a cut of words an unseen action took changes nothing.
   * - The bounds: each corrected part, then the whole page, against what the room's documents measured before.
   * - A document the edit changes whose store was refused for room and that is past twice its bound answers that
   *   refusal (D-261225-53).
   * - Whether the room stores it first.
   *
   * A refusal here drops the ticket. A ticket that passed waits for `take()`.
   */
  async finish(ticket: number, input: FinishIn): Promise<Finished> {
    const t = this.#tickets.get(ticket);
    if (t === undefined || t.passed !== null) throw new Error("an edit finished twice or never checked");
    if (this.#d.rooms.get(t.room.campaign, t.room.page) !== t.room) {
      this.drop(ticket);
      return { ok: false, gone: true };
    }
    let answer: Finished;
    try {
      asSeen(t);
      const made = stepped(t, () => this.#finished(t, input));
      answer = "ending" in made ? { ok: false, refused: refusalIn(made.ending), ...("rebuild" in made.ending ? { rebuild: made.ending.rebuild } : {}) } : made.value;
    } catch (err) {
      this.drop(ticket);
      throw err;
    }
    if ("refused" in answer) this.drop(ticket);
    return answer;
  }

  #finished(t: Ticket, input: FinishIn): Finished {
    const { room, edit, clock } = t;
    const parts = partsOf(t);
    // What each part's scratch deleted after the room's state, read before the corrections write into it.
    const since = new Map(parts.map((d) => [d.doc, deletedSince(d.scratch)] as const));
    const { unseen, blocks } = wordsUnseen(t, parts, since);
    let roomWrote = t.converted || clocked(clock, () => parts.some((d) => cleanedUp(d.held!.ydoc, d.scratch.ydoc, since.get(d.doc)!, d.deletes)));
    const corrected = corrections(t, input);
    roomWrote ||= corrected.wrote;
    const added = edit.add.map((a) => a.id);
    const deleted = edit.delete.filter((id) => room.secrets.has(id));
    const action = actionOf(t, parts, added, deleted);
    const changed = changedDocs(t);
    const nothing = changesNothing(t, changed);
    const guard = this.#guardOf(room);
    const marks = marksOf(t, parts, guard);
    if (!nothing || copyOf(edit) === null) guarded(t, parts, guard, action, added, input);
    const read = this.#bounds(t);
    this.#grown(t, read, changed);
    const first = action !== null || added.length > 0 || clocked(clock, () => blocksChange(room.body.ydoc, t.docs.get("body")?.scratch.ydoc));
    const imaged = [...read].filter(([doc, part]) => {
      const held = t.docs.get(doc)?.held ?? null;
      return clocked(clock, () => gainsImage(part, held === null ? null : readOf(held, doc === "body")));
    });
    t.passed = { first, nothing, changed: changed.map((d) => d.doc), roomWrote, action, marks, read };
    return {
      ok: true,
      first,
      action: action === null ? null : { takes: [...action.takes.keys()], deletes: [...action.deletes] },
      unseen,
      blocks,
      removed: corrected.removed,
      imaged: imaged.map(([doc]) => doc),
      roomWrote,
      nothing,
      changed: t.passed.changed,
    };
  }

  /**
   * Each document the edit changes, a secret it adds or deletes left out, whose store was refused for room and that is
   * past twice its bound, answers that refusal: the room's reach, read once for each change of its document, and the
   * edit's result weighed after the corrections and before `collect()` (D-261225-58). A part that leaves its document
   * as it was, as one sent again or a body's beside a moved secret, makes no history longer.
   */
  #grown(t: Ticket, read: ReadonlyMap<string, { facts: PartFacts }>, changed: readonly EditDoc[]): void {
    const written = changed.filter((d) => d.held !== null && !t.edit.delete.includes(d.doc));
    const grown = this.#d.rooms.grownRefused(
      t.room,
      written.map((d) => ({ doc: d.doc, reach: readOf(d.held!, d.doc === "body").facts.reach, edit: { reach: read.get(d.doc)!.facts.reach, structs: heldStructs(d.scratch.ydoc) } })),
    );
    if (grown !== null) refuse({ why: grown });
  }

  /**
   * The bounds (Appendix L step 7): each document of the edit, then the whole page, against what the room measured before.
   * Answers each one's canonical JSON and facts. A secret the edit deletes goes with its document, so its part, which the
   * guard and the secret action read, is held to none: no correction gives it the empty paragraph an unwrap leaves it
   * without.
   */
  #bounds(t: Ticket): Map<string, { json: BodyJson; facts: PartFacts }> {
    const { room, edit, clock } = t;
    const read = new Map<string, { json: BodyJson; facts: PartFacts }>();
    const facts = new Map<string, PartFacts>();
    for (const { doc, held, json } of t.docs.values()) {
      if (edit.delete.includes(doc)) continue;
      const before = held === null ? null : readOf(held, doc === "body").facts;
      const checked = checkPart(json!, doc === "body", before, clock);
      if (!checked.ok) refuse(refusalOf(checked));
      facts.set(doc, checked.facts);
      read.set(doc, { json: checked.json, facts: checked.facts });
    }
    const kept = [...room.secrets.keys()].filter((id) => !edit.delete.includes(id));
    const secrets = [...kept, ...edit.add.map((a) => a.id)].map((id) => facts.get(id) ?? readOf(room.secrets.get(id)!, false).facts);
    const body = facts.get("body") ?? readOf(room.body, true).facts;
    const before = measureWhole(readOf(room.body, true).facts, [...room.secrets.values()].map((s) => readOf(s, false).facts));
    const whole = checkWhole(body, secrets, before, clock);
    if (!whole.ok) refuse(refusalOf(whole));
    return read;
  }

  /** The room's guard, made with its first edit: a room's load starts with no records and no marks. */
  #guardOf(room: Room): Guard {
    let guard = this.#guards.get(room);
    if (guard === undefined) this.#guards.set(room, (guard = { records: new GuardRecords(), marks: new Map() }));
    return guard;
  }

  /** Throws a ticket away with its scratches, as for an edit refused after `check()`. */
  drop(ticket: number): void {
    const held = this.#tickets.get(ticket);
    if (held === undefined) return;
    this.#tickets.delete(ticket);
    destroy(held);
  }

  /**
   * Takes an edit `finish()` passed into its room (Appendix L step 8), one the room does not store first: each scratch
   * collected on the edit's clock, past which the edit answers `invalid`, each document's difference taken through
   * `takeEdit()`, each move that counted given its anchor and every secret its place in the order `check()` read, the
   * relay's record kept with `numbers`, each subscription's number for it that the relay reaches, of the documents the
   * edit changed alone, and each document's mark set or moved as `markAfter()` read it, with `writers`, every writer
   * subscription's number, the relay's or else its last (D-261225-33). An edit that changes nothing only marks, as of
   * `writers`, each subscription's last number then. Answers what each document emitted, which the relay sends, so nothing is read
   * from a document between the take and the relay. A throw once the room's own apply began leaves the room half
   * taken, so it is logged, the room drops as after a throw of `storeFirst()`'s take, the holders of what the edit
   * changed or moved told the same way, and the edit answers that the room went. The ticket goes whichever way.
   */
  async take(ticket: number, numbers: ReadonlyArray<readonly [sub: number, n: number]>, writers: ReadonlyArray<readonly [sub: number, n: number]>): Promise<Taken> {
    const t = this.#tickets.get(ticket);
    if (t === undefined || t.passed === null) throw new Error("an edit taken before its finish");
    if (t.passed.first) {
      this.drop(ticket);
      throw new Error("an edit the room stores first is taken through its store");
    }
    this.#tickets.delete(ticket);
    try {
      if (this.#d.rooms.get(t.room.campaign, t.room.page) !== t.room) return { ok: false, gone: true };
      asSeen(t);
      const collected = stepped(t, () => {
        if (!t.passed!.nothing) for (const d of t.docs.values()) collect(d.scratch, t.clock);
      });
      if ("ending" in collected) return { ok: false, refused: refusalIn(collected.ending) };
      try {
        return this.#taken(t, numbers, writers);
      } catch (err) {
        // The room's documents may hold part of the edit, which no later edit may build on and no store may write.
        this.#d.log.error({ err, campaignId: t.room.campaign, pageId: t.room.page }, "edit half taken");
        // Only what the edit changed or moved: a part that changed nothing tells its readers nothing (OPUS-18).
        await this.#d.rooms.halfTaken(t.room, [...t.passed!.changed, ...t.placement!.moved]);
        return { ok: false, gone: true };
      }
    } finally {
      destroy(t);
    }
  }

  /** The room meets a subscription in edit mode, whose last relay number is `last`, 0 for a new one (`GuardRecords.meet()`). */
  meet(campaign: string, page: string, sub: number, last: number): void {
    const room = this.#d.rooms.get(campaign, page);
    if (room !== null) this.#guardOf(room).records.meet(sub, last);
  }

  /** A subscription of the page ended. */
  leave(campaign: string, page: string, sub: number): void {
    const room = this.#d.rooms.get(campaign, page);
    if (room !== null) this.#guards.get(room)?.records.leave(sub);
  }

  /**
   * The JSON the door keeps for a room document as it stands, for the tests, or null where it keeps none. It converts
   * nothing itself, so a test reads what the next edit would read.
   */
  measuredOf(campaign: string, page: string, doc: string): BodyJson | null {
    const room = this.#d.rooms.get(campaign, page);
    const held = room === null ? undefined : docOf(room, doc);
    if (held === undefined) return null;
    const kept = READS.get(held);
    const count = countFor(held);
    return kept !== undefined && kept.of === count && kept.changes === (count?.changes ?? -1) ? kept.json : null;
  }

  /** A document's mark as last kept, for the tests. */
  markOf(campaign: string, page: string, doc: string): HeldMark | null {
    const room = this.#d.rooms.get(campaign, page);
    return room === null ? null : (this.#guards.get(room)?.marks.get(doc) ?? null);
  }

  /** The room's own apply of an edit whose scratches are collected, off every clock, with its moves, the relay's record and the marks. */
  #taken(t: Ticket, numbers: ReadonlyArray<readonly [number, number]>, writers: ReadonlyArray<readonly [number, number]>): Taken {
    const { room, edit } = t;
    const guard = this.#guardOf(room);
    const passed = t.passed!;
    const marking = [...passed.marks].filter(([, reading]) => markAfter(reading) !== null).map(([doc]) => doc);
    const mark = () => {
      for (const doc of marking) {
        const held = docOf(room, doc);
        if (held !== undefined) guard.marks.set(doc, { history: held.history, sv: Y.decodeStateVector(Y.encodeStateVector(held.ydoc)), relay: new Map(writers) });
      }
    };
    if (passed.nothing) {
      mark();
      return { ok: true, emitted: [], moved: [] };
    }
    const parts = [...t.docs.values()].map((d) => ({ doc: d.doc, room: d.held!.ydoc, scratch: d.scratch, update: d.update }));
    const emitted = takeEdit(parts);
    // Each document now holds what its scratch held, so the JSON and facts the bounds read are its own, under its
    // count's changes after the take: the next edit converts none of the page again.
    for (const [doc, { json, facts }] of passed.read) {
      const held = docOf(room, doc);
      if (held === undefined) continue;
      const count = countFor(held);
      READS.set(held, { of: count, changes: count?.changes ?? -1, json, facts, kinds: null });
    }
    const { order } = t.placement!;
    const moved = order.filter((s) => t.placement!.moved.includes(s.id));
    for (const { id, anchor } of moved) room.secrets.get(id)!.anchor = anchor;
    if (moved.length > 0) placeInOrder(room, order.map((s) => s.id));
    guard.records.record({ from: passed.roomWrote ? 0 : edit.from, numbers, changed: passed.changed, took: tookDocs(passed.action) });
    mark();
    return { ok: true, emitted, moved };
  }

  /** Step 1's reading of the page's documents, nothing applied. */
  #documents(room: Room, edit: EditIn): void {
    // Two parts of one document, two adds or two moves of one secret, or one secret in two of the lists say two things
    // of one document, which no honest tab sends.
    const named = [...edit.add.map((a) => a.id), ...edit.delete, ...edit.move.map((m) => m.id)];
    if (new Set(named).size !== named.length || new Set(edit.parts.map((p) => p.doc)).size !== edit.parts.length) refuse({ why: "invalid" });
    // The guard reads a copy's edit by what each part's document held before it and what its person deleted since.
    const copy = copyOf(edit);
    if (copy !== null && !edit.parts.every((p) => copy.base.has(p.doc) && copy.own.has(p.doc))) refuse({ why: "invalid" });
    if (edit.add.length > 0 && room.owner !== null) refuse({ why: "invalid" });
    for (const a of edit.add) {
      if (room.deleted.has(a.id)) refuse({ why: "gone", doc: a.id });
      if (room.secrets.has(a.id)) refuse(edit.reads.has(a.id) ? { why: "stale", waiting: true } : { why: "gone", doc: a.id });
    }
    const adding = new Set(edit.add.map((a) => a.id));
    // A secret its sender does not read answers as one the page never held, deleted or not, so no answer tells a
    // writer of a secret they may not read, as a new secret is its author's alone until they share it.
    const unread = (id: string) => id !== "body" && !edit.reads.has(id);
    for (const p of edit.parts) {
      if (adding.has(p.doc)) refuse({ why: "invalid" });
      if (unread(p.doc)) refuse({ why: "gone", doc: p.doc });
      const held = docOf(room, p.doc);
      if (held === undefined && deletedAlready(room, edit, p.doc)) continue;
      if (held === undefined) refuse(room.deleted.has(p.doc) ? { why: "stale" } : { why: "gone", doc: p.doc });
      if (held.history !== p.history) refuse({ why: "stale" });
    }
    for (const id of [...edit.delete, ...edit.move.map((m) => m.id)]) if (unread(id) || (!room.secrets.has(id) && !room.deleted.has(id))) refuse({ why: "gone", doc: id });
    // The guard reads what a copy had seen of a secret it deletes from that secret's part, its `base` and its `own`
    // (Appendix L step 6), so without the part another person's words there would go with nobody told. Asked last, so
    // it tells nothing of a secret the sender does not read.
    if (copy !== null && edit.delete.some((id) => room.secrets.has(id) && !edit.parts.some((p) => p.doc === id))) refuse({ why: "invalid" });
    if (edit.add.length > 0 && edit.delete.some((id) => deletedAlready(room, edit, id))) refuse({ why: "stale" });
  }

  /** Steps 2 to 5 of the check, into the ticket's documents and its placement. */
  #made(t: Ticket): void {
    const { room, edit, clock } = t;
    const at = new Map<string, CheckedAnchor>();
    const count = editCount();
    // The preflight stops at no count here: the workspace it bounds comes with the room's budgets (part D).
    const limit = Number.MAX_SAFE_INTEGER;
    const live = liveOf(edit);
    const copy = copyOf(edit);
    const snapshots = [...[...(copy ?? live!).own.values()].map((bytes) => [bytes, SCRATCH_RANGES_MAX] as const), ...[...(copy?.base.values() ?? [])].map((bytes) => [bytes, BASE_RANGES_MAX] as const)];
    for (const [bytes, most] of snapshots) {
      const counted = countSnapshot(bytes, most);
      if (!counted.ok) refuse(counted.why === "past" ? { why: "too_big", part: "history" } : { why: "invalid" });
    }
    // Each document's count before any scratch is made, a new secret's first state by itself, each held to the
    // structs and ranges one scratch may take, whose cuts the room's own apply repeats with no clock to stop it. A
    // socket's waiting updates for one document will sum here.
    const counts = new Map<string, Counted & { ok: true }>();
    for (const [doc, update] of [...edit.parts.map((p) => [p.doc, p.update] as const), ...edit.add.map((a) => [a.id, a.state] as const)]) {
      const counted = countUpdate(update, limit);
      if (!counted.ok) refuse({ why: "invalid" });
      if (counted.structs > SCRATCH_STRUCTS_MAX || counted.ranges > SCRATCH_RANGES_MAX) refuse({ why: "too_big", part: "history" });
      counts.set(doc, counted);
    }
    const none = Y.createDeleteSet();
    for (const p of edit.parts) {
      const held = docOf(room, p.doc)!;
      const counted = counts.get(p.doc)!;
      const made = makeScratch(Y.encodeStateAsUpdate(held.ydoc), p.update, room.client, { clock, built: held.built === true && countFor(held)?.changes === 0 });
      if (!made.ok) throw new Ended(made.why === "rebuild" ? { rebuild: p.doc } : { refused: made.why === "invalid" ? { why: "invalid" } : { why: "stale", waiting: true } });
      const deletes = Y.decodeSnapshot(deleteSetOf(p.update)).ds;
      const own = copy === null ? live!.own.get(p.doc) : copy.own.get(p.doc);
      const read = copy === null ? null : { base: Y.decodeSnapshot(copy.base.get(p.doc)!), mine: new Set(Y.decodeSnapshot(copy.own.get(p.doc)!).sv.keys()) };
      // Whether it gains, read before the corrections: a label the room sets writes structs into a part whose edit only
      // deleted, and the secret action's test would read it as the part gaining the blocks another part lost.
      t.docs.set(p.doc, { doc: p.doc, held, update: p.update, scratch: made.scratch, json: null, deletes, own: own === undefined ? deletes : Y.decodeSnapshot(own).ds, copy: read, part: true, gains: gainsOver(held.ydoc, made.scratch.ydoc) });
      this.#withinPreflight(room, p.doc, made.scratch, heldStructs(held.ydoc), counted);
    }
    if (edit.delete.some((id) => deletedAlready(room, edit, id)) && partsOf(t).some((d) => d.gains)) refuse({ why: "stale" });
    for (const a of edit.add) {
      const made = makeScratch(null, a.state, room.client, { clock });
      if (!made.ok) refuse(made.why === "invalid" ? { why: "invalid" } : { why: "stale", waiting: true });
      t.docs.set(a.id, { doc: a.id, held: null, update: a.state, scratch: made.scratch, json: null, deletes: none, own: none, copy: null, part: false, gains: true });
      this.#withinPreflight(room, a.id, made.scratch, 0, counts.get(a.id)!);
    }
    for (const d of t.docs.values()) if (!walkPasses(d.scratch.ydoc, clock)) refuse({ why: "invalid" });
    const body = t.docs.get("body")?.scratch.ydoc ?? room.body.ydoc;
    // A move of a secret deleted already is left out, so its anchor may name what the body never held.
    for (const anchored of [...edit.add, ...edit.move.filter((m) => room.secrets.has(m.id))]) {
      const checked = checkAnchor(body, anchored.anchor, clock);
      if (checked === null) refuse({ why: "invalid" });
      if (checked === "ahead") refuse({ why: "stale", waiting: true });
      at.set(anchored.id, checked);
    }
    for (const a of edit.add) {
      const why = this.#d.rooms.anchorRefused(room, at.get(a.id)!.anchor);
      if (why !== null) refuse({ why });
    }
    t.placement = clocked(clock, () => placementOf(t, body, at));
    for (const d of t.docs.values()) {
      const wrote = () => (t.converted = true);
      d.scratch.ydoc.on("update", wrote);
      const converted = convertPart(d.scratch, clock);
      d.scratch.ydoc.off("update", wrote);
      if (converted === null) refuse({ why: "invalid" });
      // Against what the room measured for the part, so an edit that cuts a part already past its bound passes
      // (Appendix L step 5). A secret the edit adds has none.
      const weighed = weighPart(converted.json, d.doc === "body", d.held === null ? null : readOf(d.held, d.doc === "body").facts, count, clock);
      if (weighed !== null) refuse(refusalOf(weighed));
      d.json = converted.json;
    }
  }

  /** The preflight's bound on a scratch of a document of `held` structs: each incoming struct splits at most three, and each range two (Appendix L step 2). Past it the preflight is wrong, so the edit is `invalid` and logged. */
  #withinPreflight(room: Room, doc: string, scratch: Scratch, held: number, counted: { structs: number; ranges: number }): void {
    if (heldStructs(scratch.ydoc) <= held + 3 * counted.structs + 2 * counted.ranges) return;
    this.#d.log.error({ campaignId: room.campaign, pageId: room.page, doc: doc === "body" ? "body" : "secret" }, "scratch past the preflight's bound");
    refuse({ why: "invalid" });
  }
}

/** D-261225-49's read, for each part: the words the apply deleted that its sender never saw, and for a copy's edit the lines they stood in. */
function wordsUnseen(t: Ticket, parts: readonly EditDoc[], since: ReadonlyMap<string, DeleteSet>): { unseen: Map<string, Uint8Array>; blocks: Map<string, unknown[]> } {
  const unseen = new Map<string, Uint8Array>();
  const blocks = new Map<string, unknown[]>();
  for (const d of parts) {
    const words = clocked(t.clock, () => wordsGone(d.held!.ydoc, since.get(d.doc)!, d.own));
    if (words === null) continue;
    unseen.set(d.doc, Y.encodeSnapshot(Y.createSnapshot(words, new Map())));
    if (copyOf(t.edit) !== null) blocks.set(d.doc, clocked(t.clock, () => linesOf(d.held!.ydoc, readOf(d.held!, d.doc === "body").json, words)));
  }
  return { unseen, blocks };
}

/**
 * Writes the corrections the wiring planned into the scratches, a renewal in a part the edit left through a scratch of
 * its own, and answers whether they wrote and what they removed from the edit's own parts and the secrets it adds. What
 * a renewal's part lost stays out of that answer, which goes to the edit's sender: they may not read that secret.
 */
function corrections(t: Ticket, input: FinishIn): { removed: { handles: string[]; images: string[] }; wrote: boolean } {
  const { room, clock } = t;
  const handles = new Set<string>();
  const images = new Set<string>();
  let wrote = false;
  for (const [doc, plan] of input.plans) {
    let d = t.docs.get(doc);
    if (d === undefined) {
      const held = docOf(room, doc);
      if (held === undefined) continue;
      const update = Uint8Array.of(0, 0);
      const made = makeScratch(Y.encodeStateAsUpdate(held.ydoc), update, room.client, { clock, built: held.built === true && countFor(held)?.changes === 0 });
      if (!made.ok) throw new Ended(made.why === "rebuild" ? { rebuild: doc } : { refused: { why: "stale", waiting: true } });
      const none = Y.createDeleteSet();
      t.docs.set(doc, (d = { doc, held, update, scratch: made.scratch, json: null, deletes: none, own: none, copy: null, part: false, gains: false }));
      const converted = convertPart(made.scratch, clock);
      if (converted === null) refuse({ why: "invalid" });
      d.json = converted.json;
    }
    const corrected = correctJson(d.json!, plan, clock);
    if (d.part || d.held === null) {
      for (const h of corrected.removed.handles) handles.add(h);
      for (const i of corrected.removed.images) images.add(i);
    }
    if (!corrected.changed) continue;
    if (writeCorrected(d.scratch, d.json!, corrected, clock) > 0) wrote = true;
    d.json = corrected.json;
  }
  return { removed: { handles: [...handles], images: [...images] }, wrote };
}

/** The secret action, on the edit's clock, from all that a live edit deletes, since what its tab drew is no less gone from there (LIVE-SONNET-1, EDIT-OPUS-59), or a copy's `own`. */
function actionOf(t: Ticket, parts: readonly EditDoc[], added: readonly string[], deleted: readonly string[]): SecretAction | null {
  const copy = copyOf(t.edit) !== null;
  return clocked(t.clock, () =>
    secretAction(
      [
        ...parts.map((d) => ({ doc: d.doc, fragment: d.scratch.fragment, deletions: copy ? d.own : d.deletes, gains: d.gains })),
        ...added.map((id) => ({ doc: id, fragment: t.docs.get(id)!.scratch.fragment, deletions: Y.createDeleteSet(), gains: true })),
      ],
      added,
      deleted,
      lookAtClock,
    ),
  );
}

/**
 * A document's mark under the history it holds now. A mark under another history, from before a compaction or a
 * document built again, stands from here on with an empty state vector and its relay numbers kept: each copy under the
 * new history began from a state that holds what the mark stood for. Its own vector names clients no such copy can hold,
 * and the document's own by now can name what the room wrote since, so with either one a copy's secret action would
 * answer `stale` with no conflict. Dropped instead, the next paste would move no mark, and an action on one copy of the
 * words would leave the pasted one public with nobody told.
 */
function markUnder(guard: Guard, doc: string, held: RoomDoc): HeldMark | null {
  const mark = guard.marks.get(doc);
  if (mark === undefined || mark.history === held.history) return mark ?? null;
  const carried = { history: held.history, sv: new Map<number, number>(), relay: mark.relay };
  guard.marks.set(doc, carried);
  return carried;
}

/** Each part's mark, read before the apply (Appendix L step 6). */
function marksOf(t: Ticket, parts: readonly EditDoc[], guard: Guard): Map<string, MarkReading> {
  const { edit } = t;
  const marks = new Map<string, MarkReading>();
  for (const d of parts) {
    const mark = markUnder(guard, d.doc, d.held!);
    marks.set(d.doc, readMark({ room: d.held!.ydoc, deletions: d.own, sawMark: mark === null || guard.records.saw(edit.sub, edit.from, liveOf(edit)?.seen ?? 0, mark.relay.get(edit.sub) ?? 0), update: d.update, base: d.copy?.base ?? null, mark, typed: edit.typed }, t.clock));
  }
  return marks;
}

/** The merge-loss guard (Appendix L step 6): a whole-block move between secrets whose readers differ, a live edit's question to the relays' records, and a copy's edit's `checkCopy()`. */
function guarded(t: Ticket, parts: readonly EditDoc[], guard: Guard, action: SecretAction | null, added: readonly string[], input: FinishIn): void {
  const { edit } = t;
  if (action !== null && !readersKept(action, [...parts.filter((d) => d.gains).map((d) => d.doc), ...added], (id) => input.readers.get(id) ?? id)) refuse({ why: "stale" });
  const live = liveOf(edit);
  const answer =
    live !== null
      ? guard.records.checkLive({ sub: edit.sub, seen: live.seen, last: live.last, from: edit.from, docs: parts.map((d) => d.doc), took: tookDocs(action) })
      : checkCopy(
          parts.map((d) => ({ doc: d.doc, room: d.held!.ydoc, update: d.update, base: d.copy!.base, own: d.own, mine: d.copy!.mine, secretRev: d.held!.secretRev ?? 0, mark: markUnder(guard, d.doc, d.held!), gains: d.gains, typed: edit.typed })),
          copyOf(edit)!.rev,
          action === null ? null : actionDocs(action),
          t.clock,
        );
  if (answer !== "pass") refuse(answer === "waiting" ? { why: "stale", waiting: true } : { why: "stale" });
}

/** What ends the door's work on an edit before its answer: the refusal the edit answers, or a room document to build again. */
type Ending = { refused: Refusal } | { rebuild: string };

/** Thrown by a step of the door to the one place that answers for it, so each step ends where it finds its answer. */
class Ended {
  readonly ending: Ending;

  constructor(ending: Ending) {
    this.ending = ending;
  }
}

function refuse(refused: Refusal): never {
  throw new Ended({ refused });
}

/** The refusal a part's or the page's bounds answer. */
function refusalOf(bounds: BoundsRefusal): Refusal {
  return bounds.why === "too_big" ? { why: "too_big", part: bounds.part } : { why: bounds.why };
}

/** The refusal an ending after `check()` answers: a document to build again there reads as changes waiting on another. */
function refusalIn(ending: Ending): Refusal {
  return "refused" in ending ? ending.refused : { why: "stale", waiting: true };
}

/**
 * Whether a part's JSON holds an image its room document did not, which stores the document at once (section 5.8).
 * Only a zero count skips a walk, the part's before the room's: a part with no image walks neither, and a part and a
 * room document that both hold images are both walked, each looking at the running clock for each node (FABLE-8,
 * OPUS's note on 265, SOCKET-ASTRA-06).
 */
export function gainsImage(part: { json: BodyJson; facts: PartFacts }, room: { json: BodyJson; facts: PartFacts } | null): boolean {
  if (part.facts.images === 0) return false;
  const before = new Set(room === null || room.facts.images === 0 ? [] : bodyImages(room.json, lookAtClock));
  return bodyImages(part.json, lookAtClock).some((id) => !before.has(id));
}

/**
 * What a throw inside a step of the door answers: the step's own ending, `invalid` past the edit's clock, as an update
 * past the scratch's clock is (Appendix L step 3), and `invalid` for a scratch that does not hold the JSON it converted
 * to. The walk refuses every shape known to make the two differ, a text outside inline content, so neither an edit nor
 * the room's document it lands on is known to bring one. Null for any other throw.
 */
export function endingOf(err: unknown): Ending | null {
  if (err instanceof Ended) return err.ending;
  if (err instanceof ApplyPastClock || err instanceof ScratchMismatch) return { refused: { why: "invalid" } };
  return null;
}

/** Runs a step of the door on the ticket: its value, or the ending a throw inside it answers. Any other throw destroys the ticket's scratches and goes on. */
function stepped<T>(t: Ticket, step: () => T): { value: T } | { ending: Ending } {
  try {
    return { value: step() };
  } catch (err) {
    const ending = endingOf(err);
    if (ending !== null) return { ending };
    destroy(t);
    throw err;
  }
}

/** Each document of the room as it stands, each count made where the room held none yet, so a count made later reads as no change. */
function sawOf(room: Room): Map<string, Saw> {
  return new Map(
    [["body", room.body] as const, ...room.secrets].map(([doc, held]) => {
      const count = countFor(held);
      return [doc, { ydoc: held.ydoc, count, changes: count?.changes ?? -1 }];
    }),
  );
}

/** Throws where the room's documents are not those `check()` left, each as it was: another task changed the room between two calls of one edit. */
function asSeen(t: Ticket): void {
  const now = sawOf(t.room);
  const same = now.size === t.saw!.size && [...now].every(([doc, s]) => {
    const was = t.saw!.get(doc);
    return was !== undefined && was.ydoc === s.ydoc && was.count === s.count && was.changes === s.changes;
  });
  if (!same) throw new Error("a room's document changed between two calls of one edit");
}

/** Destroys a ticket's scratches. */
function destroy(t: Ticket): void {
  for (const d of t.docs.values()) d.scratch.ydoc.destroy();
  t.docs.clear();
}

/** A live edit's own fields, null for a copy's edit. */
function liveOf(edit: EditIn): LiveBy | null {
  return "live" in edit.by ? edit.by.live : null;
}

/** A copy's edit's own fields, null for a live edit. */
function copyOf(edit: EditIn): CopyBy | null {
  return "copy" in edit.by ? edit.by.copy : null;
}

/** Whether the edit deletes a secret that is deleted already, whose part is then left out with the delete. */
function deletedAlready(room: Room, edit: EditIn, id: string): boolean {
  return room.deleted.has(id) && edit.delete.includes(id);
}

/** The ticket's documents that are parts of the edit, in the edit's order. */
function partsOf(t: Ticket): EditDoc[] {
  return [...t.docs.values()].filter((d) => d.part);
}

/** The top-level index of the body an anchor names, past every other for one that resolves nowhere, which only damaged data leaves. It looks at the clock it runs on, if any, for each anchor. */
function gapOf(body: Y.Doc, anchor: Uint8Array): number {
  lookAtClock();
  return indexIn(body, anchor) ?? Number.MAX_SAFE_INTEGER;
}

/**
 * Where the page's secrets stand after the edit, `body` the body it leaves and `at` each anchor of its own as checked
 * there. The room's own order is by gap and place in its body as it stands, and by ID at a tie, as every viewer is
 * given it (server/live/pages.ts). A block the edit deletes joins two gaps, whose secrets keep that order. The
 * sender's order is read for the secrets it reads and those it adds alone.
 */
function placementOf(t: Ticket, body: Y.Doc, at: ReadonlyMap<string, CheckedAnchor>): Placement {
  const { room, edit } = t;
  const stood = [...room.secrets]
    .filter(([id]) => !edit.delete.includes(id))
    .map(([id, s]) => ({ id, anchor: s.anchor, place: s.place, was: gapOf(room.body.ydoc, s.anchor) }))
    .sort((a, b) => a.was - b.was || a.place - b.place || (a.id < b.id ? -1 : 1));
  const entries = [...edit.add, ...edit.move.filter((m) => room.secrets.has(m.id))];
  // Most edits place no secret, so each letter typed on a page of 100 secrets finds their gaps in one body and not in
  // two. This order is then the body's before the edit, which the corrections alone read: a block written between two
  // secrets that stood at one gap, on two sides of a deleted block, can show them the other way round.
  if (entries.length === 0) return { order: stood.map(({ id, anchor }) => ({ id, anchor })), moved: [] };
  const adding = new Set(edit.add.map((a) => a.id));
  const reads = new Set(stood.flatMap(({ id }) => (edit.reads.has(id) ? [id] : [])));
  const { order, placed } = placeAsSent(
    stood.map(({ id, anchor, was }) => ({ id, at: body === room.body.ydoc ? was : gapOf(body, anchor) })),
    new Map(entries.map((e) => [e.id, at.get(e.id)!.at])),
    sentOrder(edit.order, entries.map((e) => e.id), (id) => adding.has(id) || reads.has(id)),
  );
  // A move that changed nothing leaves its secret the anchor the room holds.
  return { order: order.map(({ id }) => ({ id, anchor: placed.has(id) ? at.get(id)!.anchor : room.secrets.get(id)!.anchor })), moved: [...placed].filter((id) => !adding.has(id)) };
}

/** The edit's documents whose scratch holds a struct or a deletion the room's document does not, each secret it adds among them. */
function changedDocs(t: Ticket): EditDoc[] {
  return [...t.docs.values()].filter((d) => d.held === null || !sameAsRoom(d.held.ydoc, d.scratch));
}

/** Whether the edit changes nothing the room holds: none of its documents, no secret added or deleted, and no move that counted (Appendix L step 3). */
function changesNothing(t: Ticket, changed: readonly EditDoc[]): boolean {
  return changed.length === 0 && t.edit.delete.every((id) => t.room.deleted.has(id)) && t.placement!.moved.length === 0;
}

/** A room document's reading, once for each state of it, a part past its bound measured as the tests measure one. */
function readOf(doc: RoomDoc, body: boolean): Read {
  const count = countFor(doc);
  const changes = count?.changes ?? -1;
  const kept = READS.get(doc);
  if (kept !== undefined && kept.of === count && kept.changes === changes) return kept;
  const converted = clocked(null, () => convertPart({ ydoc: doc.ydoc, fragment: doc.ydoc.getXmlFragment(BODY_FRAGMENT) }, null));
  if (converted === null) throw new Error("a room's document did not convert");
  const unbounded = { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER };
  const checked = checkPart(converted.json, body, unbounded, null);
  if (!checked.ok) throw new Error("a room's document is past every bound");
  const read: Read = { of: count, changes, json: checked.json, facts: checked.facts, kinds: null };
  READS.set(doc, read);
  return read;
}

/** A room document's handle kinds, read from its reading's JSON once. */
function kindsOf(doc: RoomDoc, body: boolean): HandleKinds {
  const read = readOf(doc, body);
  return (read.kinds ??= handleKinds(read.json));
}

/** Whether the scratch holds a struct the room's document did not: the edit adds to it. */
function gainsOver(room: Y.Doc, scratch: Y.Doc): boolean {
  for (const client of scratch.store.clients.keys()) if (Y.getState(scratch.store, client) > Y.getState(room.store, client)) return true;
  return false;
}

/** Whether the scratch's body adds or removes a top-level block of the room's body, which the room stores first (D-261222-24). */
function blocksChange(room: Y.Doc, scratch: Y.Doc | undefined): boolean {
  if (scratch === undefined) return false;
  const held = Y.decodeStateVector(Y.encodeStateVector(room));
  for (let item = scratch.getXmlFragment(BODY_FRAGMENT)._start; item !== null; item = item.right) {
    lookAtClock();
    const fresh = item.id.clock >= (held.get(item.id.client) ?? 0);
    if (fresh && !item.deleted) return true;
    if (!fresh && item.deleted && Y.getItem(room.store, item.id) instanceof Y.Item && !(Y.getItem(room.store, item.id) as Y.Item).deleted) return true;
  }
  return false;
}

/** Gives each secret of the room its place among those at its anchor's gap, `order` the page's secrets in page order. */
function placeInOrder(room: Room, order: readonly string[]): void {
  let at = -1;
  let place = 0;
  for (const id of order) {
    const secret = room.secrets.get(id)!;
    const gap = gapOf(room.body.ydoc, secret.anchor);
    place = gap === at ? place + 1 : 0;
    at = gap;
    secret.place = place;
  }
}
