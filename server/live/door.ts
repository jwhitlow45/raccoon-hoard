import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import { editorSchema } from "#shared/editor/schema.ts";
import type { RefusedMessage } from "#shared/live/messages.ts";
import { secretAction, type DeleteSet, type SecretAction } from "#shared/live/secretAction.ts";
import { BODY_FRAGMENT, indexIn } from "../pages/secrets.ts";
import { checkPart, checkWhole, convertPart, editCount, measureWhole, weighPart, type EditCount, type Measured, type PartFacts } from "./bounds.ts";
import { ApplyClock, APPLY_CPU_MS, ApplyPastClock, clocked, lookAtClock } from "./conflicts.ts";
import { correctJson, handleKinds, writeCorrected, type ChangedPart, type CorrectionPlan, type HandleKinds } from "./corrections.ts";
import { actionDocs, checkCopy, GuardRecords, markAfter, readersKept, readMark, tookDocs, type DocMark, type MarkReading } from "./guard.ts";
import { countSnapshot, countUpdate, SCRATCH_RANGES_MAX, SCRATCH_STRUCTS_MAX, type Counted } from "./preflight.ts";
import { countFor, docOf, type Room, type RoomDoc, type Rooms } from "./rooms.ts";
import { cleanedUp, wordsGone } from "./gone.ts";
import { collect, deletedSince, heldStructs, makeScratch, sameAsRoom, type Scratch } from "./scratch.ts";
import { takeEdit } from "./take.ts";
import { checkAnchor, walkPasses } from "./walk.ts";

/*
 * The edit door (docs/design/m5-coediting.md, Appendix L): the one way
 * the edit's wiring reaches a room's documents. The
 * wiring names a page and its documents, never holds one, and every value
 * that passes the door is bytes, a string, a number or plain JSON, so no
 * Yjs document or type leaks into the code that reads sockets and
 * subscriptions. Each call is awaited, and each may answer that the room
 * went, so the door's work can move out of the thread without a change
 * to its callers.
 *
 * `check()` runs the edit check's steps on the documents up to the
 * corrections: step 1's part that reads the page's documents, once the
 * wiring has checked the subscription's mode; the preflight of step 2;
 * the scratches of step 3; the walk and the anchors of step 4; and step
 * 5's conversion and count. It keeps what it made under a ticket, which
 * the later calls take, and answers the JSON of each part the edit
 * changes, which the wiring's corrections read under the editor's scope
 * between `check()` and the next call. `drop()` throws a ticket away.
 *
 * `finish()` runs the rest of the check (Appendix L steps 5 to 7): D-261225-49's read of the words the edit's apply
 * deleted that its sender never saw, the corrections the wiring planned written into the scratches, the merge-loss
 * guard with the room's records and marks, and the bounds. It answers whether the edit is stored before the room takes
 * it, what each reader is told of the words gone, and what a correction removed.
 *
 * One clock covers everything one edit causes, its updates, its new
 * secrets' first states and the conversion among them. A
 * room's state applies on a clock of its own, answering `rebuild`, as
 * the scratch does, and a state built from JSON that has taken no edit
 * since applies on none.
 */

/** A document's part of an edit, as the wire gives it: the history it was made under and its update. */
export type PartIn = { doc: string; history: string; update: Uint8Array };

/** A secret an edit adds: its ID, its anchor into the body, the sender's order after it, and its first state. */
export type AddIn = { id: string; anchor: Uint8Array; order: readonly string[]; state: Uint8Array };

/** An edit as the door reads it: the message's fields decoded, and who sent it. */
export type EditIn = {
  /** The tab's number for the edit. */
  n: number;
  /** The sending subscription's key and its tab's room number, which the guard reads. */
  sub: number;
  from: number;
  /** A live edit's `seen`, null for a copy's edit, and the last relay number its subscription was sent. */
  seen: number | null;
  last: number;
  /** A copy's `rev`, `base` and `own`, each an encoded snapshot by document, null for a live edit. */
  copy: { rev: number; base: ReadonlyMap<string, Uint8Array>; own: ReadonlyMap<string, Uint8Array> } | null;
  /** A live edit's `own`, by document, where its delete set holds more than the person deleted (D-261225-49). */
  own: ReadonlyMap<string, Uint8Array>;
  typed: boolean;
  parts: readonly PartIn[];
  links: Readonly<Record<string, string>>;
  add: readonly AddIn[];
  delete: readonly string[];
  move: ReadonlyArray<{ id: string; anchor: Uint8Array; order: readonly string[] }>;
  /**
   * The secrets the sender's subscription reads, a deleted one among them until its tab heard the removal: every answer
   * naming a secret it does not read is the answer for one the page never held.
   */
  reads: ReadonlySet<string>;
};

/** A refusal the door answers, as `refused` carries it without its page and number. */
export type Refusal = RefusedMessage extends infer M ? (M extends { t: "refused"; page: string; n: number } ? Omit<M, "t" | "page" | "n"> : never) : never;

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
      /** Whether the edit adds no struct and no deletion new to the room and no row change (Appendix L step 3). */
      nothing: boolean;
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
      /** What the corrections removed, for the sender. */
      removed: { handles: string[]; images: string[] };
      /** Whether the room wrote into a scratch, a correction or the conversion's own write, so the relay is news to its sender too. */
      roomWrote: boolean;
      nothing: boolean;
    }
  | { ok: false; refused: Refusal }
  | { ok: false; gone: true };

/** What `take()` answers: what each document emitted, in order, for the relay, and each secret moved, or a refusal, or the room gone. */
export type Taken =
  | { ok: true; emitted: Array<{ doc: string; updates: Uint8Array[] }>; moved: Array<{ id: string; anchor: Uint8Array }> }
  | { ok: false; refused: Refusal }
  | { ok: false; gone: true };

/** What a ticket holds between the door's calls: the room it was made on, the edit, and its scratches. */
type Ticket = {
  room: Room;
  edit: EditIn;
  clock: ApplyClock;
  /** Each part's scratch and each added secret's, by document. */
  scratches: Map<string, Scratch>;
  /** Each part's and added secret's JSON after the conversion. */
  json: Map<string, BodyJson>;
  count: EditCount;
  /** The top-level index each anchor of an `add` and a `move` resolves to in the scratch's body. */
  at: Map<string, number>;
  /** Whether the conversion wrote into a scratch. */
  converted: boolean;
  /** The guard's reading of each document's mark, made before the apply (Appendix L step 6). */
  marks: Map<string, MarkReading>;
  action: SecretAction | null;
  /** Each part's canonical JSON and facts as the bounds read them, which the room's document holds once it is taken. */
  measured: Map<string, { json: BodyJson; facts: PartFacts }>;
  /** What `finish()` answered of an edit it passed, which `take()` reads, or null before. */
  finished: { first: boolean; roomWrote: boolean; nothing: boolean } | null;
};

/** A room's guard, on the door's side with its documents, since `finish()` reads it: the relays' records and each document's mark. */
type Guard = { records: GuardRecords; marks: Map<string, DocMark> };

/** A room document's JSON with its facts and measure, kept with the count's changes they were read at. */
const FACTS = new WeakMap<RoomDoc, { changes: number; json: BodyJson; facts: PartFacts; measured: Measured }>();

/** The room document's handle kinds, kept with the count's changes they were read at, so an unchanged part is read once. */
const KINDS = new WeakMap<RoomDoc, { changes: number; kinds: HandleKinds }>();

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
   * - The lists: two parts of one document, two adds or two moves of one secret, one secret in two of `add`,
   *   `delete` and `move`, or a copy's edit without `base` and `own` for each of its parts answer `invalid`. A secret
   *   `delete` names twice is deleted once.
   * - Each `add`, right after the mode check and the lists, before anything else: one naming a deleted secret answers `gone` with
   *   its ID, and one naming a secret the page holds answers `stale` of the waiting kind, or `gone` where the sender
   *   does not read that secret (EDIT-OPUS-56, EDIT-FABLE-79, EDIT-FABLE-81). Nothing of such an edit applies.
   * - Each part: of a secret the edit adds, `invalid`, since that secret comes with its first state alone; of a
   *   document never on the page or of a secret the sender does not read, `gone` with its ID; of a deleted secret,
   *   `stale`; under another history, `stale`. A `delete` or `move` of a secret the sender does not read or the page
   *   never held answers `gone` with its ID, and one of a deleted secret is left out and its removal sent.
   * - The preflight of each update, each added secret's state and each snapshot, `invalid` for bytes no honest tab
   *   sends.
   * - Each scratch, the room's state and then the update, or a new secret's first state alone: an update that does
   *   not apply is `invalid`, a room's state past its bound or clock `rebuild`, read as `stale` of the waiting kind,
   *   and structs or deletions left waiting `stale` of the waiting kind. A scratch holding more structs than the
   *   preflight's bound is `invalid`, logged, since it means the preflight is wrong.
   * - The walk of each scratch, then each anchor of an `add` and a `move` into the scratch's body: `invalid` for one
   *   that resolves nowhere, `stale` of the waiting kind for one beside an item the body does not hold yet, and for
   *   an `add` beside a block the body's stored state lacks while the body's store is refused, that refusal
   *   (M5-ANCHOR-UNSTORED).
   * - The conversion and count of each part (`weighPart()`).
   */
  async check(campaign: string, page: string, sent: EditIn): Promise<Checked> {
    const room = this.#d.rooms.get(campaign, page);
    if (room === null) return { ok: false, gone: true };
    // A secret deleted twice in one edit is deleted once, as a tab that recorded its deletion twice sends it.
    const edit: EditIn = { ...sent, delete: [...new Set(sent.delete)] };
    const refused = this.#documents(room, edit);
    if (refused !== null) return { ok: false, refused };
    const removed = [...edit.delete, ...edit.move.map((m) => m.id)].filter((id) => room.deleted.has(id));
    const ticket: Ticket = { room, edit, clock: new ApplyClock(this.#d.clockMs ?? APPLY_CPU_MS), scratches: new Map(), json: new Map(), count: editCount(), at: new Map(), converted: false, marks: new Map(), action: null, measured: new Map(), finished: null };
    const answer = pastClock(ticket, () => this.#made(ticket));
    if (answer !== null) {
      destroy(ticket);
      return typeof answer === "string" ? { ok: false, rebuild: answer } : { ok: false, refused: answer };
    }
    const id = ++this.#next;
    this.#tickets.set(id, ticket);
    const order = ["body", ...pageOrder(ticket)];
    const changed = order.filter((doc) => ticket.json.has(doc)).map((doc) => ({ doc, json: ticket.json.get(doc)! }));
    const unchanged = new Map<string, HandleKinds>();
    for (const doc of order) {
      const held = ticket.json.has(doc) ? undefined : docOf(room, doc);
      if (held !== undefined) unchanged.set(doc, kindsOf(held));
    }
    const nothing = edit.add.length === 0 && edit.delete.every((id) => room.deleted.has(id)) && edit.parts.every((p) => sameAsRoom(docOf(room, p.doc)!.ydoc, ticket.scratches.get(p.doc)!)) && edit.move.every((m) => room.deleted.has(m.id) || sameAnchor(room, m.id, m.anchor)) && Object.entries(edit.links).every(([handle, target]) => room.handles.get(handle)?.target === target);
    return { ok: true, ticket: id, changed, order, unchanged, nothing, removed };
  }

  /**
   * The rest of the check (Appendix L steps 5 to 7), on the ticket `check()` gave, in this order:
   *
   * - D-261225-49's read, before the corrections' writer, whose joins delete and write words anew: each word, a text's
   *   letter or a mention, the room held alive that the scratch holds deleted beyond the edit's own deletions, a live
   *   edit's `own` for its document where it names one and its delete set otherwise, or a copy's `own`, by ID alone.
   *   A copy's sender also gets the lines they stood in, the innermost line around each and never the list, quote or
   *   table around it (BROWSER-FABLE-4).
   * - The corrections the wiring planned, written into each scratch, a part the edit leaves that a renewal lands in
   *   through a scratch of its own.
   * - The guard: a whole-block move between secrets whose readers differ answers `stale`, a live edit meets the relays'
   *   records and a copy's edit `checkCopy()`, and each document's mark is read, all before the apply.
   * - The bounds: each corrected part, then the whole page, against what the room's documents measured before.
   * - A document of the edit whose store was refused for room and that is past twice its bound answers that refusal
   *   (D-261225-53).
   *
   * A refusal here drops the ticket. A ticket that passed waits for `take()`.
   */
  async finish(ticket: number, input: FinishIn): Promise<Finished> {
    const t = this.#tickets.get(ticket);
    if (t === undefined || t.finished !== null) throw new Error("an edit finished twice or never checked");
    if (this.#d.rooms.get(t.room.campaign, t.room.page) !== t.room) {
      this.drop(ticket);
      return { ok: false, gone: true };
    }
    let answer: Finished;
    try {
      const made = pastClock(t, () => this.#finished(t, input));
      answer = "why" in made ? { ok: false, refused: made } : made;
    } catch (err) {
      this.drop(ticket);
      throw err;
    }
    if ("refused" in answer) this.drop(ticket);
    else if (answer.ok) t.finished = { first: answer.first, roomWrote: answer.roomWrote, nothing: answer.nothing };
    return answer;
  }

  #finished(t: Ticket, input: FinishIn): Finished {
    const { room, edit, clock } = t;
    const copy = edit.copy !== null;
    // What the edit's own changes deleted, which no notice names.
    const did = new Map(
      edit.parts.map((p) => {
        const own = edit.copy?.own.get(p.doc) ?? edit.own.get(p.doc);
        return [p.doc, own === undefined ? Y.decodeUpdate(p.update).ds : Y.decodeSnapshot(own).ds] as const;
      }),
    );
    const unseen = new Map<string, Uint8Array>();
    const blocks = new Map<string, unknown[]>();
    for (const p of edit.parts) {
      const held = docOf(room, p.doc)!;
      const words = clocked(clock, () => wordsGone(held.ydoc, deletedSince(t.scratches.get(p.doc)!), did.get(p.doc)!));
      if (words === null) continue;
      unseen.set(p.doc, Y.encodeSnapshot(Y.createSnapshot(words, new Map())));
      if (copy) blocks.set(p.doc, clocked(clock, () => linesOf(held.ydoc, words)));
    }
    // Whether each part gains, read before the corrections: a label the room sets writes structs into a part whose edit
    // only deleted, and the secret action's test would read it as the part gaining the blocks another part lost.
    const gained = new Map(edit.parts.map((p) => [p.doc, gainsOver(docOf(room, p.doc)!.ydoc, t.scratches.get(p.doc)!.ydoc)] as const));
    const gains = (doc: string) => gained.get(doc) ?? true;
    // The room's own writes: the conversion's, a cleanup's of a text's marks that deleted items the edit did not
    // (EDIT-FABLE-28), and each correction.
    let roomWrote = t.converted || clocked(clock, () => edit.parts.some((p) => cleanedUp(docOf(room, p.doc)!.ydoc, t.scratches.get(p.doc)!.ydoc, deletedSince(t.scratches.get(p.doc)!), Y.decodeUpdate(p.update).ds)));
    const removed = { handles: new Set<string>(), images: new Set<string>() };
    for (const [doc, plan] of input.plans) {
      let scratch = t.scratches.get(doc);
      let json = t.json.get(doc);
      if (scratch === undefined) {
        // A renewal lands in a part the edit left unchanged: a scratch of that part takes the correction.
        const held = docOf(room, doc);
        if (held === undefined) continue;
        const made = makeScratch(Y.encodeStateAsUpdate(held.ydoc), Uint8Array.of(0, 0), room.client, { clock, built: held.built === true && countFor(held)?.changes === 0 });
        if (!made.ok) return { ok: false, refused: { why: "stale", waiting: true } };
        const converted = convertPart(made.scratch, clock);
        if (converted === null) {
          made.scratch.ydoc.destroy();
          return { ok: false, refused: { why: "invalid" } };
        }
        t.scratches.set(doc, (scratch = made.scratch));
        t.json.set(doc, (json = converted.json));
      }
      const corrected = correctJson(json!, plan, clock);
      for (const h of corrected.removed.handles) removed.handles.add(h);
      for (const i of corrected.removed.images) removed.images.add(i);
      if (!corrected.changed) continue;
      if (writeCorrected(scratch, json!, corrected, clock) > 0) roomWrote = true;
      t.json.set(doc, corrected.json);
    }
    const added = edit.add.map((a) => a.id);
    const deleted = edit.delete.filter((id) => room.secrets.has(id));
    // All that a live edit deletes: what its tab drew is no less gone from there (LIVE-SONNET-1, EDIT-OPUS-59).
    const taken = (p: PartIn) => (copy ? did.get(p.doc)! : Y.decodeUpdate(p.update).ds);
    // On the edit's clock, which it looks at for each block and range it reads.
    const action = clocked(clock, () =>
      secretAction(
        [
          ...edit.parts.map((p) => ({ doc: p.doc, fragment: t.scratches.get(p.doc)!.fragment, deletions: taken(p), gains: gains(p.doc) })),
          ...added.map((id) => ({ doc: id, fragment: t.scratches.get(id)!.fragment, deletions: Y.createDeleteSet(), gains: true })),
        ],
        added,
        deleted,
        lookAtClock,
      ),
    );
    t.action = action;
    const nothing = added.length === 0 && deleted.length === 0 && [...t.scratches].every(([doc, s]) => sameAsRoom(docOf(room, doc)!.ydoc, s)) && edit.move.every((m) => room.deleted.has(m.id) || sameAnchor(room, m.id, m.anchor));
    const guard = this.#guardOf(room);
    for (const p of edit.parts) {
      const held = docOf(room, p.doc)!;
      const mark = guard.marks.get(p.doc) ?? null;
      const base = edit.copy?.base.get(p.doc);
      t.marks.set(p.doc, readMark({ room: held.ydoc, deletions: did.get(p.doc)!, sawMark: mark === null || guard.records.saw(edit.sub, edit.from, edit.seen ?? 0, mark.relay.get(edit.sub) ?? 0), update: p.update, base: base === undefined ? null : Y.decodeSnapshot(base), mark, typed: edit.typed }, clock));
    }
    if (!nothing || !copy) {
      if (action !== null && !readersKept(action, [...edit.parts.filter((p) => gains(p.doc)).map((p) => p.doc), ...added], (id) => input.readers.get(id) ?? id)) return { ok: false, refused: { why: "stale" } };
      const answer = copy
        ? checkCopy(
            edit.parts.map((p) => {
              const own = Y.decodeSnapshot(edit.copy!.own.get(p.doc)!);
              const held = docOf(room, p.doc)!;
              return { doc: p.doc, room: held.ydoc, update: p.update, base: Y.decodeSnapshot(edit.copy!.base.get(p.doc)!), own: own.ds, mine: new Set(own.sv.keys()), secretRev: held.secretRev ?? 0, mark: guard.marks.get(p.doc) ?? null, gains: gains(p.doc), typed: edit.typed };
            }),
            edit.copy!.rev,
            action === null ? null : actionDocs(action),
            clock,
          )
        : guard.records.checkLive({ sub: edit.sub, seen: edit.seen ?? 0, last: edit.last, from: edit.from, docs: edit.parts.map((p) => p.doc), took: tookDocs(action) });
      if (answer !== "pass") return { ok: false, refused: answer === "waiting" ? { why: "stale", waiting: true } : { why: "stale" } };
    }
    const bounds = this.#bounds(t);
    if (!(bounds instanceof Map)) return { ok: false, refused: bounds };
    // Each document the edit writes into, a secret it adds or deletes left out: the room's reach, read once for each
    // change of its document, and the edit's result weighed after the corrections and before `collect()` (D-261225-58).
    const written = [...t.scratches.keys()].filter((doc) => !added.includes(doc) && !edit.delete.includes(doc));
    const grown = this.#d.rooms.grownRefused(
      room,
      written.map((doc) => {
        const held = docOf(room, doc)!;
        return { doc, reach: factsOf(held, doc === "body").facts.reach, edit: { reach: bounds.get(doc)!.reach, structs: heldStructs(t.scratches.get(doc)!.ydoc) } };
      }),
    );
    if (grown !== null) return { ok: false, refused: { why: grown } };
    const first = action !== null || added.length > 0 || clocked(clock, () => blocksChange(room.body.ydoc, t.scratches.get("body")?.ydoc));
    return {
      ok: true,
      first,
      action: action === null ? null : { takes: [...action.takes.keys()], deletes: [...action.deletes] },
      unseen,
      blocks,
      removed: { handles: [...removed.handles], images: [...removed.images] },
      roomWrote,
      nothing,
    };
  }

  /** The bounds (Appendix L step 7): each part the edit changes, then the whole page, against what the room measured before. Answers each part's facts. */
  #bounds(t: Ticket): Refusal | Map<string, PartFacts> {
    const { room, edit, clock } = t;
    const facts = new Map<string, PartFacts>();
    for (const [doc, json] of t.json) {
      const held = docOf(room, doc);
      const before = held === undefined ? null : factsOf(held, doc === "body").measured;
      const checked = checkPart(json, doc === "body", before, clock);
      if (!checked.ok) return checked.why === "too_big" ? { why: "too_big", part: checked.part } : { why: checked.why };
      facts.set(doc, checked.facts);
      t.measured.set(doc, { json: checked.json, facts: checked.facts });
    }
    const kept = [...room.secrets.keys()].filter((id) => !edit.delete.includes(id));
    const secrets = [...kept, ...edit.add.map((a) => a.id)].map((id) => facts.get(id) ?? factsOf(room.secrets.get(id)!, false).facts);
    const body = facts.get("body") ?? factsOf(room.body, true).facts;
    const before = measureWhole(factsOf(room.body, true).facts, [...room.secrets.values()].map((s) => factsOf(s, false).facts));
    const whole = checkWhole(body, secrets, before, clock);
    if (!whole.ok) return whole.why === "too_big" ? { why: "too_big", part: whole.part } : { why: whole.why };
    return facts;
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
   * Takes an edit `finish()` passed into its room (Appendix L step 8), one the room does not store
   * first: each scratch collected on the edit's clock, past which the edit answers `invalid`, each document's
   * difference taken through `takeEdit()`, each `move`'s anchor and place set from the room's own order (STORE-FABLE-9),
   * the relay's record kept with `numbers`, each writer subscription's number for it, and each document's mark set or
   * moved as `markAfter()` read it (D-261225-33). An edit that changes nothing only marks, as of `numbers`, each
   * subscription's last number then. Answers what each document emitted, which the relay sends, so nothing is read from
   * a document between the take and the relay. The ticket goes either way.
   */
  async take(ticket: number, numbers: ReadonlyArray<readonly [sub: number, n: number]>): Promise<Taken> {
    const t = this.#tickets.get(ticket);
    if (t === undefined || t.finished === null) throw new Error("an edit taken before its finish");
    if (t.finished.first) throw new Error("an edit the room stores first is taken through its store");
    this.#tickets.delete(ticket);
    try {
      if (this.#d.rooms.get(t.room.campaign, t.room.page) !== t.room) return { ok: false, gone: true };
      const made = pastClock(t, () => this.#taken(t, numbers));
      return "why" in made ? { ok: false, refused: made } : made;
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
    const kept = FACTS.get(held);
    return kept !== undefined && kept.changes === (countFor(held)?.changes ?? -1) ? kept.json : null;
  }

  /** A document's mark, for the tests. */
  markOf(campaign: string, page: string, doc: string): DocMark | null {
    const room = this.#d.rooms.get(campaign, page);
    return room === null ? null : (this.#guards.get(room)?.marks.get(doc) ?? null);
  }

  #taken(t: Ticket, numbers: ReadonlyArray<readonly [number, number]>): Taken {
    const { room, edit, clock } = t;
    const guard = this.#guardOf(room);
    const marking = [...t.marks].filter(([, reading]) => markAfter(reading) !== null).map(([doc]) => doc);
    const mark = () => {
      for (const doc of marking) {
        const held = docOf(room, doc);
        if (held !== undefined) guard.marks.set(doc, { sv: Y.decodeStateVector(Y.encodeStateVector(held.ydoc)), relay: new Map(numbers) });
      }
    };
    if (t.finished!.nothing) {
      mark();
      return { ok: true, emitted: [], moved: [] };
    }
    for (const scratch of t.scratches.values()) collect(scratch, clock);
    const parts = [...t.scratches].map(([doc, scratch]) => ({ doc, room: docOf(room, doc)!.ydoc, scratch, update: edit.parts.find((p) => p.doc === doc)?.update ?? Uint8Array.of(0, 0) }));
    const emitted = takeEdit(parts);
    // Each document now holds what its scratch held, so the JSON and facts the bounds read are its own, under its
    // count's changes after the take: the next edit converts none of the page again.
    for (const [doc, { json, facts }] of t.measured) {
      const held = docOf(room, doc);
      if (held !== undefined) FACTS.set(held, { changes: countFor(held)?.changes ?? -1, json, facts, measured: { bytes: facts.bytes, reach: facts.reach } });
    }
    const moved = edit.move.filter((m) => room.secrets.has(m.id) && !sameAnchor(room, m.id, m.anchor));
    for (const m of moved) room.secrets.get(m.id)!.anchor = m.anchor;
    if (moved.length > 0) {
      for (const [id, place] of placesOf(room)) room.secrets.get(id)!.place = place;
    }
    guard.records.record({ from: t.finished!.roomWrote ? 0 : edit.from, numbers, changed: parts.map((p) => p.doc), took: tookDocs(t.action) });
    mark();
    return { ok: true, emitted, moved: moved.map((m) => ({ id: m.id, anchor: m.anchor })) };
  }

  /** Step 1's reading of the page's documents, nothing applied. */
  #documents(room: Room, edit: EditIn): Refusal | null {
    // Two parts of one document, two adds or two moves of one secret, or one secret in two of the lists say two things
    // of one document, which no honest tab sends.
    const named = [...edit.add.map((a) => a.id), ...edit.delete, ...edit.move.map((m) => m.id)];
    if (new Set(named).size !== named.length || new Set(edit.parts.map((p) => p.doc)).size !== edit.parts.length) return { why: "invalid" };
    // The guard reads a copy's edit by what each part's document held before it and what its person deleted since.
    const copy = edit.copy;
    if (copy !== null && !edit.parts.every((p) => copy.base.has(p.doc) && copy.own.has(p.doc))) return { why: "invalid" };
    for (const a of edit.add) {
      if (room.deleted.has(a.id)) return { why: "gone", doc: a.id };
      if (room.secrets.has(a.id)) return edit.reads.has(a.id) ? { why: "stale", waiting: true } : { why: "gone", doc: a.id };
    }
    const adding = new Set(edit.add.map((a) => a.id));
    // A secret its sender does not read answers as one the page never held, deleted or not, so no answer tells a
    // writer of a secret they may not read, as a new secret is its author's alone until they share it.
    const unread = (id: string) => id !== "body" && !edit.reads.has(id);
    for (const p of edit.parts) {
      if (adding.has(p.doc)) return { why: "invalid" };
      if (unread(p.doc)) return { why: "gone", doc: p.doc };
      const held = docOf(room, p.doc);
      if (held === undefined) return room.deleted.has(p.doc) ? { why: "stale" } : { why: "gone", doc: p.doc };
      if (held.history !== p.history) return { why: "stale" };
    }
    for (const id of [...edit.delete, ...edit.move.map((m) => m.id)]) if (unread(id) || (!room.secrets.has(id) && !room.deleted.has(id))) return { why: "gone", doc: id };
    return null;
  }

  /** Steps 2 to 5 of the check, into the ticket's scratches: null, the refusal, or the document to build again. */
  #made(t: Ticket): Refusal | string | null {
    const { room, edit, clock } = t;
    // The preflight stops at no count here: the workspace it bounds comes with the room's budgets (part D).
    const limit = Number.MAX_SAFE_INTEGER;
    for (const bytes of [...(edit.copy?.base.values() ?? []), ...(edit.copy?.own.values() ?? []), ...edit.own.values()]) if (!countSnapshot(bytes, limit).ok) return { why: "invalid" };
    // Each document's count before any scratch is made, a new secret's first state by itself, each held to the
    // structs and ranges one scratch may take, whose cuts the room's own apply repeats with no clock to stop it. A
    // socket's waiting updates for one document will sum here.
    const counts = new Map<string, Counted & { ok: true }>();
    for (const [doc, update] of [...edit.parts.map((p) => [p.doc, p.update] as const), ...edit.add.map((a) => [a.id, a.state] as const)]) {
      const counted = countUpdate(update, limit);
      if (!counted.ok) return { why: "invalid" };
      if (counted.structs > SCRATCH_STRUCTS_MAX || counted.ranges > SCRATCH_RANGES_MAX) return { why: "too_big", part: "history" };
      counts.set(doc, counted);
    }
    for (const p of edit.parts) {
      const held = docOf(room, p.doc)!;
      const counted = counts.get(p.doc)!;
      const made = makeScratch(Y.encodeStateAsUpdate(held.ydoc), p.update, room.client, { clock, built: held.built === true && countFor(held)?.changes === 0 });
      if (!made.ok) return made.why === "rebuild" ? p.doc : made.why === "invalid" ? { why: "invalid" } : { why: "stale", waiting: true };
      t.scratches.set(p.doc, made.scratch);
      // The preflight's bound: each incoming struct splits at most three, and each range two (Appendix L step 2).
      const bound = heldStructs(held.ydoc) + 3 * counted.structs + 2 * counted.ranges;
      if (heldStructs(made.scratch.ydoc) > bound) {
        this.#d.log.error({ campaignId: room.campaign, pageId: room.page, doc: p.doc === "body" ? "body" : "secret" }, "scratch past the preflight's bound");
        return { why: "invalid" };
      }
    }
    for (const a of edit.add) {
      const made = makeScratch(null, a.state, room.client, { clock });
      if (!made.ok) return made.why === "invalid" ? { why: "invalid" } : { why: "stale", waiting: true };
      t.scratches.set(a.id, made.scratch);
    }
    for (const scratch of t.scratches.values()) if (!walkPasses(scratch.ydoc, clock)) return { why: "invalid" };
    const body = t.scratches.get("body")?.ydoc ?? room.body.ydoc;
    for (const anchored of [...edit.add, ...edit.move]) {
      const checked = checkAnchor(body, anchored.anchor, clock);
      if (checked === null) return { why: "invalid" };
      if (checked === "ahead") return { why: "stale", waiting: true };
      t.at.set(anchored.id, checked.at);
    }
    for (const a of edit.add) {
      const why = this.#d.rooms.anchorRefused(room, a.anchor);
      if (why !== null) return { why };
    }
    for (const [doc, scratch] of t.scratches) {
      const wrote = () => (t.converted = true);
      scratch.ydoc.on("update", wrote);
      const converted = convertPart(scratch, clock);
      scratch.ydoc.off("update", wrote);
      if (converted === null) return { why: "invalid" };
      // Against what the room measured for the part, so an edit that cuts a part already past its bound passes
      // (Appendix L step 5). A secret the edit adds has none.
      const held = docOf(room, doc);
      const weighed = weighPart(converted.json, doc === "body", held === undefined ? null : factsOf(held, doc === "body").measured, t.count, clock);
      if (weighed !== null) return weighed.why === "too_big" ? { why: "too_big", part: weighed.part } : { why: weighed.why };
      t.json.set(doc, converted.json);
    }
    return null;
  }
}

/**
 * Runs a step of the check on the ticket's clock: past it, the edit is `invalid`, as an update past the scratch's clock
 * is (Appendix L step 3). Any other throw destroys the ticket's scratches and goes on.
 */
function pastClock<T>(t: Ticket, step: () => T): T | { why: "invalid" } {
  try {
    return step();
  } catch (err) {
    if (err instanceof ApplyPastClock) return { why: "invalid" };
    destroy(t);
    throw err;
  }
}

/** Destroys a ticket's scratches. */
function destroy(t: Ticket): void {
  for (const scratch of t.scratches.values()) scratch.ydoc.destroy();
  t.scratches.clear();
}

/** A room document's handle kinds, read once for each state of it. */
function kindsOf(doc: RoomDoc): HandleKinds {
  const changes = countFor(doc)?.changes ?? -1;
  const kept = KINDS.get(doc);
  if (kept !== undefined && kept.changes === changes) return kept.kinds;
  const converted = clocked(null, () => convertPart({ ydoc: doc.ydoc, fragment: doc.ydoc.getXmlFragment(BODY_FRAGMENT) }, null));
  const kinds = converted === null ? new Map() : handleKinds(converted.json);
  KINDS.set(doc, { changes, kinds });
  return kinds;
}

/**
 * The secrets the page holds after the edit, in page order: by the top-level index each anchor resolves to in the
 * scratch's body, a moved or added one at its new index, then by the room's places, an added secret after those it
 * stands beside, as a store places it.
 */
function pageOrder(t: Ticket): string[] {
  const body = t.scratches.get("body")?.ydoc ?? t.room.body.ydoc;
  const kept = [...t.room.secrets].filter(([id]) => !t.edit.delete.includes(id));
  const placed = [
    ...kept.map(([id, s], i) => ({ id, at: t.at.get(id) ?? indexIn(body, s.anchor) ?? Number.MAX_SAFE_INTEGER, place: s.place, i })),
    ...t.edit.add.map((a, i) => ({ id: a.id, at: t.at.get(a.id)!, place: Number.MAX_SAFE_INTEGER, i: kept.length + i })),
  ];
  return placed.sort((a, b) => a.at - b.at || a.place - b.place || a.i - b.i).map((x) => x.id);
}

/** A room document's JSON, facts and measure, read once for each state of it, a part past its bound measured as the tests measure one. */
function factsOf(doc: RoomDoc, body: boolean): { json: BodyJson; facts: PartFacts; measured: Measured } {
  const changes = countFor(doc)?.changes ?? -1;
  const kept = FACTS.get(doc);
  if (kept !== undefined && kept.changes === changes) return kept;
  const converted = clocked(null, () => convertPart({ ydoc: doc.ydoc, fragment: doc.ydoc.getXmlFragment(BODY_FRAGMENT) }, null));
  if (converted === null) throw new Error("a room's document did not convert");
  const unbounded = { bytes: Number.MAX_SAFE_INTEGER, reach: Number.MAX_SAFE_INTEGER };
  const checked = checkPart(converted.json, body, unbounded, null);
  if (!checked.ok) throw new Error("a room's document is past every bound");
  const read = { changes, json: checked.json, facts: checked.facts, measured: { bytes: checked.facts.bytes, reach: checked.facts.reach } };
  FACTS.set(doc, read);
  return read;
}

/**
 * The lines `words` stand in, in page order, as the editor's JSON from `room`: each the innermost line around a word,
 * a paragraph, a heading, a code block or the paragraph in a cell or a list item, and never the list, quote or table
 * around it, whose other lines can stand on the page still (BROWSER-FABLE-4).
 */
function linesOf(room: Y.Doc, words: DeleteSet): unknown[] {
  const root = room.getXmlFragment(BODY_FRAGMENT);
  const converted = clocked(null, () => convertPart({ ydoc: room, fragment: root }, null));
  if (converted === null) return [];
  const page: ProseMirrorNode = editorSchema.nodeFromJSON(converted.json);
  const pathOf = (type: Y.XmlFragment): number[] => {
    if (type === root) return [];
    const parent = type._item!.parent as Y.XmlFragment;
    // A mention stands in a text, and the line around that is met first.
    return [...pathOf(parent), parent instanceof Y.XmlText ? 0 : parent.toArray().indexOf(type as Y.XmlElement)];
  };
  const lines = new Map<number, ProseMirrorNode>();
  for (const [client, ranges] of words.clients) {
    for (const { clock, len } of ranges) {
      for (let i = 0; i < len; i++) {
        lookAtClock();
        let [node, pos] = [page, 0];
        for (const at of pathOf(Y.getItem(room.store, Y.createID(client, clock + i)).parent as Y.XmlFragment)) {
          if (node.isTextblock) break;
          for (let before = 0; before < at; before++) pos += node.child(before).nodeSize;
          [node, pos] = [node.child(at), pos + 1];
        }
        lines.set(pos, node);
      }
    }
  }
  return [...lines].sort(([a], [b]) => a - b).map(([, line]) => line.toJSON() as unknown);
}

/** Whether the scratch holds a struct the room's document did not: the edit adds to it. */
function gainsOver(room: Y.Doc, scratch: Y.Doc): boolean {
  const held = Y.decodeStateVector(Y.encodeStateVector(room));
  for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(scratch))) if (clock > (held.get(client) ?? 0)) return true;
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

/** Each secret's place among those at its anchor's top-level index in the room's body, in the room's order. */
function placesOf(room: Room): Map<string, number> {
  const placed = [...room.secrets].map(([id, s], i) => ({ id, at: indexIn(room.body.ydoc, s.anchor) ?? Number.MAX_SAFE_INTEGER, place: s.place, i }));
  placed.sort((a, b) => a.at - b.at || a.place - b.place || a.i - b.i);
  const places = new Map<string, number>();
  let at = -1;
  let place = 0;
  for (const x of placed) {
    place = x.at === at ? place + 1 : 0;
    at = x.at;
    places.set(x.id, place);
  }
  return places;
}

/** Whether a `move` names the anchor the room holds for that secret already. */
function sameAnchor(room: Room, id: string, anchor: Uint8Array): boolean {
  const held = room.secrets.get(id)?.anchor;
  return held !== undefined && Buffer.from(held).equals(Buffer.from(anchor));
}
