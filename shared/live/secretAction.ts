import * as Y from "yjs";

/*
 * The secret-action test (docs/design/m5-coediting.md, section 5.5 and
 * Appendix L step 6, D-261222-29): an edit is a secret action by what it
 * does, whatever command made it. A part's own deletions hold a top-level
 * block of its document while another part gains structs or a secret is
 * added, as **Make secret** and a drag of whole blocks into, out of or
 * between secrets do, or the edit deletes a secret. It takes exactly those
 * whole blocks.
 *
 * An edit of part of a block through y-prosemirror's `updateYFragment`
 * never deletes its top-level element, which a property test holds, so
 * typing, a cut and a paste inside blocks are never actions. A change of a
 * block's type, a paragraph made a heading, does delete it, but in its own
 * document alone, so it is no action either.
 *
 * The server runs this on each edit's scratches and the tab on its own
 * documents, so both read every edit alike.
 */

/** A delete set, as a snapshot or a decoded update holds one. */
export type DeleteSet = Y.Snapshot["ds"];

/** One part of an edit as the test reads it. */
export type ActionPart = {
  /** `"body"` or a secret's ID. */
  doc: string;
  /** The part's fragment after the edit. */
  fragment: Y.XmlFragment;
  /**
   * The deletions its own changes made: a live edit's delete set, or a
   * copy's `own`. Never the whole delete set its document holds, since a
   * block deleted long ago would read as taken again.
   */
  deletions: DeleteSet;
  /** Whether it holds a struct the room did not. */
  gains: boolean;
};

/** What an action takes: by document, the top-level blocks in fragment order, and the secrets the edit deletes. */
export type SecretAction = { takes: Map<string, Y.Item[]>; deletes: string[] };

/**
 * The secret action an edit is, or null for any other edit. `added` is
 * every ID the edit's `secrets.add` names, none of which the page held or
 * had deleted, since the server refuses such an edit whole. `deleted` is
 * each its `secrets.delete` names that the page still holds: a delete of
 * one already deleted deletes nothing. `look` is called at each block and range it reads, as
 * the server looks at an edit's clock (ruling 77).
 */
export function secretAction(parts: readonly ActionPart[], added: readonly string[], deleted: readonly string[], look?: () => void): SecretAction | null {
  const takes = new Map<string, Y.Item[]>();
  for (const part of parts) {
    const taken = topLevelIn(part.fragment, part.deletions, look);
    if (taken.length > 0) takes.set(part.doc, taken);
  }
  const moves = [...takes.keys()].some((doc) => added.length > 0 || parts.some((p) => p.doc !== doc && p.gains));
  if (!moves && deleted.length === 0) return null;
  return { takes: moves ? takes : new Map(), deletes: [...deleted] };
}

/**
 * The top-level items of a fragment that deletions hold, deleted ones
 * included. A collected document can merge deleted neighbors into one
 * item, so an item counts when any of its IDs is held. Each item finds its
 * client's ranges by a binary search, so a long history of blocks and a
 * delete set of many ranges read in time.
 */
function topLevelIn(fragment: Y.XmlFragment, deletions: DeleteSet, look: (() => void) | undefined): Y.Item[] {
  const taken: Y.Item[] = [];
  if (deletions.clients.size === 0) return taken;
  const byClient = new Map<number, { starts: number[]; ends: number[] }>();
  for (const [client, ranges] of deletions.clients) byClient.set(client, joined(ranges, look));
  for (let item = fragment._start; item !== null; item = item.right) {
    look?.();
    const ranges = byClient.get(item.id.client);
    if (ranges === undefined) continue;
    const start = item.id.clock;
    const end = start + item.length;
    // The last range starting before the item's end holds one of its IDs exactly when it ends past the item's start.
    let lo = 0;
    let hi = ranges.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges.starts[mid]! < end) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && ranges.ends[lo - 1]! > start) taken.push(item);
  }
  return taken;
}

/** A client's ranges in clock order, those that overlap or touch joined, whatever order the update gave them in. */
function joined(ranges: ReadonlyArray<{ clock: number; len: number }>, look: (() => void) | undefined): { starts: number[]; ends: number[] } {
  const sorted = ranges.filter((r) => r.len > 0).sort((a, b) => a.clock - b.clock);
  const starts: number[] = [];
  const ends: number[] = [];
  for (const r of sorted) {
    look?.();
    const last = ends.length - 1;
    if (last >= 0 && r.clock <= ends[last]!) ends[last] = Math.max(ends[last]!, r.clock + r.len);
    else {
      starts.push(r.clock);
      ends.push(r.clock + r.len);
    }
  }
  return { starts, ends };
}

/** An ID range: a client, its first clock and its length. */
export type IdRange = { client: number; clock: number; len: number };
