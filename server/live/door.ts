import * as Y from "yjs";
import type { BodyJson } from "#shared/editor/check.ts";
import type { RefusedMessage } from "#shared/live/messages.ts";
import { BODY_FRAGMENT, indexIn } from "../pages/secrets.ts";
import { convertPart, editCount, weighPart, type EditCount } from "./bounds.ts";
import { ApplyClock, APPLY_CPU_MS, clocked } from "./conflicts.ts";
import { handleKinds, type ChangedPart, type HandleKinds } from "./corrections.ts";
import { countSnapshot, countUpdate } from "./preflight.ts";
import { countFor, docOf, type Room, type RoomDoc, type Rooms } from "./rooms.ts";
import { heldStructs, makeScratch, sameAsRoom, type Scratch } from "./scratch.ts";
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
  /** A live edit's `seen`, null for a copy's edit. */
  seen: number | null;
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
  /** The secrets the sender's subscription reads, which decide the answer to an `add` of an ID the page holds. */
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
};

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
   * - Each `add`, right after the mode check and before anything else: one naming a deleted secret answers `gone` with
   *   its ID, and one naming a secret the page holds answers `stale` of the waiting kind, or `gone` where the sender
   *   does not read that secret (EDIT-OPUS-56, EDIT-FABLE-79, EDIT-FABLE-81). Nothing of such an edit applies.
   * - Each part: of a secret the edit adds, `invalid`, since that secret comes with its first state alone; of a
   *   document never on the page, `gone` with its ID; of a deleted secret, `stale`; under another history, `stale`.
   *   A `delete` or `move` of a deleted secret is left out and its removal sent.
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
  async check(campaign: string, page: string, edit: EditIn): Promise<Checked> {
    const room = this.#d.rooms.get(campaign, page);
    if (room === null) return { ok: false, gone: true };
    const refused = this.#documents(room, edit);
    if (refused !== null) return { ok: false, refused };
    const removed = [...edit.delete, ...edit.move.map((m) => m.id)].filter((id) => room.deleted.has(id));
    const ticket: Ticket = { room, edit, clock: new ApplyClock(this.#d.clockMs ?? APPLY_CPU_MS), scratches: new Map(), json: new Map(), count: editCount(), at: new Map() };
    const answer = this.#made(ticket);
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

  /** Throws a ticket away with its scratches, as for an edit refused after `check()`. */
  drop(ticket: number): void {
    const held = this.#tickets.get(ticket);
    if (held === undefined) return;
    this.#tickets.delete(ticket);
    destroy(held);
  }

  /** Step 1's reading of the page's documents, nothing applied. */
  #documents(room: Room, edit: EditIn): Refusal | null {
    for (const a of edit.add) {
      if (room.deleted.has(a.id)) return { why: "gone", doc: a.id };
      if (room.secrets.has(a.id)) return edit.reads.has(a.id) ? { why: "stale", waiting: true } : { why: "gone", doc: a.id };
    }
    const adding = new Set(edit.add.map((a) => a.id));
    for (const p of edit.parts) {
      if (adding.has(p.doc)) return { why: "invalid" };
      const held = docOf(room, p.doc);
      if (held === undefined) return room.deleted.has(p.doc) ? { why: "stale" } : { why: "gone", doc: p.doc };
      if (held.history !== p.history) return { why: "stale" };
    }
    for (const id of [...edit.delete, ...edit.move.map((m) => m.id)]) if (!room.secrets.has(id) && !room.deleted.has(id)) return { why: "gone", doc: id };
    return null;
  }

  /** Steps 2 to 5 of the check, into the ticket's scratches: null, the refusal, or the document to build again. */
  #made(t: Ticket): Refusal | string | null {
    const { room, edit, clock } = t;
    // The preflight stops at no count here: the workspace it bounds comes with the room's budgets (part D).
    const limit = Number.MAX_SAFE_INTEGER;
    for (const bytes of [...(edit.copy?.base.values() ?? []), ...(edit.copy?.own.values() ?? []), ...edit.own.values()]) if (!countSnapshot(bytes, limit).ok) return { why: "invalid" };
    for (const p of edit.parts) {
      const held = docOf(room, p.doc)!;
      const counted = countUpdate(p.update, limit);
      if (!counted.ok) return { why: "invalid" };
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
      if (!countUpdate(a.state, limit).ok) return { why: "invalid" };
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
      const converted = convertPart(scratch, clock);
      if (converted === null) return { why: "invalid" };
      const weighed = weighPart(converted.json, doc === "body", null, t.count, clock);
      if (weighed !== null) return weighed.why === "too_big" ? { why: "too_big", part: weighed.part } : { why: weighed.why };
      t.json.set(doc, converted.json);
    }
    return null;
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

/** Whether a `move` names the anchor the room holds for that secret already. */
function sameAnchor(room: Room, id: string, anchor: Uint8Array): boolean {
  const held = room.secrets.get(id)?.anchor;
  return held !== undefined && Buffer.from(held).equals(Buffer.from(anchor));
}
