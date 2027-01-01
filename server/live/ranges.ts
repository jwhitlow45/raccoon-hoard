import * as Y from "yjs";
import type { DeleteSet, IdRange } from "#shared/live/secretAction.ts";
import { lookAtClock } from "./conflicts.ts";

/*
 * ID ranges of a Yjs document, by client: joined, searched and taken apart on the edit's clock, which each looks at for
 * each range and struct it reads. The guard reads its copies' deletions with them, and gone.ts an apply's.
 */

/**
 * ID ranges by client, sorted and joined, so a question about one range is
 * a binary search, never a walk of them all (LIVE-ASTRA-04).
 */
export class RangeIndex {
  readonly #by = new Map<number, { starts: number[]; ends: number[] }>();

  constructor(ranges: readonly IdRange[]) {
    for (const r of mergeRanges(ranges)) {
      let at = this.#by.get(r.client);
      if (at === undefined) this.#by.set(r.client, (at = { starts: [], ends: [] }));
      at.starts.push(r.clock);
      at.ends.push(r.clock + r.len);
    }
  }

  /** Whether the ranges hold every ID of `len` from `clock`. */
  covers(client: number, clock: number, len: number): boolean {
    const at = this.#by.get(client);
    if (at === undefined) return false;
    const i = lastAtOrBefore(at.starts, clock);
    return i >= 0 && clock + len <= at.ends[i]!;
  }

  /** Whether the ranges hold any ID of `len` from `clock`. */
  overlaps(client: number, clock: number, len: number): boolean {
    const at = this.#by.get(client);
    if (at === undefined || len <= 0) return false;
    const i = lastAtOrBefore(at.starts, clock + len - 1);
    return i >= 0 && at.ends[i]! > clock;
  }

  /** The parts of `range` the ranges do not hold. */
  outside(range: IdRange): IdRange[] {
    const at = this.#by.get(range.client);
    if (at === undefined) return [range];
    const out: IdRange[] = [];
    const end = range.clock + range.len;
    let clock = range.clock;
    for (let i = Math.max(0, lastAtOrBefore(at.starts, clock)); i < at.starts.length && at.starts[i]! < end && clock < end; i++) {
      lookAtClock();
      if (at.ends[i]! <= clock) continue;
      if (at.starts[i]! > clock) out.push({ client: range.client, clock, len: at.starts[i]! - clock });
      clock = Math.max(clock, at.ends[i]!);
    }
    if (clock < end) out.push({ client: range.client, clock, len: end - clock });
    return out;
  }
}

/** The parts of joined ranges an index does not hold. */
export function subtract(ranges: readonly IdRange[], minus: RangeIndex): IdRange[] {
  return ranges.flatMap((r) => minus.outside(r));
}

/** The index of the last value at or below `value` in an ascending list, or -1. */
function lastAtOrBefore(values: readonly number[], value: number): number {
  let [low, high] = [0, values.length - 1];
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (values[mid]! <= value) {
      found = mid;
      low = mid + 1;
    } else high = mid - 1;
  }
  return found;
}

/** Ranges sorted by client and clock, overlapping and adjacent ones joined. */
export function mergeRanges(ranges: readonly IdRange[]): IdRange[] {
  const sorted = [...ranges].sort((a, b) => a.client - b.client || a.clock - b.clock);
  const out: IdRange[] = [];
  for (const r of sorted) {
    lookAtClock();
    const last = out.at(-1);
    if (last !== undefined && last.client === r.client && r.clock <= last.clock + last.len) last.len = Math.max(last.len, r.clock + r.len - last.clock);
    else out.push({ ...r });
  }
  return out;
}

/** Each struct of a store an ID range holds, a split struct once. */
export function structsIn(store: Y.Doc["store"], range: IdRange, visit: (struct: Y.Item | Y.GC) => void): void {
  const structs = store.clients.get(range.client);
  if (structs === undefined || structs.length === 0) return;
  const last = structs.at(-1)!;
  if (range.clock >= last.id.clock + last.length) return;
  for (let i = Y.findIndexSS(structs, Math.max(range.clock, structs[0]!.id.clock)); i < structs.length && structs[i]!.id.clock < range.clock + range.len; i++) {
    lookAtClock();
    visit(structs[i] as Y.Item | Y.GC);
  }
}

/** A delete set's ranges as a list. */
export function rangesOf(ds: DeleteSet): IdRange[] {
  const out: IdRange[] = [];
  for (const [client, items] of ds.clients) {
    for (const r of items) {
      lookAtClock();
      out.push({ client, clock: r.clock, len: r.len });
    }
  }
  return out;
}

/** Ranges as a delete set, each client's sorted and joined as Yjs keeps them. */
export function asDeleteSet(ranges: readonly IdRange[]): DeleteSet {
  const clients = new Map<number, Array<{ clock: number; len: number }>>();
  for (const r of mergeRanges(ranges)) {
    let items = clients.get(r.client);
    if (items === undefined) clients.set(r.client, (items = []));
    items.push({ clock: r.clock, len: r.len });
  }
  return Object.assign(Y.createDeleteSet(), { clients: clients as DeleteSet["clients"] });
}
