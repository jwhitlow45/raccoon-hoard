/*
 * Where an edit's `move` and `add` put its secrets among the page's
 * (docs/design/m5-coediting.md, Appendix L step 4, STORE-FABLE-9). A
 * secret's anchor names the gap between two blocks of the body it stands
 * at, and several can stand at one gap, whose order among themselves only
 * the room holds whole: a tab lists the secrets its viewer reads, so its
 * list lacks the others and can be older than the room's.
 *
 * So the sender's order never places a secret the edit does not move or
 * add, and nothing that is told of the edit may depend on a secret the
 * sender does not read: whether the edit changed anything, which secrets
 * it moved, and the order its sender sees after it are each the same with
 * such a secret at the gap and without it.
 */

/** A secret and the gap it stands at, a top-level index of the body. */
export type Stand = { id: string; at: number };

/** An `add` or a `move` as the sender's order is read from it: the secret, and the whole order its tab showed after that change. */
export type Ordered = { id: string; order: readonly string[] };

/**
 * The sender's order of the secrets `known` names, those it reads that stand on the page and those the edit adds, so an
 * ID a changed tab puts in it tells nothing. Every entry carries the whole order as it stood at its own change, and an
 * edit that joins several changes can carry an older one beside a newer, with nothing that says which is which: a tab
 * names each secret whose position a change moved, so a secret stands where its own entry has it. One its own entry
 * leaves out, as no honest tab sends, goes last.
 */
export function sentOrder(entries: readonly Ordered[], known: (id: string) => boolean): string[] {
  const at = new Map<string, number>();
  const orders = entries.map((e) => ({ id: e.id, order: e.order.filter(known) }));
  for (const { order } of orders) for (const [i, id] of order.entries()) at.set(id, i);
  for (const { id, order } of orders) {
    const own = order.indexOf(id);
    at.set(id, own < 0 ? Number.MAX_SAFE_INTEGER : own);
  }
  return [...at].sort(([, a], [, b]) => a - b).map(([id]) => id);
}

/**
 * The page's secrets in page order after an edit, and those it placed, each it added and each move that counted.
 * `stood` is every secret the page keeps, in the room's order, each at the gap its anchor names in the body after the
 * edit. `goes` is each secret the edit moves or adds with the gap its new anchor names, and `sent` the sender's order
 * as `sentOrder()` reads it, each of `goes` in it.
 *
 * At each gap, the moved and added secrets are lifted out together and put back in the sender's order, each right after
 * the nearest one before it in that order that stands there, else right before the nearest one after it, else after
 * every other. Put back one at a time without the lift, two that change places with a third would end in an order
 * nobody asked for. Where all of them stood at that gap before and the secrets the sender's order names read the same
 * after as before, the gap keeps the room's order and none of its moves counts: a move sent again, or one whose order
 * the sender sees already, would otherwise push a secret past one the sender does not read.
 */
export function placeAsSent(stood: readonly Stand[], goes: ReadonlyMap<string, number>, sent: readonly string[]): { order: Stand[]; placed: Set<string> } {
  const gaps = new Map<number, string[]>();
  const gapAt = (at: number): string[] => {
    let ids = gaps.get(at);
    if (ids === undefined) gaps.set(at, (ids = []));
    return ids;
  };
  for (const { id, at } of stood) gapAt(at).push(id);
  for (const at of goes.values()) gapAt(at);
  const rank = new Map(sent.map((id, i) => [id, i] as const));
  const named = (ids: readonly string[]) => ids.filter((id) => rank.has(id)).join();
  const placed = new Set<string>();
  const order: Stand[] = [];
  for (const at of [...gaps.keys()].sort((a, b) => a - b)) {
    const stays = gaps.get(at)!.filter((id) => (goes.get(id) ?? at) === at);
    const lifted = [...goes].flatMap(([id, to]) => (to === at ? [id] : [])).sort((a, b) => rank.get(a)! - rank.get(b)!);
    const next = stays.filter((id) => !goes.has(id));
    const here = new Set(next);
    for (const id of lifted) {
      const i = rank.get(id)!;
      const before = sent.findLast((other, j) => j < i && here.has(other));
      const after = sent.find((other, j) => j > i && here.has(other));
      next.splice(before !== undefined ? next.indexOf(before) + 1 : after !== undefined ? next.indexOf(after) : next.length, 0, id);
      here.add(id);
    }
    const kept = lifted.every((id) => stays.includes(id)) && named(next) === named(stays);
    if (!kept) for (const id of lifted) placed.add(id);
    for (const id of kept ? stays : next) order.push({ id, at });
  }
  return { order, placed };
}
