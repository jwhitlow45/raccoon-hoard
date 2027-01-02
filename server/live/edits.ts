import { BUSY_RETRY_S, CLOSE } from "#shared/live/limits.ts";
import type { EditMessage, EditPieceMessage, UpdateMessage } from "#shared/live/messages.ts";
import { type Allowances, EditGate, type Clock } from "./budgets.ts";
import type { ChangedPart, CorrectionPlan, PageHandles } from "./corrections.ts";
import { CpuMeter } from "./conflicts.ts";
import { deliverPage, type OverloadLog, type SendBuffers } from "./deliver.ts";
import { PoolBusy } from "../db.ts";
import type { Checked, EditDoor, EditIn, Refusal } from "./door.ts";
import { EditJoin, type JoinBytes } from "./editFrames.ts";
import type { LivePages, PageSocket, Subscription } from "./pages.ts";
import { countFor, docOf, type Room, type Rooms } from "./rooms.ts";

/*
 * The edit's wiring (docs/design/m5-coediting.md, sections 5.5 and 5.6, Appendix L): an `edit` read off the socket,
 * whole or joined from its pieces, is checked against its subscription, the edit rates and its account's allowance,
 * queued on the campaign's executor as a task of its account, taken through the edit door, relayed to every socket
 * holding a document it changed, each numbered for its subscription, and answered.
 *
 * No edit overtakes one that was told to wait. The first `busy` to a subscription raises its mode number, which the
 * answer carries, and every later edit under an older number answers `busy` too, with the same number and wait,
 * applying nothing, as does an edit queued behind it whose turn comes. The tab sends again what waits, oldest first,
 * under the new number. An edit under a number older than the subscription's last change of mode crossed that change
 * and answers `read_only`. Every refusal but `busy` drops the subscription's later edits, unanswered, until its tab
 * opens the page again.
 *
 * Each edit's work on the thread is its synchronous stretches, read on one meter across the door's calls, and its
 * account's allowance takes that, accepted or refused. On its own socket the sender's relay goes before its
 * `accepted`, and any `stored` of it after both.
 */

/** The seconds an edit past the edit rates asks its tab to wait. */
export const EDIT_RATE_RETRY_S = 1;

/** An edit's changed parts, the page's handles and the link targets it names, which its corrections read under its sender's scope. */
export type PlanAsk = { campaign: string; page: string; account: string; owner: string | null; changed: readonly ChangedPart[]; links: Readonly<Record<string, string>>; handles: PageHandles };

/** The corrections of each part, and the time of the edit's task by the database, `clock_timestamp()`, which the room's store moves the page's time toward. */
export type Planned = { plans: Map<string, CorrectionPlan>; at: string } | "invalid";

export type LiveEditsDeps = {
  rooms: Rooms;
  door: EditDoor;
  pages: LivePages;
  /** The campaign's sockets open and not closing. */
  socketsOf: (campaign: string) => readonly PageSocket[];
  plan: (ask: PlanAsk) => Promise<Planned>;
  allowances: Allowances;
  joins: JoinBytes;
  buffers: SendBuffers;
  log: OverloadLog & { warn(fields: Record<string, unknown>, msg: string): void };
  close: (s: PageSocket, code: number, reason: string) => void;
  /** Ends a socket that goes on past three times a rate, logged `4008`. */
  abuse: (s: PageSocket, rate: "edits") => void;
  now: Clock;
};

/** A socket's edit rates, its join of an edit in pieces, and how many of its edits were accepted, for its close's line. */
type SocketEdits = { gate: EditGate; join: EditJoin; accepted: number; waiting: Waiting[] };

/**
 * An edit of the socket's on its way to its task, in the order they came, which owns a joined edit's bytes until its task
 * starts or the edit goes: one place gives them back, whichever way the edit ends.
 */
type Waiting = { readonly msg: EditMessage; readonly release: () => void };

/**
 * An edit the room does not take yet, which closes its socket `4003` as every edit did before, and answers nothing a tab
 * would send again: one the room stores before it takes it, a secret action, an `add` or a change of the body's
 * top-level blocks, and one that adds or renews a handle, which the room keeps until its store writes it. Both come with
 * the stores before relays.
 */
function notTakenYet(first: boolean, edit: EditMessage, plans: ReadonlyMap<string, CorrectionPlan>): boolean {
  return first || Object.keys(edit.links ?? {}).length > 0 || [...plans.values()].some((plan) => (plan.renew?.size ?? 0) > 0);
}

export class LiveEdits {
  readonly #d: LiveEditsDeps;
  readonly #sockets = new WeakMap<PageSocket, SocketEdits>();
  /** Each account's edit rates, across its sockets and campaigns. */
  readonly #accounts = new Map<string, EditGate>();
  /** Each tab's number in a room, 1 or more, since 0 names the room's own relays (`GuardRecords`). */
  readonly #tabs = new WeakMap<Room, Map<string, number>>();

  constructor(deps: LiveEditsDeps) {
    this.#d = deps;
  }

  /** An `edit` off the socket, whole or a piece, parsed, with its frame's bytes. */
  receive(s: PageSocket, msg: EditMessage | EditPieceMessage, bytes: number): void {
    const mine = this.#of(s);
    if ("piece" in msg) {
      this.#piece(s, mine, msg);
      return;
    }
    if (mine.join.open) {
      this.#d.close(s, CLOSE.violation, "edit pieces interleaved");
      return;
    }
    this.#arrived(s, msg, bytes, bytes, null);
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
    if (mine === undefined) this.#sockets.set(s, (mine = { gate: new EditGate(this.#d.now()), join: new EditJoin(s.account, this.#d.joins), accepted: 0, waiting: [] }));
    return mine;
  }

  #piece(s: PageSocket, mine: SocketEdits, msg: EditPieceMessage): void {
    const read = mine.join.piece(msg);
    if ("violation" in read) {
      this.#d.close(s, CLOSE.violation, read.violation);
      return;
    }
    if ("first" in read) {
      // The first piece meets its subscription at once, so nothing more of an edit it refuses is kept.
      if (this.#admitted(s, read.first.page, read.first.n, read.first.m) === null) mine.join.refuse();
      return;
    }
    if ("busy" in read) {
      const sub = this.#admitted(s, read.busy.page, read.busy.n, msg.m);
      if (sub !== null) this.#busy(s, sub, read.busy.n, BUSY_RETRY_S);
      return;
    }
    // A joined edit counts against the joins until its task runs, never against the waiting input.
    if ("joined" in read) this.#arrived(s, read.joined.edit, read.joined.bytes, 0, read.joined.release);
  }

  /**
   * The subscription an edit on `page` under mode number `m` goes to, or null once its answer is given: none for a page
   * the socket no longer holds, whose `closed` the tab has, `4003` for a preview's, for an edit under a number never
   * given and for one its viewer may never write that knew it, none after a refusal dropped its later edits,
   * `read_only` for an edit that crossed a change of mode and for one read-only for a while, as in the trash, and
   * `busy` for an edit under a number a `busy` raised past.
   */
  #admitted(s: PageSocket, page: string, n: number, m: number): Subscription | null {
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
    if (sub.edits.dropping) return null;
    if (sub.mode !== "edit" || m < sub.edits.modeM) {
      this.#refused(s, edited, n, { why: "read_only" });
      return null;
    }
    if (m < sub.edits.m) {
      this.#waits(s, edited, n);
      return null;
    }
    return edited;
  }

  /**
   * An edit whole, of `bytes`: its subscription, the edit rates and its account's allowance, then its task, which waits
   * as `waiting` bytes of input. `release` gives back a joined edit's bytes, once, as its task starts or the edit goes.
   */
  #arrived(s: PageSocket, msg: EditMessage, bytes: number, waiting: number, release: (() => void) | null): void {
    const mine = this.#of(s);
    const entry: Waiting = { msg, release: release ?? (() => undefined) };
    mine.waiting.push(entry);
    const sub = this.#admitted(s, msg.page, msg.n, msg.m);
    if (sub === null || !this.#queued(s, mine, sub, entry, bytes, waiting)) this.#off(mine, entry);
  }

  /** Whether the edit's task was queued, past the edit rates and the allowance, else what its answer was. */
  #queued(s: PageSocket, mine: SocketEdits, sub: Subscription, entry: Waiting, bytes: number, waiting: number): boolean {
    const { msg } = entry;
    const now = this.#d.now();
    let account = this.#accounts.get(s.account);
    if (account === undefined) this.#accounts.set(s.account, (account = new EditGate(now)));
    const bySocket = mine.gate.accept(now, bytes);
    const byAccount = account.accept(now, bytes);
    if (bySocket === "abuse" || byAccount === "abuse") {
      this.#d.abuse(s, "edits");
      return false;
    }
    if (bySocket === "drop" || byAccount === "drop") {
      this.#busy(s, sub, msg.n, EDIT_RATE_RETRY_S);
      return false;
    }
    // An account past its allowance is refused before anything is queued, so its waiting tasks never fill.
    if (this.#d.allowances.left(s.account) < 0) {
      this.#busy(s, sub, msg.n, this.#d.allowances.retry(s.account));
      return false;
    }
    const queued = this.#d.pages.task(s, waiting, async () => {
      if (this.#off(mine, entry)) await this.#run(s, sub, msg);
    });
    if (!queued) this.#busy(s, sub, msg.n, BUSY_RETRY_S);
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
    if (this.#admitted(s, msg.page, msg.n, msg.m) === null) return;
    if (this.#d.allowances.left(s.account) < 0) {
      this.#busy(s, sub, msg.n, this.#d.allowances.retry(s.account));
      return;
    }
    const room = this.#d.rooms.get(s.campaign, msg.page);
    // An edit-mode subscription holds its room, and one whose room went is ended with it.
    if (room === null) return;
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
      if ("refused" in checked) this.#refused(s, sub, msg.n, checked.refused);
      // A room's state past its bound or its clock: the tab sends its changes again as a copy's edit once the room builds
      // that document again from its JSON.
      else if ("rebuild" in checked) this.#refused(s, sub, msg.n, { why: "stale", waiting: true });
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
    let planned: Planned;
    try {
      planned = await this.#d.plan({ campaign, page, account: s.account, owner: room.owner, changed: checked.changed, links: msg.links ?? {}, handles: { order: checked.order, unchanged: checked.unchanged, unstored: room.handles } });
    } catch (err) {
      // No free connection is the server's to answer, as for an open: the tab sends the edit again after the wait.
      if (!(err instanceof PoolBusy)) throw err;
      this.#busy(s, sub, msg.n, BUSY_RETRY_S);
      return;
    }
    if (s.closing || this.#d.rooms.get(campaign, page) !== room) return;
    if (planned === "invalid") {
      this.#refused(s, sub, msg.n, { why: "invalid" });
      return;
    }
    // Any edit that asks the readers' question is a secret action, which `notTakenYet()` holds back, so every secret
    // reads alike until the readers' read comes with the stores before relays.
    const alike = new Map([...room.secrets.keys(), ...(msg.secrets?.add ?? []).map((a) => a.id)].map((id) => [id, "alike"] as const));
    const finished = await meter.run(() => door.finish(checked.ticket, { plans: planned.plans, readers: alike }));
    if (!finished.ok) {
      // A `rebuild` beside the refusal names a document for the room to build again, which is the wiring's alone: the
      // sender may not read it, and hears the waiting `stale`.
      if ("refused" in finished) this.#refused(s, sub, msg.n, finished.refused);
      return;
    }
    if (notTakenYet(finished.first, msg, planned.plans)) {
      this.#d.close(s, CLOSE.violation, "edit the room does not take yet");
      return;
    }
    const docs = [...new Set([...checked.changed.map((c) => c.doc), ...planned.plans.keys()])];
    const before = new Map(docs.map((doc) => [doc, changesOf(room, doc)] as const));
    // The door never sees the links: one that gives a handle a target the room does not hold is news all the same,
    // relayed and never answered `stored`.
    const nothing = finished.nothing && Object.entries(msg.links ?? {}).every(([handle, target]) => room.handles.get(handle)?.target === target);
    const relayed = nothing ? [] : this.#holders(room, docs);
    // Each writer's number for this relay, or for an edit that changes nothing its last number, as of which the room marks.
    const numbers = nothing ? this.#holders(room, null).filter((h) => h.sub.mode === "edit").map((h) => [h.sub.edits.key, h.sub.edits.no] as const) : relayed.filter((h) => h.sub.mode === "edit").map((h) => [h.sub.edits.key, h.sub.edits.no + 1] as const);
    const taken = await meter.run(() => door.take(checked.ticket, numbers));
    if (!taken.ok) {
      if ("refused" in taken) this.#refused(s, sub, msg.n, taken.refused);
      return;
    }
    const emitted = new Map(taken.emitted.map((e) => [e.doc, e.updates] as const));
    const changedDocs = new Map([...emitted.keys()].map((doc) => [doc, { urgent: Object.keys(msg.links ?? {}).length > 0, moved: (msg.secrets?.move ?? []).some((mv) => mv.id === doc) }] as const));
    for (const mv of taken.moved) if (!changedDocs.has(mv.id)) changedDocs.set(mv.id, { urgent: false, moved: true });
    if (!this.#d.rooms.accepted(room, { account: s.account, tab: s.tab!, n: msg.n, at: planned.at, docs: changedDocs })) return;
    for (const h of relayed) {
      const parts = docs.flatMap((doc) => (readsAs(h.sub, room, doc) ? (emitted.get(doc) ?? []).map((u) => ({ doc, update: Buffer.from(u).toString("base64") })) : []));
      const update: UpdateMessage = { t: "update", page, no: ++h.sub.edits.no, parts };
      const unseen = Object.fromEntries([...finished.unseen].filter(([doc]) => readsAs(h.sub, room, doc)).map(([doc, ds]) => [doc, Buffer.from(ds).toString("base64")]));
      if (Object.keys(unseen).length > 0) update.unseen = unseen;
      if (h.s === s) update.edits = [msg.n];
      if (h.s === s && (finished.removed.handles.length > 0 || finished.removed.images.length > 0)) update.removed = finished.removed;
      deliverPage(h.s, update, this.#d.buffers, this.#d.log);
      // Each document's count it was brought up to moves with the relay, only from the count right before it.
      for (const doc of docs) {
        const held = docOf(room, doc);
        const count = held === undefined ? null : countFor(held);
        const at = h.sub.sent.get(doc);
        if (count !== null && at?.of === count && at.changes === before.get(doc)) h.sub.sent.set(doc, { of: count, changes: count.changes });
      }
    }
    if (s.closing || s.pages.get(page) !== sub) return;
    const blocks = Object.fromEntries([...finished.blocks].filter(([doc]) => readsAs(sub, room, doc)));
    const stored = nothing && !docs.some((doc) => this.#d.rooms.unstoredOf(room).has(doc));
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

  /** The tab's number in the room, given at its first edit there. */
  #tabOf(room: Room, s: PageSocket): number {
    let tabs = this.#tabs.get(room);
    if (tabs === undefined) this.#tabs.set(room, (tabs = new Map()));
    const key = `${s.account} ${s.tab ?? s.id}`;
    let n = tabs.get(key);
    if (n === undefined) tabs.set(key, (n = tabs.size + 1));
    return n;
  }

  /** Each subscription on the room's page that holds one of `docs` as the room holds it, or every subscription there for null. */
  #holders(room: Room, docs: readonly string[] | null): Array<{ s: PageSocket; sub: Subscription }> {
    const out: Array<{ s: PageSocket; sub: Subscription }> = [];
    for (const x of this.#d.socketsOf(room.campaign)) {
      const sub = x.pages.get(room.page);
      if (x.closing || sub === undefined) continue;
      if (docs === null || docs.some((doc) => readsAs(sub, room, doc))) out.push({ s: x, sub });
    }
    return out;
  }

  /** Answers `busy` to an edit under the subscription's mode number, raising the number, so no later edit overtakes this one. */
  #busy(s: PageSocket, sub: Subscription, n: number, retry: number): void {
    if (s.closing || s.pages.get(sub.page) !== sub) return;
    sub.edits.m = ++s.modes;
    sub.edits.retry = retry;
    this.#waits(s, sub, n);
  }

  /** Answers `busy` with the subscription's mode number and the wait of the `busy` that raised it, as to every edit under an older one. */
  #waits(s: PageSocket, sub: Subscription, n: number): void {
    deliverPage(s, { t: "refused", page: sub.page, n, why: "busy", retry: sub.edits.retry, m: sub.edits.m }, this.#d.buffers, this.#d.log);
  }

  /** Answers a refusal: `busy` as `#busy()` does, any other one dropping the subscription's later edits until its tab opens the page again. */
  #refused(s: PageSocket, sub: Subscription, n: number, refusal: Refusal): void {
    if (refusal.why === "busy") {
      this.#busy(s, sub, n, refusal.retry);
      return;
    }
    if (s.closing || s.pages.get(sub.page) !== sub) return;
    sub.edits.dropping = true;
    deliverPage(s, { t: "refused", page: sub.page, n, ...refusal }, this.#d.buffers, this.#d.log);
  }
}

/** Whether the subscription holds `doc` under the history the room holds it as, and reads it. */
function readsAs(sub: Subscription, room: Room, doc: string): boolean {
  const held = docOf(room, doc);
  return held !== undefined && sub.docs.get(doc) === held.history && (doc === "body" || sub.secrets.includes(doc));
}

/** The changes of a room document's count now, null where it has none. */
function changesOf(room: Room, doc: string): number | null {
  const held = docOf(room, doc);
  const count = held === undefined ? null : countFor(held);
  return count === null ? null : count.changes;
}
