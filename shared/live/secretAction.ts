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
 * The secret action an edit is, or null for any other edit. `added` and
 * `deleted` are the IDs the edit's `secrets.add` and `secrets.delete` name
 * that its document set does not already settle: a resent add of a secret
 * the page holds adds nothing, and a delete of one already deleted
 * deletes nothing.
 */
export function secretAction(parts: readonly ActionPart[], added: readonly string[], deleted: readonly string[]): SecretAction | null {
  const takes = new Map<string, Y.Item[]>();
  for (const part of parts) {
    const taken = topLevelIn(part.fragment, part.deletions);
    if (taken.length > 0) takes.set(part.doc, taken);
  }
  const moves = [...takes.keys()].some((doc) => added.length > 0 || parts.some((p) => p.doc !== doc && p.gains));
  if (!moves && deleted.length === 0) return null;
  return { takes: moves ? takes : new Map(), deletes: [...deleted] };
}

/**
 * The top-level items of a fragment that deletions hold, deleted ones
 * included. A collected document can merge deleted neighbors into one
 * item, so an item counts when any of its IDs is held.
 */
function topLevelIn(fragment: Y.XmlFragment, deletions: DeleteSet): Y.Item[] {
  const taken: Y.Item[] = [];
  if (deletions.clients.size === 0) return taken;
  for (let item = fragment._start; item !== null; item = item.right) {
    const ranges = deletions.clients.get(item.id.client);
    if (ranges === undefined) continue;
    const start = item.id.clock;
    const end = start + item.length;
    if (ranges.some((r) => r.clock < end && start < r.clock + r.len)) taken.push(item);
  }
  return taken;
}

/** An ID range: a client, its first clock and its length. */
export type IdRange = { client: number; clock: number; len: number };

/**
 * Every struct in a block, the block's own item, each child's and each
 * attribute's, deleted ones and overwritten attributes included, as ID
 * ranges, which the guard's record of an action keeps. Read before the
 * scratch is collected: a collected block keeps only its own ID. A loop
 * with a stack of its own, so a deep block never recurses.
 */
export function blockStructs(block: Y.Item): IdRange[] {
  const ranges: IdRange[] = [];
  const stack: Y.Item[] = [block];
  while (stack.length > 0) {
    const item = stack.pop()!;
    ranges.push({ client: item.id.client, clock: item.id.clock, len: item.length });
    if (!(item.content instanceof Y.ContentType)) continue;
    const type = item.content.type;
    for (let child = type._start; child !== null; child = child.right) stack.push(child);
    for (const entry of type._map.values()) for (let old: Y.Item | null = entry; old !== null; old = old.left) stack.push(old);
  }
  return ranges;
}
