import type { Node } from "@tiptap/pm/model";
import * as Y from "yjs";
import { editorSchema } from "#shared/editor/schema.ts";

/*
 * Struct counts (docs/design/m5-coediting.md, section 1, D-261222-40). A
 * room's estimated heap follows the struct count of the states it loads,
 * so each state is stored beside its count, and a build from JSON is
 * charged before it allocates by a bound the schema gives.
 */

/**
 * The count the counting step stores for a state whose bytes do not decode (D-261225-7): the bytes stay, since the
 * JSON beside them is the record, and the mark keeps any later start from trying them again. No room loads such a
 * state: its page opens from its JSON, built again under a new history.
 */
export const UNREADABLE_STRUCTS = -1;

/** A state's struct count, read from its bytes: `decodeUpdate()` builds no document and counts what decoding one would hold. */
export function structCount(state: Uint8Array): number {
  return Y.decodeUpdate(state).structs.length;
}

/**
 * The most structs a build of `json` can make, before any is made: 2 for
 * each node, 2 for each mark on a text node and 1 for each attribute value
 * the node holds once the schema fills its defaults. `y-prosemirror` makes
 * an element and its children's container for a node, a run of text and
 * its container for a text node, a start and an end for each mark, and an
 * entry for each attribute that is not null, so nothing it makes is
 * missed. The JSON is the stored, checked form, which the schema parses.
 */
export function buildBound(json: unknown): number {
  let bound = 0;
  const visit = (node: Node) => {
    bound += 2;
    if (node.isText) bound += 2 * node.marks.length;
    for (const value of Object.values(node.attrs)) if (value !== null) bound += 1;
    node.forEach(visit);
  };
  visit(editorSchema.nodeFromJSON(json));
  return bound;
}
