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
 * walk is the tab's own time. Rejected: a worker with a time limit, which
 * would copy the room's state into the worker at every edit and still
 * spend up to the limit again on the server's own thread.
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

/** An apply that walked past its budget in Yjs's conflict loop. */
export class ConflictsPastBound extends Error {
  constructor() {
    super("conflicts past bound");
  }
}

let budget: { left: number } | null = null;

const integrate = Y.Item.prototype.integrate;
Y.Item.prototype.integrate = function (this: Y.Item, transaction: Y.Transaction, offset: number): void {
  if (budget !== null) countWalk(this, transaction, offset, budget);
  integrate.call(this, transaction, offset);
};

/**
 * Applies an update with at most `steps` items walked in Yjs's conflict
 * loop, and answers how many it counted. Throws `ConflictsPastBound` past
 * it, the document then half applied and fit only to be thrown away, and
 * whatever Yjs throws.
 */
export function boundedApply(ydoc: Y.Doc, update: Uint8Array, steps: number = CONFLICT_STEPS): number {
  const outer = budget;
  const mine = { left: steps };
  budget = mine;
  try {
    Y.applyUpdate(ydoc, update);
  } finally {
    budget = outer;
  }
  return steps - mine.left;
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
