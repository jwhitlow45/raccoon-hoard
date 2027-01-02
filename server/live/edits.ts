import { BUSY_RETRY_S, CLOSE } from "#shared/live/limits.ts";
import type { EditMessage, EditPieceMessage } from "#shared/live/messages.ts";
import { type Allowances, EditGate, type Clock, type Verdict } from "./budgets.ts";
import type { ChangedPart, CorrectionPlan, PageHandles } from "./corrections.ts";
import { ApplyClock, ApplyPastClock, CpuMeter } from "./conflicts.ts";
import { deliverPage, type OverloadLog, type SendBuffers } from "./deliver.ts";
import { PoolBusy } from "../db.ts";
import type { Checked, EditDoor, EditIn, Refusal } from "./door.ts";
import { EditJoin, type GaveWay, type JoinBytes, type PieceRead } from "./editFrames.ts";
import { holdsAsRoom, type LivePages, type PageSocket, type Subscription } from "./pages.ts";
import type { Room, Rooms } from "./rooms.ts";

/*
 * The edit's wiring (docs/design/m5-coediting.md, sections 5.5 and 5.6, Appendix L): an `edit` read off the socket,
 * whole or joined from its pieces, is checked against its subscription, the edit rates and its account's allowance,
 * queued on the campaign's executor as a task of its account, taken through the edit door, relayed to every socket
 * holding a document it changed, each numbered for its subscription, and answered.
 *
 * No edit overtakes one that was told to wait, and none is held back by one told to wait after it. Each `busy` to a
 * subscription raises its mode number, which the answer carries, and every edit that arrives after it under an older
 * number answers `busy` too, with the same number and wait, applying nothing. A `busy` given at an edit's turn also
 * raises the number the queued edits meet at theirs, so those queued behind it answer the same, while a `busy` given
 * as an edit arrives leaves the edits queued ahead of it to go on. The tab takes every edit it sent after the one told
 * to wait under an older number for void, and sends again what waits, oldest first, under the new number. An edit
 * under a number older than the subscription's last change of mode crossed that change and answers `read_only`. Every
 * refusal but `busy` drops the subscription's later edits, unanswered, until its tab opens the page again: one given as
 * an edit arrives drops those that arrive after it, and one given at a turn those queued too.
 *
 * Each edit's work on the thread is its synchronous stretches, read on one meter across the door's calls, and its
 * account's allowance takes that, accepted or refused. On its own socket the sender's relay goes before its
 * `accepted`, and any `stored` of it after both.
 */

/** The seconds an edit past the edit rate's count asks its tab to wait. An edit past the byte rate waits until it fits. */
export const EDIT_RATE_RETRY_S = 1;

/**
 * An edit's changed parts, the page's handles and the link targets it names, which its corrections read under its
 * sender's scope, on `clock`, the planning's own, which the wiring makes and reads on every way out (SOCKET-ASTRA-03).
 */
export type PlanAsk = { campaign: string; page: string; account: string; owner: string | null; changed: readonly ChangedPart[]; links: Readonly<Record<string, string>>; handles: PageHandles; clock: ApplyClock };

/** The corrections of each part and the time of the edit's task by the database, `clock_timestamp()`, which the room's store moves the page's time toward. */
export type Planned = { plans: Map<string, CorrectionPlan>; at: string } | "invalid";

export type LiveEditsDeps = {
  rooms: Rooms;
  door: EditDoor;
  pages: LivePages;
  plan: (ask: PlanAsk) => Promise<Planned>;
  allowances: Allowances;
  joins: JoinBytes;
  buffers: SendBuffers;
  log: OverloadLog;
  close: (s: PageSocket, code: number, reason: string) => void;
  /** Ends a socket that goes on past three times a rate, logged `4008`. */
  abuse: (s: PageSocket) => void;
  now: Clock;
};

/**
 * Where an edit's answer is given: as the edit arrives, before its task is queued, or at its turn, in its task. A
 * subscription's numbers and its dropping are kept for each apart (`SubscriptionEdits`).
 */
type When = "arrival" | "turn";

/**
 * A socket's edit rates, its join of an edit in pieces, how many of its edits were accepted, for its close's line, and
 * its tab's number in each room it edited, which goes with the socket (FABLE-11).
 */
type SocketEdits = { gate: EditGate; join: EditJoin; accepted: number; waiting: Waiting[]; tabs: WeakMap<Room, number> };

/**
 * An edit of the socket's on its way to its task, in the order they came, which owns a joined edit's bytes until its task
 * starts or the edit goes: one place gives them back, whichever way the edit ends.
 */
type Waiting = { readonly msg: EditMessage; readonly release: () => void };

/** The verdict that says the most of two. */
function worst(a: Verdict, b: Verdict): Verdict {
  return a === "abuse" || b === "abuse" ? "abuse" : a === "drop" || b === "drop" ? "drop" : "ok";
}

/**
 * An edit the room does not take yet, which closes its socket `4003` as every edit did before, and answers nothing a tab
 * would send again: one the room stores before it takes it, a secret action, an `add` or a change of the body's
 * top-level blocks, one that adds or renews a handle, which the room keeps until its store writes it, and one that moves
 * a secret, whose anchor and order no relay carries yet. All come with the stores before relays.
 */
function notTakenYet(first: boolean, edit: EditMessage, plans: ReadonlyMap<string, CorrectionPlan>): boolean {
  return first || (edit.secrets?.move?.length ?? 0) > 0 || Object.keys(edit.links ?? {}).length > 0 || [...plans.values()].some((plan) => (plan.renew?.size ?? 0) > 0);
}

export class LiveEdits {
  readonly #d: LiveEditsDeps;
  readonly #sockets = new WeakMap<PageSocket, SocketEdits>();
  /** Each account's edit rates, across its sockets and campaigns, while they owe anything. */
  readonly #accounts = new Map<string, EditGate>();
  /**
   * Each room's last tab number drawn, 1 or more, since 0 names the room's own relays (`GuardRecords`). A number is
   * never drawn twice in a room, since its records still name numbers of sockets that went.
   */
  readonly #tabsDrawn = new WeakMap<Room, number>();

  constructor(deps: LiveEditsDeps) {
    this.#d = deps;
  }

  /** An `edit` off the socket, whole or a piece, parsed, with its frame's bytes. */
  receive(s: PageSocket, msg: EditMessage | EditPieceMessage, bytes: number): void {
    const mine = this.#of(s);
    if ("piece" in msg) {
      this.#piece(s, mine, msg, bytes);
      return;
    }
    if (mine.join.open) {
      this.#d.close(s, CLOSE.violation, "edit pieces interleaved");
      return;
    }
    this.#arrived(s, msg, bytes, bytes, null, false);
  }

  /** The socket closed: its join and its waiting edits give back what they hold. Answers how many of its edits were accepted. */
  detach(s: PageSocket): number {
    const mine = this.#sockets.get(s);
    if (mine === undefined) return 0;
    mine.join.abandon();
    for (const w of mine.waiting.splice(0)) w.release();
    return mine.accepted;
  }

  #of(s: PageSocket): SocketEdits {
    let mine = this.#sockets.get(s);
    if (mine === undefined) {
      const join = new EditJoin(s.account, this.#d.joins, { now: this.#d.now, gaveWay: (gone) => this.#gaveWay(s, gone), admits: (first) => this.#admitsFirst(s, first) });
      this.#sockets.set(s, (mine = { gate: new EditGate(this.#d.now()), join, accepted: 0, waiting: [], tabs: new WeakMap() }));
    }
    return mine;
  }

  /** A join of the socket gave way to another's piece: its edit answers `busy` as it would at arrival. */
  #gaveWay(s: PageSocket, gone: GaveWay): void {
    const sub = this.#admitted(s, gone.page, gone.n, gone.m, "arrival");
    if (sub !== null) this.#busy(s, sub, gone.n, BUSY_RETRY_S, "arrival");
  }

  /**
   * Whether a first piece's subscription admits its edit, asked before the join takes any of its bytes: its mode, then
   * the history of each document it names that the subscription holds (Appendix L step 1), then the account's
   * allowance, so an account past it keeps nothing of an edit and none of it is parsed on its time (OPUS-5). An edit it
   * refuses is answered as it arrives.
   */
  #admitsFirst(s: PageSocket, msg: EditPieceMessage): boolean {
    const sub = this.#admitted(s, msg.page, msg.n, msg.m, "arrival");
    if (sub === null) return false;
    if (Object.entries(msg.histories ?? {}).some(([doc, history]) => sub.docs.has(doc) && sub.docs.get(doc) !== history)) {
      this.#refused(s, sub, msg.n, { why: "stale" }, "arrival");
      return false;
    }
    if (this.#d.allowances.left(s.account) < 0) {
      this.#busy(s, sub, msg.n, this.#d.allowances.retry(s.account), "arrival");
      return false;
    }
    return true;
  }

  #piece(s: PageSocket, mine: SocketEdits, msg: EditPieceMessage, bytes: number): void {
    // A piece's bytes count toward abuse as it comes, so a join that drips in counts as the bytes arrive, and its joined
    // edit's bytes take the byte rate's bucket alone (OPUS-5).
    const now = this.#d.now();
    if (worst(mine.gate.pieceBytes(now, bytes), this.#accountGate(s.account, now).pieceBytes(now, bytes)) === "abuse") {
      this.#d.abuse(s);
      return;
    }
    // The join's work, the last piece's parse above all, is the account's whether it joins an edit or not. A first
    // piece meets its subscription in it, at once, so nothing more of an edit it refuses is kept.
    const meter = new CpuMeter();
    let read: PieceRead;
    try {
      read = meter.run(() => mine.join.piece(msg));
    } finally {
      this.#d.allowances.charge(s.account, meter.used);
    }
    if ("violation" in read) {
      this.#d.close(s, CLOSE.violation, read.violation);
      return;
    }
    if ("busy" in read) {
      const sub = this.#admitted(s, msg.page, msg.n, msg.m, "arrival");
      if (sub !== null) this.#busy(s, sub, msg.n, BUSY_RETRY_S, "arrival");
      return;
    }
    // A joined edit counts against the joins until its task runs, never against the waiting input.
    if ("joined" in read) this.#arrived(s, read.joined.edit, read.joined.bytes, 0, read.joined.release, true);
  }

  /**
   * The subscription an edit on `page` under mode number `m` goes to, read `when` it is, or null once its answer is
   * given: none for a page the socket no longer holds, whose `closed` the tab has, `4003` for a preview's, for an edit
   * under a number never given and for one its viewer may never write that knew it, none after a refusal dropped its
   * later edits, `read_only` for an edit that crossed a change of mode and for one read-only for a while, as in the
   * trash, and `busy` for an edit under a number a `busy` raised past.
   */
  #admitted(s: PageSocket, page: string, n: number, m: number, when: When): Subscription | null {
    const sub = s.pages.get(page);
    if (s.closing || sub === undefined) return null;
    const edited = sub;
    if (sub.preview !== null) {
      this.#d.close(s, CLOSE.violation, "edit on a preview");
      return null;
    }
    if (m > sub.edits.m) {
      this.#d.close(s, CLOSE.violation, "edit under a mode number never given");
      return null;
    }
    if (m >= sub.edits.modeM && sub.mode === "read" && sub.why === "role") {
      this.#d.close(s, CLOSE.violation, "edit on a page its viewer may never write");
      return null;
    }
    if (sub.edits.dropping === "all" || (when === "arrival" && sub.edits.dropping === "later")) return null;
    if (sub.mode !== "edit" || m < sub.edits.modeM) {
      this.#refused(s, edited, n, { why: "read_only" }, when);
      return null;
    }
    if (m < (when === "arrival" ? sub.edits.m : sub.edits.turnM)) {
      this.#waits(s, edited, n, when);
      return null;
    }
    return edited;
  }

  /**
   * An edit whole, of `bytes`: its subscription, the edit rates and its account's allowance, then its task, which waits
   * as `waiting` bytes of input. `release` gives back a joined edit's bytes, once, as its task starts or the edit goes.
   * A `joined` edit's pieces counted its bytes toward abuse as they came.
   */
  #arrived(s: PageSocket, msg: EditMessage, bytes: number, waiting: number, release: (() => void) | null, joined: boolean): void {
    const mine = this.#of(s);
    const entry: Waiting = { msg, release: release ?? (() => undefined) };
    mine.waiting.push(entry);
    // Every edit's bytes count against both byte rates before its subscription is asked, so edits under an older number,
    // which only answer `busy`, still count toward abuse (SOCKET-ASTRA-02). Its count waits for its subscription: a
    // tab sends again, about once a second, every edit a `busy` voided, and counting those would cut an honest tab
    // that typed through a stall, while each costs a frame, which the frame rate counts (OPUS-13).
    const sized = this.#sized(s, mine, bytes, joined);
    if (sized === "abuse") {
      this.#d.abuse(s);
      this.#off(mine, entry);
      return;
    }
    const sub = this.#admitted(s, msg.page, msg.n, msg.m, "arrival");
    if (sub === null || !this.#queued(s, mine, sub, entry, sized, waiting)) this.#off(mine, entry);
  }

  /**
   * The account's edit rates, made at its first edit since they were as new. Making one sweeps every gate that owes
   * nothing, its buckets full, nothing counted in the second under way and no streak running, so the map holds only
   * accounts that edited lately, and a gate that comes back new forgets nothing it would have held (OPUS-8, FABLE-11).
   */
  #accountGate(account: string, now: number): EditGate {
    let gate = this.#accounts.get(account);
    if (gate !== undefined) return gate;
    for (const [other, idle] of [...this.#accounts]) if (idle.idle(now)) this.#accounts.delete(other);
    this.#accounts.set(account, (gate = new EditGate(now)));
    return gate;
  }

  /** How many accounts' edit rates are kept. */
  get accountGates(): number {
    return this.#accounts.size;
  }

  /** An edit's bytes against the socket's and the account's byte rates: `ok`, `abuse`, or the whole seconds until both hold it. */
  #sized(s: PageSocket, mine: SocketEdits, bytes: number, joined: boolean): "ok" | "abuse" | { retry: number } {
    const now = this.#d.now();
    const account = this.#accountGate(s.account, now);
    const verdict = joined ? worst(mine.gate.joinedBytes(now, bytes), account.joinedBytes(now, bytes)) : worst(mine.gate.bytes(now, bytes), account.bytes(now, bytes));
    if (verdict !== "drop") return verdict;
    return { retry: Math.max(1, Math.ceil(Math.max(mine.gate.bytesUntil(now, bytes), account.bytesUntil(now, bytes)) / 1000)) };
  }

  /** Whether the edit's task was queued, past the edit rates and the allowance, else what its answer was. */
  #queued(s: PageSocket, mine: SocketEdits, sub: Subscription, entry: Waiting, sized: "ok" | { retry: number }, waiting: number): boolean {
    const { msg } = entry;
    if (sized !== "ok") {
      this.#busy(s, sub, msg.n, sized.retry, "arrival");
      return false;
    }
    const now = this.#d.now();
    const counted = worst(mine.gate.edit(now), this.#accountGate(s.account, now).edit(now));
    if (counted === "abuse") {
      this.#d.abuse(s);
      return false;
    }
    if (counted === "drop") {
      this.#busy(s, sub, msg.n, EDIT_RATE_RETRY_S, "arrival");
      return false;
    }
    // An account past its allowance is refused before anything is queued, so its waiting tasks never fill.
    if (this.#d.allowances.left(s.account) < 0) {
      this.#busy(s, sub, msg.n, this.#d.allowances.retry(s.account), "arrival");
      return false;
    }
    const queued =
      this.#d.pages.task(s, waiting, async () => {
        if (this.#off(mine, entry)) await this.#run(s, sub, msg);
      }) !== null;
    if (!queued) this.#busy(s, sub, msg.n, BUSY_RETRY_S, "arrival");
    return queued;
  }

  /** Takes a waiting edit off its socket's list and gives back its bytes, answering whether it was still there. */
  #off(mine: SocketEdits, entry: Waiting): boolean {
    const at = mine.waiting.indexOf(entry);
    if (at < 0) return false;
    mine.waiting.splice(at, 1);
    entry.release();
    return true;
  }

  /** The edit's task: its subscription and its account's allowance read again, then the door. */
  async #run(s: PageSocket, sub: Subscription, msg: EditMessage): Promise<void> {
    if (s.closing || s.pages.get(msg.page) !== sub) return;
    if (this.#admitted(s, msg.page, msg.n, msg.m, "turn") === null) return;
    // A stamp names a relay the tab applied, so one past the last relay its subscription was sent names none, read here
    // at the edit's turn, where no relay moves the number.
    if (msg.seen !== undefined && msg.seen > sub.edits.no) {
      this.#d.close(s, CLOSE.violation, "edit past the relays it was sent");
      return;
    }
    if (this.#d.allowances.left(s.account) < 0) {
      this.#busy(s, sub, msg.n, this.#d.allowances.retry(s.account), "turn");
      return;
    }
    let room = this.#d.rooms.get(s.campaign, msg.page);
    // A room that unloaded idle leaves its writers' subscriptions, so the edit loads it again in its own task, as an
    // open does, and a load refused now answers `busy` at the edit's turn (section 5.8).
    if (room === null) {
      const loaded = await this.#d.pages.roomForEdit(s, sub);
      if (loaded === null) return;
      if (loaded === "busy") {
        this.#busy(s, sub, msg.n, BUSY_RETRY_S, "turn");
        return;
      }
      if (loaded === "read_only") {
        this.#refused(s, sub, msg.n, { why: "read_only" }, "turn");
        return;
      }
      room = loaded;
      // The load read the viewer's access again, which can change the subscription's mode.
      if (this.#admitted(s, msg.page, msg.n, msg.m, "turn") === null) return;
    }
    const meter = new CpuMeter();
    try {
      await this.#door(s, sub, room, msg, meter);
    } finally {
      this.#d.allowances.charge(s.account, meter.used);
    }
  }

  async #door(s: PageSocket, sub: Subscription, room: Room, msg: EditMessage, meter: CpuMeter): Promise<void> {
    const { door } = this.#d;
    const { campaign, page } = room;
    const checked = await meter.run(() => door.check(campaign, page, this.#editIn(s, sub, room, msg)));
    if (!checked.ok) {
      if ("refused" in checked) this.#refused(s, sub, msg.n, checked.refused, "turn");
      // A room's state past its bound or its clock: the tab opens the page again and sends its changes as a copy's edit,
      // which meets the same until the room builds that document again from its JSON, which comes with the stores before
      // relays.
      else if ("rebuild" in checked) this.#refused(s, sub, msg.n, { why: "stale", waiting: true }, "turn");
      return;
    }
    try {
      await this.#checked(s, sub, room, msg, meter, checked);
    } finally {
      // Every way out after the check passes here, so no ticket outlives its edit's task.
      door.drop(checked.ticket);
    }
  }

  /** The rest of an edit's task once the door checked it: its corrections, the door's finish and take, the relay and the answer. */
  async #checked(s: PageSocket, sub: Subscription, room: Room, msg: EditMessage, meter: CpuMeter, checked: Extract<Checked, { ok: true }>): Promise<void> {
    const { door } = this.#d;
    const { campaign, page } = room;
    // The planning's stretches are the edit's work too, which its account's allowance takes however the planning ends.
    const clock = new ApplyClock();
    let planned: Planned;
    try {
      planned = await this.#d.plan({ campaign, page, account: s.account, owner: room.owner, changed: checked.changed, links: msg.links ?? {}, handles: { order: checked.order, unchanged: checked.unchanged, unstored: room.handles }, clock });
    } catch (err) {
      // A planning past its clock reads more of the edit than the edit's bounds let an honest one reach, as `invalid`.
      if (err instanceof ApplyPastClock) planned = "invalid";
      // No free connection is the server's to answer, as for an open: the tab sends the edit again after the wait.
      else if (err instanceof PoolBusy) {
        this.#busy(s, sub, msg.n, BUSY_RETRY_S, "turn");
        return;
      } else throw err;
    } finally {
      this.#d.allowances.charge(s.account, clock.used);
    }
    if (s.closing || this.#d.rooms.get(campaign, page) !== room) return;
    if (planned === "invalid") {
      this.#refused(s, sub, msg.n, { why: "invalid" }, "turn");
      return;
    }
    // Any edit that asks the readers' question is a secret action, which `notTakenYet()` holds back, so every secret
    // reads alike until the readers' read comes with the stores before relays.
    const alike = new Map([...room.secrets.keys(), ...(msg.secrets?.add ?? []).map((a) => a.id)].map((id) => [id, "alike"] as const));
    const finished = await meter.run(() => door.finish(checked.ticket, { plans: planned.plans, readers: alike }));
    if (!finished.ok) {
      // A `rebuild` beside the refusal names a document for the room to build again, which is the wiring's alone: the
      // sender may not read it, and hears the waiting `stale`.
      if ("refused" in finished) this.#refused(s, sub, msg.n, finished.refused, "turn");
      return;
    }
    if (notTakenYet(finished.first, msg, planned.plans)) {
      this.#d.close(s, CLOSE.violation, "edit the room does not take yet");
      return;
    }
    // Every document the edit names answers whether it is `stored`, and only those it changed are relayed, numbered,
    // recorded and stored, so a part that changes nothing tells no reader of its document that something moved.
    const named = [...new Set([...checked.changed.map((c) => c.doc), ...planned.plans.keys()])];
    const docs = finished.changed;
    const { pages } = this.#d;
    const before = pages.countsOf(room, docs);
    // The door never sees the links: one that gives a handle a target the room does not hold is news all the same,
    // relayed and never answered `stored`.
    const nothing = finished.nothing && Object.entries(msg.links ?? {}).every(([handle, target]) => room.handles.get(handle)?.target === target);
    // A subscription that ends while the door takes the edit keeps the number given here in the take's record, and
    // nobody asks for that number's mark once it is gone, while the relay after the take reaches only those still open.
    const numbers = pages.numbered(room, docs, nothing);
    const taken = await meter.run(() => door.take(checked.ticket, numbers.relay, numbers.writers));
    if (!taken.ok) {
      if ("refused" in taken) this.#refused(s, sub, msg.n, taken.refused, "turn");
      return;
    }
    const emitted = new Map(taken.emitted.map((e) => [e.doc, e.updates] as const));
    // New links or images store at once (section 5.8).
    const urgent = (doc: string) => Object.keys(msg.links ?? {}).length > 0 || finished.imaged.includes(doc);
    const changedDocs = new Map(docs.map((doc) => [doc, { urgent: urgent(doc), moved: (msg.secrets?.move ?? []).some((mv) => mv.id === doc) }] as const));
    for (const mv of taken.moved) if (!changedDocs.has(mv.id)) changedDocs.set(mv.id, { urgent: false, moved: true });
    if (!this.#d.rooms.accepted(room, { account: s.account, tab: s.tab!, n: msg.n, at: planned.at, docs: changedDocs })) return;
    if (!nothing) pages.relay(room, { docs, before, emitted, unseen: finished.unseen, sender: { s, n: msg.n, removed: finished.removed } });
    if (s.closing || s.pages.get(page) !== sub) return;
    const blocks = Object.fromEntries([...finished.blocks].filter(([doc]) => holdsAsRoom(sub, room, doc)));
    const stored = nothing && !named.some((doc) => this.#d.rooms.unstoredOf(room).has(doc));
    deliverPage(s, { t: "accepted", page, n: msg.n, ...(stored ? { stored: true as const } : {}), ...(Object.keys(blocks).length > 0 ? { blocks } : {}) }, this.#d.buffers, this.#d.log);
    this.#of(s).accepted++;
  }

  /** The door's reading of the edit: its fields decoded, who sent it, and the secrets its subscription reads. */
  #editIn(s: PageSocket, sub: Subscription, room: Room, msg: EditMessage): EditIn {
    const bytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
    const byDoc = (record: Readonly<Record<string, string>> | undefined) => new Map(Object.entries(record ?? {}).map(([doc, b64]) => [doc, bytes(b64)] as const));
    const by: EditIn["by"] =
      msg.seen !== undefined
        ? { live: { seen: msg.seen, last: sub.edits.no, own: byDoc(msg.own), ...(sub.edits.stream === null ? {} : { stream: sub.edits.stream }) } }
        : { copy: { rev: msg.rev!, base: byDoc(msg.base), own: byDoc(msg.own), streams: msg.streams ?? [] } };
    return {
      sub: sub.edits.key,
      from: this.#tabOf(room, s),
      by,
      typed: msg.typed === true,
      parts: msg.parts.map((p) => ({ doc: p.doc, history: p.history, update: bytes(p.update) })),
      add: (msg.secrets?.add ?? []).map((a) => ({ id: a.id, anchor: bytes(a.anchor), state: bytes(a.state) })),
      delete: msg.secrets?.delete ?? [],
      move: (msg.secrets?.move ?? []).map((mv) => ({ id: mv.id, anchor: bytes(mv.anchor) })),
      order: msg.secrets?.order ?? [],
      reads: new Set(sub.secrets),
    };
  }

  /** The socket's number in the room, drawn at its first edit there. */
  #tabOf(room: Room, s: PageSocket): number {
    const { tabs } = this.#of(s);
    let n = tabs.get(room);
    if (n === undefined) {
      n = (this.#tabsDrawn.get(room) ?? 0) + 1;
      this.#tabsDrawn.set(room, n);
      tabs.set(room, n);
    }
    return n;
  }

  /**
   * Answers `busy` to an edit under the subscription's mode number, raising the number, so no edit that arrives later
   * overtakes this one, and at a turn the number the queued edits meet at theirs too, so none queued behind it does.
   */
  #busy(s: PageSocket, sub: Subscription, n: number, retry: number, when: When): void {
    if (s.closing || s.pages.get(sub.page) !== sub) return;
    sub.edits.m = ++s.modes;
    sub.edits.retry = retry;
    if (when === "turn") {
      sub.edits.turnM = sub.edits.m;
      sub.edits.turnRetry = retry;
    }
    this.#waits(s, sub, n, when);
  }

  /**
   * Answers `busy` with the mode number an edit meets `when` it is answered, and the wait of the `busy` that raised it,
   * as to every edit under an older one. At a turn that is the number a turn's `busy` raised, never a newer one an
   * arrival raised since, since the tab takes every edit it sent after this one under an older number for void, and the
   * edits queued ahead of that arrival are still taken (OPUS-12).
   */
  #waits(s: PageSocket, sub: Subscription, n: number, when: When): void {
    const [m, retry] = when === "arrival" ? [sub.edits.m, sub.edits.retry] : [sub.edits.turnM, sub.edits.turnRetry];
    deliverPage(s, { t: "refused", page: sub.page, n, why: "busy", retry, m }, this.#d.buffers, this.#d.log);
  }

  /**
   * Answers a refusal, dropping the subscription's later edits until its tab opens the page again: at arrival those that
   * arrive after it, at a turn those queued behind it too.
   */
  #refused(s: PageSocket, sub: Subscription, n: number, refusal: Refusal, when: When): void {
    if (s.closing || s.pages.get(sub.page) !== sub) return;
    sub.edits.dropping = when === "turn" || sub.edits.dropping === "all" ? "all" : "later";
    deliverPage(s, { t: "refused", page: sub.page, n, ...refusal }, this.#d.buffers, this.#d.log);
  }
}
