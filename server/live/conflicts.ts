import * as Y from "yjs";

/*
 * A bound on Yjs's conflict loop (docs/design/m5-coediting.md, section 5.5
 * step 2, D-261225-34). An item Yjs integrates walks every item that stands
 * between its origin and its right origin and that its writer had not
 * seen, so items written at one spot without seeing each other cost the
 * square of their number: 16,000 one-letter items at one origin, 104 KB,
 * took 20 seconds to apply, inside the struct bound (EDIT-OPUS-3). A
 * document's state is applied whole in an order of its own, so a state can
 * cost far more than the edits that built it ever did.
 *
 * While `boundedApply()` runs, each item first counts the walk it is about
 * to make, by the same test Yjs uses, against one budget for the whole
 * apply, and the apply throws `ConflictsPastBound` once the budget is
 * spent. Counting at the moment of integration, on the document as it then
 * stands, follows Yjs's own order exactly, which a count made before the
 * apply cannot: an update's items walk over its own earlier ones. A
 * throw leaves the document half applied, so only documents thrown away
 * after it are applied under the bound: an edit's scratch and a load's
 * first try. A room applies what its scratch already applied, and a tab's
 * walk is the tab's own time.
 *
 * The same applies also run against a clock (D-261225-38): each item Yjs
 * integrates or deletes, and each pair of structs it joins, first looks
 * at it, and the apply throws `ApplyPastClock` once it has spent its share
 * of the thread's CPU time. The joins count since a scratch's `collect()`
 * and the end of every transaction join deleted neighbors with a splice of
 * the struct array each, which cost a collect 0.2 to 3 seconds on a 6-byte
 * edit (EDIT-FABLE-27, EDIT-OPUS-25). Several applies may share one clock,
 * which counts only the work run on it: a clock run inside another stops
 * the outer one, and nothing counts across an `await`, so a room state
 * applied on its own clock and the wait for a database answer are never
 * charged to an edit's clock (LIVE-ASTRA-17).
 * The count above stops the shapes known to be costly early and exactly,
 * the clock any shape not known yet, as every new look at Yjs's inside
 * found another (EDIT-OPUS-13 to -20). Rejected: a worker with a time
 * limit, which would copy the room's state into the worker at every edit
 * and still spend up to the limit again on the server's own thread, and a
 * measure of which edits are small enough to skip it, since one deleted
 * item of 15 bytes cost the room 5 seconds (EDIT-OPUS-19).
 */

/**
 * The items an apply may walk in Yjs's conflict loop: tens of milliseconds
 * of work at most, and far past honest writing. Five tabs that wrote 80 in
 * 100 of 40,000 changes at one spot, one of them catching up with the
 * others every thousand changes, counted at most 5,286 in one catch-up and
 * 15,991 for their whole state. Ten that wrote 90 in 100 there, one
 * catching up every 2,000 changes, counted 118,911 in one catch-up, past
 * it, a named cost: such a catch-up answers `invalid`.
 */
export const CONFLICT_STEPS = 100_000;

/**
 * The thread CPU time one apply may spend, in milliseconds: ten times the
 * largest honest document's, rounded up, since the limit follows honest
 * pages. In the image with one CPU, the Mac's load at 24 to 31, which only
 * raises the numbers, a body at its 256 KiB of JSON in 4,227 paragraphs of
 * one short word each, with a history of three tabs written up to its
 * compaction bound, 1.06 MB in 104,450 structs, applied in at most 476 ms
 * as a load's first try and 380 ms as a scratch's state. The same body in
 * 1,617 paragraphs of marked words took 188 ms, a paste of 100 KB into it
 * 18 ms, and a deletion of a third of its paragraphs 57 ms.
 * A page's other documents are secrets of at most 64 KiB, each applied on
 * its own clock.
 */
export const APPLY_CPU_MS = 5_000;

/** An apply that walked past its budget in Yjs's conflict loop. */
export class ConflictsPastBound extends Error {
  constructor() {
    super("conflicts past bound");
  }
}

/** An apply that spent more of the thread's CPU time than its clock allows. */
export class ApplyPastClock extends Error {
  constructor() {
    super("apply past its clock");
  }
}

let budget: { left: number } | null = null;

/**
 * Where the clocks read the thread's CPU time and the time that passes,
 * in milliseconds. On Linux the thread's CPU time moves in steps of one
 * scheduler tick, 4 ms at 250 Hz, as it stood at the thread's last tick
 * or switch, so a span shorter than a step mostly reads 0. The tests
 * count on readings of their own (`useReadings()`), which prove the
 * counting whatever the machine's speed or its reading's step.
 */
export type Readings = { cpu: () => number; wall: () => number };

const THREAD_READINGS: Readings = { cpu: threadMs, wall: () => performance.now() };
let readings = THREAD_READINGS;

/** The clocks read `next` in place of the thread's readings, or the thread's again for null. */
export function useReadings(next: Readings | null): void {
  readings = next ?? THREAD_READINGS;
}

/**
 * Adds up the thread's CPU time over the spans it runs and nothing between
 * them, so a wait, an `await` or another task's work in between counts
 * nowhere (LIVE-ASTRA-17). An edit's clock is one with a limit, and each
 * account's allowance of thread time charges an edit its synchronous
 * stretches read on one (LIVE-ASTRA-18).
 */
export class CpuMeter {
  #spent = 0;
  /** The thread's CPU time when the running span began, or null between spans. */
  #since: number | null = null;

  /** Milliseconds of the thread's CPU time spent in its spans, the running one included. */
  get used(): number {
    return this.#since === null ? this.#spent : this.#spent + readings.cpu() - this.#since;
  }

  get running(): boolean {
    return this.#since !== null;
  }

  start(): void {
    if (this.#since !== null) throw new Error("a meter's span started while one runs");
    this.#since = readings.cpu();
  }

  stop(): void {
    if (this.#since === null) return;
    this.#spent += readings.cpu() - this.#since;
    this.#since = null;
  }

  /**
   * Runs `work` as one span, or inside the span already running. The span
   * ends when `work` returns, so of an async `work` only the stretch
   * before its first `await` counts.
   */
  run<T>(work: () => T): T {
    if (this.#since !== null) return work();
    this.start();
    try {
      return work();
    } finally {
      this.stop();
    }
  }
}

/**
 * A clock of the thread's CPU time for applies: a meter with a limit,
 * which `clocked()` starts and stops, so each apply given it spends from
 * what the ones before left and nothing else does. `until` is the time on
 * `performance.now()` before which the limit cannot have passed while it
 * runs.
 */
export class ApplyClock extends CpuMeter {
  readonly ms: number;
  until = 0;

  constructor(ms: number = APPLY_CPU_MS) {
    super();
    this.ms = ms;
  }

  override start(): void {
    super.start();
    this.until = readings.wall() + (this.ms - this.used);
  }
}

/** The running apply's clock. */
let watch: ApplyClock | null = null;

const integrate = Y.Item.prototype.integrate;
Y.Item.prototype.integrate = function (this: Y.Item, transaction: Y.Transaction, offset: number): void {
  if (watch !== null) look(watch);
  if (budget !== null) countWalk(this, transaction, offset, budget);
  integrate.call(this, transaction, offset);
};

const deleteItem = Y.Item.prototype.delete;
Y.Item.prototype.delete = function (this: Y.Item, transaction: Y.Transaction): void {
  if (watch !== null) look(watch);
  deleteItem.call(this, transaction);
};

const mergeItem = Y.Item.prototype.mergeWith;
Y.Item.prototype.mergeWith = function (this: Y.Item, right: Y.Item): boolean {
  if (watch !== null) look(watch);
  return mergeItem.call(this, right);
};

const mergeGc = Y.GC.prototype.mergeWith;
Y.GC.prototype.mergeWith = function (this: Y.GC, right: Y.GC): boolean {
  if (watch !== null) look(watch);
  return mergeGc.call(this, right);
};

/**
 * Applies an update with at most `steps` items walked in Yjs's conflict
 * loop and at most `clock`'s CPU time, a clock of its own for a number of
 * milliseconds, or no clock for null, and answers how many steps it
 * counted. Throws `ConflictsPastBound` or `ApplyPastClock` past them, the
 * document then half applied and fit only to be thrown away, and whatever
 * Yjs throws.
 */
export function boundedApply(ydoc: Y.Doc, update: Uint8Array, steps: number = CONFLICT_STEPS, clock: ApplyClock | number | null = APPLY_CPU_MS): number {
  const outerBudget = budget;
  const mine = { left: steps };
  budget = mine;
  try {
    clocked(clock, () => Y.applyUpdate(ydoc, update));
  } finally {
    budget = outerBudget;
  }
  return steps - mine.left;
}

/**
 * Runs `work` against `clock`, as an apply runs, a clock of its own for a
 * number of milliseconds, or none for null. Throws `ApplyPastClock` once an
 * item it integrates or deletes, or a pair of structs it joins, finds the
 * time spent. The clock runs only while `work` does, and a clock already
 * running stops meanwhile, null included, so work on another clock or on
 * none, as a state built from its JSON, is never charged to it. `work`
 * must be synchronous.
 */
export function clocked<T>(clock: ApplyClock | number | null, work: () => T): T {
  const outer = watch;
  const mine = typeof clock === "number" ? new ApplyClock(clock) : clock;
  if (mine === outer) return work();
  outer?.stop();
  mine?.start();
  watch = mine;
  try {
    return work();
  } finally {
    watch = outer;
    mine?.stop();
    outer?.start();
  }
}

/**
 * Looks at the running clock, as Yjs's writes do, and throws
 * `ApplyPastClock` once it is spent. Every loop of the server's own over
 * an edit's content calls it at each turn (ruling 77), since the clock
 * otherwise looks only where Yjs integrates, deletes or joins a struct,
 * and work between two such writes would pass it. Outside `clocked()` it
 * does nothing.
 */
export function lookAtClock(): void {
  if (watch !== null) look(watch);
}

function threadMs(): number {
  const used = process.threadCpuUsage();
  return (used.user + used.system) / 1000;
}

/**
 * Throws once the apply has spent its CPU time. A thread spends no more
 * CPU time than passes on the clock, so the CPU time is read only once the
 * clock says it could be up, and a machine too busy to give the apply its
 * time refuses nothing: it only waits longer for the next look. A clock
 * spent before it starts, its limit 0 or used up, throws at its first
 * look, though the reading may not have moved since its last step.
 */
function look(w: ApplyClock): void {
  if (readings.wall() < w.until) return;
  const used = w.used;
  if (used >= w.ms) throw new ApplyPastClock();
  w.until = readings.wall() + (w.ms - used);
}

/**
 * Counts the items `Item.integrate` is about to walk for `item` by running
 * its conflict loop without its effects (yjs 13.6, `src/structs/Item.js`):
 * the same start, the same test for whether the writer missed anything
 * between its origin and right origin, and the same two stops. Counting
 * every item between the two instead counted ten to a hundred times
 * Yjs's walk where several writers wrote at one spot, since the loop stops
 * at the first item placed after its own.
 */
function countWalk(item: Y.Item, transaction: Y.Transaction, offset: number, budget: { left: number }): void {
  const parent = item.parent;
  if (!(parent instanceof Y.AbstractType)) return;
  const store = transaction.doc.store;
  let left: Y.Item | null = item.left;
  let origin = item.origin;
  if (offset > 0) {
    // Integrate takes the item's own part before `offset`, which the store already holds, as its left and origin.
    origin = Y.createID(item.id.client, item.id.clock + offset - 1);
    const before = Y.getItem(store, origin);
    left = before instanceof Y.Item ? before : null;
  }
  const right = item.right;
  // A key's value with nothing on its left is linked in after the loop by a second walk from the key's last value to its
  // first, whether the loop ran or not: values each placed before the first walk the whole list each (EDIT-OPUS-20).
  if (left === null && item.parentSub !== null) for (let r = parent._map.get(item.parentSub) ?? null; r !== null && r.left !== null; r = r.left) spend(budget);
  if (left === null ? right !== null && right.left === null : left.right === right) return;
  let o: Y.Item | null;
  if (left !== null) {
    o = left.right;
  } else if (item.parentSub !== null) {
    o = parent._map.get(item.parentSub) ?? null;
    while (o !== null && o.left !== null) {
      spend(budget);
      o = o.left;
    }
  } else {
    o = parent._start;
  }
  const passed = new Set<Y.AbstractStruct>();
  while (o !== null && o !== right) {
    spend(budget);
    passed.add(o);
    if (Y.compareIDs(origin, o.origin)) {
      if (o.id.client >= item.id.client && Y.compareIDs(item.rightOrigin, o.rightOrigin)) return;
    } else if (o.origin === null || !passed.has(Y.getItem(store, o.origin))) {
      return;
    }
    o = o.right;
  }
}

function spend(budget: { left: number }): void {
  if (--budget.left < 0) throw new ConflictsPastBound();
}
